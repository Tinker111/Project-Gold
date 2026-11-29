import {
  BASE_CHAIN_CAIP2,
  CANONICAL_BASE_USDC_CONTRACT,
  CLOUDFLARE_FREE_DISCOVERY_DAILY_CAP,
  calculateEffectiveX402Price,
  isFreeDiscoveryAllowed,
  selectTreasuryRecipient,
} from '@gold/factory-engine/gates/cfo-guard';
import {
  FacilitatorClient,
  HTTPFacilitatorClient,
  RoutesConfig,
} from '@x402/core/server';
import { registerExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { Hono } from 'hono';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { RegisteredEdgeTool, TOOL_REGISTRY } from './generated-registry.js';

export type EdgeGatewayBindings = {
  BASE_PAYOUT_ADDRESS: string; // Owner Offline Cold Vault public 0x address (no private key!)
  AGENT_OPS_WALLET_ADDRESS?: string; // Optional Phase-2 capped hot wallet public 0x address
  FACILITATOR_URL?: string; // Defaults to https://x402.org/facilitator
  DB?: D1Database;
};

export const PRE_SETTLEMENT_TIMEOUT_MS = 8_000;

let callSequenceCounter = 0;

/**
 * Wraps HTTPFacilitatorClient so `/supported` falls back cleanly to canonical Base mainnet
 * (`eip155:8453` exact EIP-3009) if the upstream facilitator `/supported` discovery endpoint
 * experiences cold-start latency, while keeping `verify` and `settle` 100% live.
 */
function createResilientFacilitatorClient(facilitatorUrl: string): FacilitatorClient {
  const inner = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const baseMainnetKind = {
    x402Version: 2 as const,
    scheme: 'exact',
    network: BASE_CHAIN_CAIP2 as `${string}:${string}`,
  };
  return {
    verify: (payload, requirements) => inner.verify(payload, requirements),
    settle: (payload, requirements) => inner.settle(payload, requirements),
    getSupported: async () => {
      try {
        const upstream = await inner.getSupported();
        const hasBaseMainnet = upstream.kinds.some(
          (k) => k.scheme === 'exact' && k.network === BASE_CHAIN_CAIP2
        );
        return hasBaseMainnet
          ? upstream
          : {
              ...upstream,
              kinds: [...upstream.kinds, baseMainnetKind],
            };
      } catch {
        return {
          kinds: [baseMainnetKind],
          extensions: [],
          signers: {},
        };
      }
    },
  };
}

async function checkAndIncrementFreeDiscoveryCap(
  db: D1Database | undefined,
  todayUtc: string
): Promise<boolean> {
  if (!db) return true;
  try {
    const row = await db
      .prepare(`SELECT free_requests FROM gateway_rate_limits WHERE day_window = ?1`)
      .bind(todayUtc)
      .first<{ free_requests: number }>();
    const current = row?.free_requests ?? 0;
    if (!isFreeDiscoveryAllowed(current)) {
      return false;
    }
    await db
      .prepare(
        `INSERT INTO gateway_rate_limits (day_window, free_requests)
         VALUES (?1, 1)
         ON CONFLICT(day_window) DO UPDATE SET free_requests = free_requests + 1`
      )
      .bind(todayUtc)
      .run();
    return true;
  } catch {
    return true;
  }
}

async function resolveTreasuryAndPricingContext(env: EdgeGatewayBindings): Promise<{
  payTo: string;
  monthlySettledTxCount: number;
}> {
  callSequenceCounter = (callSequenceCounter + 1) % 1_000_000;

  let cumulativeApifyNetUsd = 0;
  let cumulativeX402ColdUsdc = 0;
  let opsWalletBalanceUsdc = 0;
  let monthlyReinvestedUsdc = 0;
  let monthlySettledTxCount = 0;

  if (env.DB) {
    try {
      const [ledger, monthlyTx] = await Promise.all([
        env.DB.prepare(
          `SELECT cumulative_apify_net_usd, cumulative_x402_cold_usdc, cumulative_x402_ops_usdc, cumulative_reinvested_usdc
           FROM treasury_ledger ORDER BY recorded_at DESC LIMIT 1`
        ).first<{
          cumulative_apify_net_usd: number;
          cumulative_x402_cold_usdc: number;
          cumulative_x402_ops_usdc: number;
          cumulative_reinvested_usdc: number;
        }>(),
        env.DB.prepare(
          `SELECT COALESCE(SUM(x402_settled_calls), 0) AS cnt
           FROM metrics_daily
           WHERE metric_date >= date('now', 'start of month')`
        ).first<{ cnt: number }>(),
      ]);

      if (ledger) {
        cumulativeApifyNetUsd = ledger.cumulative_apify_net_usd;
        cumulativeX402ColdUsdc = ledger.cumulative_x402_cold_usdc;
        opsWalletBalanceUsdc = ledger.cumulative_x402_ops_usdc;
        monthlyReinvestedUsdc = ledger.cumulative_reinvested_usdc;
      }
      monthlySettledTxCount = monthlyTx?.cnt ?? 0;
    } catch {
      // Fall back safely to Phase 1 Cold Vault
    }
  }

  const routed = selectTreasuryRecipient({
    coldVaultAddress: env.BASE_PAYOUT_ADDRESS,
    opsWalletAddress: env.AGENT_OPS_WALLET_ADDRESS,
    cumulativeApifyNetUsd,
    cumulativeX402ColdUsdc,
    opsWalletBalanceUsdc,
    monthlyReinvestedUsdc,
    callSequenceIndex: callSequenceCounter,
  });

  return {
    payTo: routed.payTo,
    monthlySettledTxCount,
  };
}

function record402Challenge(
  env: EdgeGatewayBindings,
  ctx: ExecutionContext | undefined,
  productId: string
): void {
  if (!env.DB) return;
  const promise = env.DB.prepare(
    `INSERT INTO metrics_daily (product_id, metric_date, x402_challenges_402)
     VALUES (?1, date('now'), 1)
     ON CONFLICT(product_id, metric_date) DO UPDATE SET
       x402_challenges_402 = x402_challenges_402 + 1`
  )
    .bind(productId)
    .run()
    .catch(() => undefined);

  if (ctx?.waitUntil) {
    ctx.waitUntil(promise);
  }
}

function recordSettledCall(
  env: EdgeGatewayBindings,
  ctx: ExecutionContext | undefined,
  productId: string,
  priceUsdc: number
): void {
  if (!env.DB) return;
  const promise = env.DB.prepare(
    `INSERT INTO metrics_daily (product_id, metric_date, x402_settled_calls, x402_settled_usdc)
     VALUES (?1, date('now'), 1, ?2)
     ON CONFLICT(product_id, metric_date) DO UPDATE SET
       x402_settled_calls = x402_settled_calls + 1,
       x402_settled_usdc = x402_settled_usdc + ?2`
  )
    .bind(productId, priceUsdc)
    .run()
    .catch(() => undefined);

  if (ctx?.waitUntil) {
    ctx.waitUntil(promise);
  }
}

async function executeWithTimeoutGuard(
  tool: RegisteredEdgeTool,
  input: unknown,
  timeoutMs: number
): Promise<unknown[]> {
  return Promise.race([
    tool.execute(input),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('UPSTREAM_TIMEOUT')), timeoutMs)
    ),
  ]);
}

export interface EdgeGatewayOptions {
  registry?: Record<string, RegisteredEdgeTool>;
  facilitatorClient?: FacilitatorClient;
  timeoutMs?: number;
}

/**
 * Builds a request-scoped Hono Edge Gateway application (preventing cross-request promise stalls
 * on Cloudflare Workers while serving all LIVE tools under /tools/:slug/run and /tools/:slug/mcp).
 */
export function buildEdgeGatewayApp(
  env: EdgeGatewayBindings,
  ctx?: ExecutionContext,
  options: EdgeGatewayOptions = {}
): Hono<{ Bindings: EdgeGatewayBindings }> {
  const app = new Hono<{ Bindings: EdgeGatewayBindings }>();
  const registry = options.registry ?? TOOL_REGISTRY;
  const timeoutMs = options.timeoutMs ?? PRE_SETTLEMENT_TIMEOUT_MS;
  const facilitatorClient =
    options.facilitatorClient ??
    createResilientFacilitatorClient(
      env.FACILITATOR_URL || 'https://x402.org/facilitator'
    );

  const resourceServer = registerExactEvmScheme(
    new x402ResourceServer(facilitatorClient),
    { networks: [BASE_CHAIN_CAIP2] }
  );

  // Guardrail 4: Cloudflare 60k/day Free-Tier Shield on unauthenticated crawler/discovery routes
  const discoveryGuard = async (
    reqUrl: string,
    makeJson: () => Record<string, unknown>
  ): Promise<Response> => {
    const todayUtc = new Date().toISOString().slice(0, 10);
    const allowed = await checkAndIncrementFreeDiscoveryCap(env.DB, todayUtc);
    if (!allowed) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: `FREE_DISCOVERY_RATE_LIMITED: Exceeded ${CLOUDFLARE_FREE_DISCOVERY_DAILY_CAP} daily free discovery calls.`,
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '3600',
          },
        }
      );
    }
    void reqUrl;
    return new Response(JSON.stringify(makeJson()), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  // 1. Free Machine Discovery Manifests (/.well-known/agent.json & /.well-known/x402)
  const manifestHandler = (c: { req: { url: string } }) =>
    discoveryGuard(c.req.url, () => ({
      name: 'Project Gold Utility Network',
      protocol: 'x402+mcp',
      payments: {
        network: BASE_CHAIN_CAIP2,
        asset: CANONICAL_BASE_USDC_CONTRACT,
        pay_to: env.BASE_PAYOUT_ADDRESS,
      },
      catalog_url: new URL('/catalog.json', c.req.url).toString(),
    }));

  app.get('/.well-known/agent.json', manifestHandler);
  app.get('/.well-known/x402', manifestHandler);

  app.get('/catalog.json', async (c) => {
    const { monthlySettledTxCount } = await resolveTreasuryAndPricingContext(env);
    return discoveryGuard(c.req.url, () => ({
      tools: Object.values(registry).map((t) => ({
        slug: t.slug,
        title: t.title,
        description: t.description,
        priceUsdc: calculateEffectiveX402Price(t.priceUsdc, monthlySettledTxCount),
        restEndpoint: `/tools/${t.slug}/run`,
        mcpEndpoint: `/tools/${t.slug}/mcp`,
        inputJsonSchema: zodToJsonSchema(t.inputSchema, `${t.slug}_input`),
      })),
    }));
  });

  // 2. Dynamic Per-Tool x402 REST + Streamable HTTP MCP Routes
  const routesConfig: RoutesConfig = {};
  for (const tool of Object.values(registry)) {
    const makeAcceptOption = () => ({
      scheme: 'exact',
      network: BASE_CHAIN_CAIP2 as `${string}:${string}`,
      payTo: async () => {
        const { payTo } = await resolveTreasuryAndPricingContext(env);
        return payTo;
      },
      price: async () => {
        const { monthlySettledTxCount } = await resolveTreasuryAndPricingContext(env);
        const eff = calculateEffectiveX402Price(tool.priceUsdc, monthlySettledTxCount);
        return `$${eff}`;
      },
      maxTimeoutSeconds: 60,
    });

    routesConfig[`POST /tools/${tool.slug}/run`] = {
      accepts: makeAcceptOption(),
      description: tool.description,
      mimeType: 'application/json',
      unpaidResponseBody: () => {
        record402Challenge(env, ctx, tool.productId);
        return {
          contentType: 'application/json',
          body: {
            error: 'PAYMENT_REQUIRED',
            slug: tool.slug,
            network: BASE_CHAIN_CAIP2,
            asset: CANONICAL_BASE_USDC_CONTRACT,
          },
        };
      },
    };
  }

  const restX402Middleware = paymentMiddleware(
    routesConfig,
    resourceServer,
    undefined,
    undefined,
    true
  );

  for (const tool of Object.values(registry)) {
    // Channel 2a: Standard x402 REST Endpoint (`POST /tools/:slug/run`)
    app.use(`/tools/${tool.slug}/run`, restX402Middleware);

    app.post(`/tools/${tool.slug}/run`, async (c) => {
      const bodyText = await c.req.text();
      let parsedJson: unknown = {};
      if (bodyText.trim().length > 0) {
        try {
          parsedJson = JSON.parse(bodyText);
        } catch {
          return c.json({ ok: false, error: 'INVALID_JSON_BODY' }, 400);
        }
      }

      const validatedInput = tool.inputSchema.safeParse(parsedJson);
      if (!validatedInput.success) {
        // 400 response prevents @x402/hono from settling buyer's signature!
        return c.json(
          { ok: false, error: 'INPUT_VALIDATION_FAILED', issues: validatedInput.error.issues },
          400
        );
      }

      try {
        const result = await executeWithTimeoutGuard(tool, validatedInput.data, timeoutMs);
        const { monthlySettledTxCount } = await resolveTreasuryAndPricingContext(env);
        const effectivePrice = calculateEffectiveX402Price(
          tool.priceUsdc,
          monthlySettledTxCount
        );
        recordSettledCall(env, ctx, tool.productId, effectivePrice);
        return c.json({ ok: true, count: result.length, data: result });
      } catch (err) {
        const message = (err as Error).message;
        // Returning 503 BEFORE settlement guarantees buyer is NEVER charged for timed-out/failed calls!
        c.header('Retry-After', '30');
        return c.json(
          {
            ok: false,
            error: message === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_EXECUTION_ERROR',
            detail: message,
          },
          503
        );
      }
    });

    // Channel 2b: Streamable HTTP MCP Server (`POST /tools/:slug/mcp`)
    // `initialize`, `notifications/initialized`, `ping`, and `tools/list` are FREE ($0.00);
    // `tools/call` invokes x402 payment verification + 8s pre-settlement guard + settlement!
    const mcpPaidMiddleware = paymentMiddleware(
      {
        [`POST /tools/${tool.slug}/mcp`]: {
          accepts: {
            scheme: 'exact',
            network: BASE_CHAIN_CAIP2 as `${string}:${string}`,
            payTo: async () => (await resolveTreasuryAndPricingContext(env)).payTo,
            price: async () => {
              const { monthlySettledTxCount } = await resolveTreasuryAndPricingContext(env);
              return `$${calculateEffectiveX402Price(tool.priceUsdc, monthlySettledTxCount)}`;
            },
            maxTimeoutSeconds: 60,
          },
          description: `MCP tools/call for ${tool.title}`,
          mimeType: 'application/json',
          unpaidResponseBody: () => {
            record402Challenge(env, ctx, tool.productId);
            return {
              contentType: 'application/json',
              body: {
                jsonrpc: '2.0',
                error: {
                  code: 402,
                  message: 'x402 Payment Required for MCP tools/call',
                },
              },
            };
          },
        },
      },
      resourceServer,
      undefined,
      undefined,
      true
    );

    app.post(`/tools/${tool.slug}/mcp`, async (c) => {
      const rawText = await c.req.text();
      let rpc: {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: { name?: string; arguments?: unknown };
      };

      try {
        rpc = JSON.parse(rawText) as typeof rpc;
      } catch {
        return c.json(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          400
        );
      }

      if (rpc.method === 'initialize') {
        return c.json({
          jsonrpc: '2.0',
          id: rpc.id ?? 1,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: `project-gold-mcp-${tool.slug}`,
              version: '1.0.0',
            },
          },
        });
      }

      if (rpc.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }

      if (rpc.method === 'ping') {
        return c.json({ jsonrpc: '2.0', id: rpc.id ?? 1, result: {} });
      }

      if (rpc.method === 'tools/list') {
        const { monthlySettledTxCount } = await resolveTreasuryAndPricingContext(env);
        const effPrice = calculateEffectiveX402Price(
          tool.priceUsdc,
          monthlySettledTxCount
        );
        return c.json({
          jsonrpc: '2.0',
          id: rpc.id ?? 1,
          result: {
            tools: [
              {
                name: tool.slug,
                title: tool.title,
                description: `${tool.description} (x402 Base USDC: $${effPrice}/call)`,
                inputSchema: zodToJsonSchema(tool.inputSchema),
              },
            ],
          },
        });
      }

      if (rpc.method === 'tools/call') {
        // Validate arguments BEFORE payment settlement so malformed calls never charge buyer
        const parsedArgs = tool.inputSchema.safeParse(rpc.params?.arguments ?? {});
        if (!parsedArgs.success) {
          return c.json(
            {
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              error: {
                code: -32602,
                message: 'Invalid tool arguments',
                data: parsedArgs.error.issues,
              },
            },
            400
          );
        }

        // Delegate to @x402/hono middleware for challenge / verify / pre-settlement timeout guard / settle
        const subApp = new Hono<{ Bindings: EdgeGatewayBindings }>();
        subApp.use(`/tools/${tool.slug}/mcp`, mcpPaidMiddleware);
        subApp.post(`/tools/${tool.slug}/mcp`, async (subCtx) => {
          try {
            const items = await executeWithTimeoutGuard(tool, parsedArgs.data, timeoutMs);
            const { monthlySettledTxCount } = await resolveTreasuryAndPricingContext(env);
            const effPrice = calculateEffectiveX402Price(
              tool.priceUsdc,
              monthlySettledTxCount
            );
            recordSettledCall(env, ctx, tool.productId, effPrice);

            return subCtx.json({
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              result: {
                content: [{ type: 'text', text: JSON.stringify(items) }],
                structuredContent: { count: items.length, data: items },
                isError: false,
              },
            });
          } catch (err) {
            const msg = (err as Error).message;
            subCtx.header('Retry-After', '30');
            return subCtx.json(
              {
                jsonrpc: '2.0',
                id: rpc.id ?? 1,
                error: { code: -32000, message: msg },
              },
              503
            );
          }
        });

        const clonedReq = new Request(c.req.url, {
          method: 'POST',
          headers: c.req.raw.headers,
          body: rawText,
        });
        return subApp.fetch(clonedReq, env, ctx);
      }

      return c.json(
        {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32601, message: `Method not found: ${rpc.method}` },
        },
        404
      );
    });
  }

  return app;
}

export default {
  async fetch(
    request: Request,
    env: EdgeGatewayBindings,
    ctx: ExecutionContext
  ): Promise<Response> {
    const app = buildEdgeGatewayApp(env, ctx);
    return app.fetch(request, env, ctx);
  },
};
