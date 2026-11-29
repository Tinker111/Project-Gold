import { Hono } from 'hono';
import { z } from 'zod';
import { verifyHmacRequest } from './hmac.js';

const CROCKFORD_32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function generateUlid(nowMs: number = Date.now()): string {
  let time = nowMs;
  let timeChars = '';
  for (let i = 0; i < 10; i++) {
    timeChars = CROCKFORD_32[time % 32]! + timeChars;
    time = Math.floor(time / 32);
  }
  const randBytes = new Uint8Array(16);
  crypto.getRandomValues(randBytes);
  let randChars = '';
  for (let i = 0; i < 16; i++) {
    randChars += CROCKFORD_32[randBytes[i]! % 32]!;
  }
  return timeChars + randChars;
}

const safeGlobalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export interface OrchestratorBindings {
  DB: D1Database;
  ORCHESTRATOR_HMAC_SECRET: string;
  GH_DISPATCH_PAT?: string;
  GITHUB_REPO_OWNER?: string;
  GITHUB_REPO_NAME?: string;
  GITHUB_WORKFLOW_FILE?: string;
  GITHUB_REF?: string;
  APIFY_TOKEN?: string;
  BASE_PAYOUT_ADDRESS?: string;
  AGENT_OPS_WALLET_ADDRESS?: string;
  BASE_RPC_URL?: string;
}

const CANONICAL_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

export type DispatchedJob = {
  dispatched: boolean;
  jobType?: 'SCOUT' | 'BUILD' | 'REPAIR' | 'CANARY';
  targetId?: string;
  reason: string;
  githubStatus?: number;
};

const CiReportBodySchema = z.object({
  jobType: z.enum(['SCOUT', 'BUILD', 'REPAIR', 'CANARY']),
  targetId: z.string().optional(),
  timestamp: z.string(),
  quotaUpdates: z
    .array(
      z.object({
        providerId: z.string(),
        rpdUsed: z.number().int().nonnegative(),
        dayWindow: z.string(),
        cooldownUntil: z.string().nullable().optional(),
        consecutiveErrors: z.number().int().nonnegative().default(0),
      })
    )
    .default([]),
  scoutResult: z
    .object({
      candidates: z.array(
        z.object({
          id: z.string(),
          slug: z.string(),
          title: z.string(),
          archetype: z.enum([
            'public_registry',
            'b2b_catalog',
            'deterministic_utility',
            'site_auditor',
          ]),
          sourceSignalJson: z.string(),
          targetOriginsJson: z.string(),
          demandScore: z.number(),
          determinismScore: z.number(),
          volatilityRisk: z.number(),
          evScore: z.number(),
          complianceStatus: z.enum(['PENDING', 'PASSED', 'BLOCKED']),
          complianceReason: z.string().optional(),
          status: z.enum(['SCOUTED', 'APPROVED', 'REJECTED', 'CONVERTED']),
        })
      ),
    })
    .optional(),
  buildResult: z
    .object({
      opportunityId: z.string(),
      productId: z.string(),
      slug: z.string(),
      succeeded: z.boolean(),
      accessRestricted: z.boolean().default(false),
      version: z.string().default('0.1.0'),
      apifyActorId: z.string().optional(),
      apifyPpeEventUsd: z.number().optional(),
      edgeWorkerUrl: z.string().optional(),
      x402CallPriceUsdc: z.number().optional(),
      githubDocsPath: z.string().optional(),
      latencyMs: z.number().int().nonnegative().default(0),
      failureReason: z.string().optional(),
    })
    .optional(),
  repairResult: z
    .object({
      productId: z.string(),
      slug: z.string(),
      action: z.enum(['REPAIRED', 'FAILED_ATTEMPT', 'DEPRECATE']),
      version: z.string().optional(),
      reason: z.string().optional(),
      latencyMs: z.number().int().nonnegative().default(0),
    })
    .optional(),
  canaryResult: z
    .object({
      results: z.array(
        z.object({
          productId: z.string(),
          slug: z.string(),
          passed: z.boolean(),
          latencyMs: z.number().int().nonnegative(),
          accessRestricted: z.boolean().default(false),
          errorReason: z.string().optional(),
        })
      ),
    })
    .optional(),
});

async function queryBaseUsdcBalance(
  walletAddress: string | undefined,
  rpcUrl: string,
  fetchImpl: typeof fetch
): Promise<number | null> {
  if (!walletAddress || !/^0x[a-fA-F0-9]{40}$/.test(walletAddress)) {
    return null;
  }
  const paddedAddr = walletAddress.slice(2).toLowerCase().padStart(64, '0');
  const callData = `0x70a08231${paddedAddr}`;
  try {
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to: CANONICAL_BASE_USDC, data: callData }, 'latest'],
      }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: string };
    if (!body.result || body.result === '0x') return 0;
    const rawUnits = BigInt(body.result);
    return Number(rawUnits) / 1_000_000;
  } catch {
    return null;
  }
}

/**
 * Priority 0a: Sync LLM quota windows, Apify account credit, Base USDC balances, and Negative-Margin Shield.
 */
export async function syncTreasuryAndQuotas(
  env: OrchestratorBindings,
  now: Date = new Date(),
  fetchImpl: typeof fetch = safeGlobalFetch
): Promise<{ phase: 1 | 2; apifyRemainingUsd: number }> {
  const todayUtc = now.toISOString().slice(0, 10);

  // 1. Reset daily LLM RPD counters on UTC day rollover
  await env.DB.prepare(
    `UPDATE llm_quota_buckets
     SET rpd_used = 0, day_window = ?1, consecutive_errors = 0
     WHERE day_window != ?1`
  )
    .bind(todayUtc)
    .run();

  // 2. Sync Apify monthly free-credit remaining if APIFY_TOKEN configured
  let apifyRemainingUsd = 5.0;
  if (env.APIFY_TOKEN) {
    try {
      const res = await fetchImpl(
        `https://api.apify.com/v2/users/me/limits?token=${encodeURIComponent(env.APIFY_TOKEN)}`,
        { signal: AbortSignal.timeout(6_000) }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          data?: {
            limits?: { maxMonthlyUsageUsd?: number };
            current?: { monthlyUsageUsd?: number };
          };
        };
        const max = json.data?.limits?.maxMonthlyUsageUsd ?? 5.0;
        const used = json.data?.current?.monthlyUsageUsd ?? 0;
        apifyRemainingUsd = Math.max(0, Number((max - used).toFixed(4)));
      }
    } catch {
      // Keep last known or default
    }
  }

  // 3. Aggregate historical Apify net USD + x402 settled USDC from metrics_daily
  const revTotals = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(apify_net_usd), 0) AS total_apify_net,
       COALESCE(SUM(x402_settled_usdc), 0) AS total_x402_usdc
     FROM metrics_daily`
  ).first<{ total_apify_net: number; total_x402_usdc: number }>();

  const cumulativeApifyNetUsd = revTotals?.total_apify_net ?? 0;
  const rpcUrl = env.BASE_RPC_URL ?? 'https://mainnet.base.org';

  const onChainCold = await queryBaseUsdcBalance(
    env.BASE_PAYOUT_ADDRESS,
    rpcUrl,
    fetchImpl
  );
  const onChainOps = await queryBaseUsdcBalance(
    env.AGENT_OPS_WALLET_ADDRESS,
    rpcUrl,
    fetchImpl
  );

  const prevLedger = await env.DB.prepare(
    `SELECT cumulative_reinvested_usdc FROM treasury_ledger ORDER BY recorded_at DESC LIMIT 1`
  ).first<{ cumulative_reinvested_usdc: number }>();

  const cumulativeX402ColdUsdc = Math.max(
    revTotals?.total_x402_usdc ?? 0,
    onChainCold ?? 0
  );
  const cumulativeX402OpsUsdc = onChainOps ?? 0;
  const cumulativeReinvestedUsdc = prevLedger?.cumulative_reinvested_usdc ?? 0;

  const phase: 1 | 2 =
    cumulativeApifyNetUsd + cumulativeX402ColdUsdc >= 50.0 ? 2 : 1;

  await env.DB.prepare(
    `INSERT INTO treasury_ledger (
       id, recorded_at, phase, cumulative_apify_net_usd,
       cumulative_x402_cold_usdc, cumulative_x402_ops_usdc,
       cumulative_reinvested_usdc, apify_free_credit_remaining_usd
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  )
    .bind(
      generateUlid(),
      now.toISOString(),
      phase,
      cumulativeApifyNetUsd,
      cumulativeX402ColdUsdc,
      cumulativeX402OpsUsdc,
      cumulativeReinvestedUsdc,
      apifyRemainingUsd
    )
    .run();

  // 4. Negative-Margin Shield across active LIVE products
  const marginRows = await env.DB.prepare(
    `SELECT
       p.id, p.apify_actor_id, p.price_raised_once,
       COALESCE(SUM(m.apify_external_runs), 0) AS runs,
       COALESCE(SUM(m.apify_paid_events), 0) AS events,
       COALESCE(SUM(m.apify_gross_usd), 0) AS gross_usd,
       COALESCE(SUM(m.apify_platform_cost_usd), 0) AS cost_usd
     FROM products p
     JOIN metrics_daily m ON m.product_id = p.id
     WHERE p.state = 'LIVE'
     GROUP BY p.id
     HAVING runs >= 5 AND gross_usd > 0`
  ).all<{
    id: string;
    apify_actor_id: string | null;
    price_raised_once: number;
    runs: number;
    events: number;
    gross_usd: number;
    cost_usd: number;
  }>();

  for (const row of marginRows.results ?? []) {
    if (row.cost_usd > 0.45 * row.gross_usd) {
      if (row.price_raised_once >= 1) {
        await env.DB.prepare(
          `UPDATE products
           SET state = 'DEPRECATED',
               deprecated_at = ?1,
               deprecation_reason = 'UNFIXABLE_NEGATIVE_MARGIN',
               updated_at = ?1
           WHERE id = ?2`
        )
          .bind(now.toISOString(), row.id)
          .run();
      } else {
        const perEventCost = row.events > 0 ? row.cost_usd / row.events : 0.001;
        const newPrice = Math.max(0.003, Number((perEventCost * 4.5).toFixed(4)));
        await env.DB.prepare(
          `UPDATE products
           SET apify_ppe_event_usd = ?1, price_raised_once = 1, updated_at = ?2
           WHERE id = ?3`
        )
          .bind(newPrice, now.toISOString(), row.id)
          .run();
      }
    }
  }

  return { phase, apifyRemainingUsd };
}

/**
 * Priority 0b: 30-Day Dead-Tool Reaper (01 Section 4 & 03 Section 3 Guardrail 6).
 * Unlists & deprecates LIVE products >= 30 days old with 0 external paid events.
 */
export async function runDeadToolReaper(
  env: OrchestratorBindings,
  now: Date = new Date(),
  fetchImpl: typeof fetch = safeGlobalFetch
): Promise<string[]> {
  const cutoffIso = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const staleRows = await env.DB.prepare(
    `SELECT
       p.id, p.slug, p.apify_actor_id,
       COALESCE(SUM(m.apify_paid_events + m.x402_settled_calls), 0) AS total_paid_events
     FROM products p
     LEFT JOIN metrics_daily m ON m.product_id = p.id
     WHERE p.state = 'LIVE'
       AND p.published_at IS NOT NULL
       AND p.published_at <= ?1
     GROUP BY p.id
     HAVING total_paid_events = 0`
  )
    .bind(cutoffIso)
    .all<{
      id: string;
      slug: string;
      apify_actor_id: string | null;
      total_paid_events: number;
    }>();

  const reapedSlugs: string[] = [];
  for (const row of staleRows.results ?? []) {
    if (row.apify_actor_id && env.APIFY_TOKEN) {
      try {
        await fetchImpl(
          `https://api.apify.com/v2/acts/${encodeURIComponent(row.apify_actor_id)}?token=${encodeURIComponent(env.APIFY_TOKEN)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isPublic: false }),
            signal: AbortSignal.timeout(8_000),
          }
        );
      } catch {
        // Proceed with D1 deprecation even if Apify API call transiently fails
      }
    }

    await env.DB.prepare(
      `UPDATE products
       SET state = 'DEPRECATED',
           deprecated_at = ?1,
           deprecation_reason = 'REAPER_30D_ZERO_PAID_EVENTS',
           updated_at = ?1
       WHERE id = ?2`
    )
      .bind(now.toISOString(), row.id)
      .run();

    reapedSlugs.push(row.slug);
  }

  return reapedSlugs;
}

async function dispatchGitHubWorkflow(
  env: OrchestratorBindings,
  jobType: 'SCOUT' | 'BUILD' | 'REPAIR' | 'CANARY',
  targetId: string | undefined,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; status: number }> {
  if (!env.GH_DISPATCH_PAT) {
    return { ok: true, status: 202 };
  }

  const owner = env.GITHUB_REPO_OWNER ?? 'gold-utility-labs';
  const repo = env.GITHUB_REPO_NAME ?? 'project-gold-factory';
  const workflow = env.GITHUB_WORKFLOW_FILE ?? 'agent-cycle.yml';
  const ref = env.GITHUB_REF ?? 'main';

  const res = await fetchImpl(
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_PAT}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'ProjectGold-Orchestrator/1.0',
      },
      body: JSON.stringify({
        ref,
        inputs: {
          job_type: jobType,
          target_id: targetId ?? '',
        },
      }),
      signal: AbortSignal.timeout(10_000),
    }
  );

  return { ok: res.ok, status: res.status };
}

async function computeCodingQuotaRatioFromD1(
  db: D1Database,
  phase: 1 | 2
): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT provider_id, rpd_limit, rpd_used
       FROM llm_quota_buckets
       WHERE provider_id IN ('gemini_free', 'cerebras_free', 'openrouter_free')`
    )
    .all<{ provider_id: string; rpd_limit: number; rpd_used: number }>();

  const list = rows.results ?? [];
  if (list.length === 0) return 1.0;

  let totalCap = 0;
  let totalRem = 0;
  for (const r of list) {
    const cap =
      r.provider_id === 'openrouter_free' && phase === 2 ? 950 : r.rpd_limit;
    totalCap += cap;
    totalRem += Math.max(0, cap - r.rpd_used);
  }
  return totalCap === 0 ? 1.0 : totalRem / totalCap;
}

/**
 * Deterministic 4-Hour Cron State Machine (01-Zero-Cost-Architecture.md Section 4).
 * Dispatches at most ONE bounded workflow batch per tick in strict priority order.
 */
export async function runOrchestratorTick(
  env: OrchestratorBindings,
  options: {
    now?: Date;
    forceInitial?: boolean;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<DispatchedJob> {
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? safeGlobalFetch;
  const todayUtc = now.toISOString().slice(0, 10);

  // Priority 0: Treasury & Quota Sync + Midnight UTC 30-Day Reaper
  const { phase } = await syncTreasuryAndQuotas(env, now, fetchImpl);
  if (now.getUTCHours() === 0) {
    await runDeadToolReaper(env, now, fetchImpl);
  }

  // Priority 1: Revenue Defense (REPAIRING)
  const repairingProduct = await env.DB.prepare(
    `SELECT id, slug FROM products WHERE state = 'REPAIRING' ORDER BY updated_at ASC LIMIT 1`
  ).first<{ id: string; slug: string }>();

  if (repairingProduct) {
    const gh = await dispatchGitHubWorkflow(
      env,
      'REPAIR',
      repairingProduct.id,
      fetchImpl
    );
    return {
      dispatched: gh.ok,
      jobType: 'REPAIR',
      targetId: repairingProduct.id,
      reason: `Priority 1: Repairing revenue/LIVE product ${repairingProduct.slug}`,
      githubStatus: gh.status,
    };
  }

  // Priority 2: Daily Canary Sweep (once per 24h across active LIVE tools)
  const unprobedLive = await env.DB.prepare(
    `SELECT p.id
     FROM products p
     LEFT JOIN metrics_daily m
       ON m.product_id = p.id AND m.metric_date = ?1
     WHERE p.state = 'LIVE' AND m.product_id IS NULL
     LIMIT 1`
  )
    .bind(todayUtc)
    .first<{ id: string }>();

  if (unprobedLive && !options.forceInitial) {
    const gh = await dispatchGitHubWorkflow(env, 'CANARY', undefined, fetchImpl);
    return {
      dispatched: gh.ok,
      jobType: 'CANARY',
      reason: 'Priority 2: Daily canary health sweep across LIVE products',
      githubStatus: gh.status,
    };
  }

  // Count APPROVED opportunities in queue
  const approvedCountRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM opportunities WHERE status = 'APPROVED' AND compliance_status = 'PASSED'`
  ).first<{ cnt: number }>();
  const approvedCount = approvedCountRow?.cnt ?? 0;

  // Check if an interrupted BUILDING product needs retry before popping a new opportunity
  const buildingProduct = await env.DB.prepare(
    `SELECT id, opportunity_id, slug FROM products WHERE state = 'BUILDING' ORDER BY updated_at ASC LIMIT 1`
  ).first<{ id: string; opportunity_id: string; slug: string }>();

  const codingQuotaRatio = await computeCodingQuotaRatioFromD1(env.DB, phase);
  const minApprovedForBuild = options.forceInitial ? 1 : 3;

  // Priority 3: New Product Build (APPROVED -> BUILDING -> VERIFYING -> LIVE)
  if (codingQuotaRatio >= 0.3 && (buildingProduct || approvedCount >= minApprovedForBuild)) {
    let targetOppId = buildingProduct?.opportunity_id;
    let targetSlug = buildingProduct?.slug;

    if (!targetOppId) {
      const nextOpp = await env.DB.prepare(
        `SELECT id, slug FROM opportunities
         WHERE status = 'APPROVED' AND compliance_status = 'PASSED'
         ORDER BY ev_score DESC
         LIMIT 1`
      ).first<{ id: string; slug: string }>();

      if (nextOpp) {
        targetOppId = nextOpp.id;
        targetSlug = nextOpp.slug;
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE opportunities SET status = 'CONVERTED' WHERE id = ?1`
          ).bind(nextOpp.id),
          env.DB.prepare(
            `INSERT OR IGNORE INTO products (id, opportunity_id, slug, state, version, updated_at)
             VALUES (?1, ?2, ?3, 'BUILDING', '0.1.0', ?4)`
          ).bind(generateUlid(), nextOpp.id, nextOpp.slug, now.toISOString()),
        ]);
      }
    }

    if (targetOppId) {
      const gh = await dispatchGitHubWorkflow(env, 'BUILD', targetOppId, fetchImpl);
      return {
        dispatched: gh.ok,
        jobType: 'BUILD',
        targetId: targetOppId,
        reason: `Priority 3: Building approved product ${targetSlug}`,
        githubStatus: gh.status,
      };
    }
  }

  // Priority 4: Opportunity Refill (SCOUT) when APPROVED queue < 5
  if (approvedCount < 5) {
    const gh = await dispatchGitHubWorkflow(env, 'SCOUT', undefined, fetchImpl);
    return {
      dispatched: gh.ok,
      jobType: 'SCOUT',
      reason: `Priority 4: Refilling opportunity queue (current APPROVED=${approvedCount} < 5)`,
      githubStatus: gh.status,
    };
  }

  return {
    dispatched: false,
    reason: 'IDLE: Portfolio healthy, canary complete, and quota/queue thresholds satisfied.',
  };
}

export function createOrchestratorApp(fetchImpl: typeof fetch = safeGlobalFetch): Hono<{
  Bindings: OrchestratorBindings;
}> {
  const app = new Hono<{ Bindings: OrchestratorBindings }>();

  // 1. Public Read-Only Telemetry Status Endpoint (Zero Secrets Exposed)
  app.get('/status', async (c) => {
    const [oppSummary, prodSummary, liveProducts, quotas, ledger, revenue30d] =
      await Promise.all([
        c.env.DB.prepare(
          `SELECT status, COUNT(*) AS count FROM opportunities GROUP BY status`
        ).all<{ status: string; count: number }>(),
        c.env.DB.prepare(
          `SELECT state, COUNT(*) AS count FROM products GROUP BY state`
        ).all<{ state: string; count: number }>(),
        c.env.DB.prepare(
          `SELECT slug, version, apify_actor_id, apify_ppe_event_usd, edge_worker_url, x402_call_price_usdc, published_at
           FROM products WHERE state = 'LIVE' ORDER BY published_at DESC`
        ).all(),
        c.env.DB.prepare(
          `SELECT provider_id, model_primary, rpd_limit, rpd_used, day_window, cooldown_until, consecutive_errors
           FROM llm_quota_buckets ORDER BY provider_id`
        ).all(),
        c.env.DB.prepare(
          `SELECT phase, cumulative_apify_net_usd, cumulative_x402_cold_usdc, cumulative_x402_ops_usdc, cumulative_reinvested_usdc, apify_free_credit_remaining_usd, recorded_at
           FROM treasury_ledger ORDER BY recorded_at DESC LIMIT 1`
        ).first(),
        c.env.DB.prepare(
          `SELECT
             COALESCE(SUM(apify_external_runs), 0) AS apify_runs_30d,
             COALESCE(SUM(apify_net_usd), 0) AS apify_net_usd_30d,
             COALESCE(SUM(x402_settled_calls), 0) AS x402_calls_30d,
             COALESCE(SUM(x402_settled_usdc), 0) AS x402_usdc_30d
           FROM metrics_daily
           WHERE metric_date >= date('now', '-30 days')`
        ).first(),
      ]);

    return c.json({
      ok: true,
      service: 'project-gold-orchestrator',
      generatedAt: new Date().toISOString(),
      opportunitiesByStatus: oppSummary.results ?? [],
      productsByState: prodSummary.results ?? [],
      liveProducts: liveProducts.results ?? [],
      revenueLast30Days: revenue30d ?? {},
      treasury: ledger ?? { phase: 1, apify_free_credit_remaining_usd: 5.0 },
      llmQuotaBuckets: quotas.results ?? [],
    });
  });

  // 2. HMAC-Authenticated Job Context Endpoint for GitHub Actions Runner
  app.get('/v1/job-context', async (c) => {
    const check = await verifyHmacRequest({
      secret: c.env.ORCHESTRATOR_HMAC_SECRET,
      timestampHeader: c.req.header('x-gold-timestamp'),
      signatureHeader: c.req.header('x-gold-signature'),
      rawBody: '',
    });
    if (!check.valid) {
      return c.json({ ok: false, error: check.reason }, 401);
    }

    const jobType = c.req.query('jobType') ?? 'SCOUT';
    const targetId = c.req.query('targetId') ?? '';

    const [quotas, liveProducts, existingSlugs, ledger] = await Promise.all([
      c.env.DB.prepare(`SELECT * FROM llm_quota_buckets`).all(),
      c.env.DB.prepare(
        `SELECT p.id, p.slug, p.x402_call_price_usdc, p.apify_ppe_event_usd, o.title, o.target_origins, o.archetype
         FROM products p
         JOIN opportunities o ON o.id = p.opportunity_id
         WHERE p.state = 'LIVE'`
      ).all(),
      c.env.DB.prepare(`SELECT slug FROM opportunities`).all<{ slug: string }>(),
      c.env.DB.prepare(
        `SELECT phase FROM treasury_ledger ORDER BY recorded_at DESC LIMIT 1`
      ).first<{ phase: number }>(),
    ]);

    let targetOpportunity: unknown = null;
    let targetProduct: unknown = null;

    if (jobType === 'BUILD' && targetId) {
      targetOpportunity = await c.env.DB.prepare(
        `SELECT * FROM opportunities WHERE id = ?1`
      )
        .bind(targetId)
        .first();
      targetProduct = await c.env.DB.prepare(
        `SELECT * FROM products WHERE opportunity_id = ?1`
      )
        .bind(targetId)
        .first();
    } else if (jobType === 'REPAIR' && targetId) {
      targetProduct = await c.env.DB.prepare(
        `SELECT p.*, o.title, o.target_origins, o.archetype
         FROM products p
         JOIN opportunities o ON o.id = p.opportunity_id
         WHERE p.id = ?1`
      )
        .bind(targetId)
        .first();
    }

    return c.json({
      ok: true,
      phase: ledger?.phase === 2 ? 2 : 1,
      quotas: quotas.results ?? [],
      liveProducts: liveProducts.results ?? [],
      existingSlugs: (existingSlugs.results ?? []).map((r) => r.slug),
      targetOpportunity,
      targetProduct,
    });
  });

  // 3. HMAC-Authenticated Day-0 Trigger Endpoint (04-Day0-Setup Step 5)
  app.post('/v1/trigger-initial', async (c) => {
    const rawBody = await c.req.text();
    const check = await verifyHmacRequest({
      secret: c.env.ORCHESTRATOR_HMAC_SECRET,
      timestampHeader: c.req.header('x-gold-timestamp'),
      signatureHeader: c.req.header('x-gold-signature'),
      rawBody,
    });
    if (!check.valid) {
      return c.json({ ok: false, error: check.reason }, 401);
    }

    const dispatched = await runOrchestratorTick(c.env, {
      forceInitial: true,
      fetchImpl,
    });
    return c.json({ ok: true, ...dispatched });
  });

  // 4. HMAC-Authenticated CI Telemetry Callback Endpoint (/v1/ci-report)
  app.post('/v1/ci-report', async (c) => {
    const rawBody = await c.req.text();
    const check = await verifyHmacRequest({
      secret: c.env.ORCHESTRATOR_HMAC_SECRET,
      timestampHeader: c.req.header('x-gold-timestamp'),
      signatureHeader: c.req.header('x-gold-signature'),
      rawBody,
    });
    if (!check.valid) {
      return c.json({ ok: false, error: check.reason }, 401);
    }

    let report: z.infer<typeof CiReportBodySchema>;
    try {
      report = CiReportBodySchema.parse(JSON.parse(rawBody));
    } catch (err) {
      return c.json({ ok: false, error: (err as Error).message }, 400);
    }

    const nowIso = new Date().toISOString();
    const todayUtc = nowIso.slice(0, 10);

    // Update LLM quota buckets
    for (const q of report.quotaUpdates) {
      await c.env.DB.prepare(
        `UPDATE llm_quota_buckets
         SET rpd_used = ?1, day_window = ?2, cooldown_until = ?3, consecutive_errors = ?4
         WHERE provider_id = ?5`
      )
        .bind(
          q.rpdUsed,
          q.dayWindow,
          q.cooldownUntil ?? null,
          q.consecutiveErrors,
          q.providerId
        )
        .run();
    }

    // Apply job-specific state transitions
    if (report.jobType === 'SCOUT' && report.scoutResult) {
      for (const cand of report.scoutResult.candidates) {
        await c.env.DB.prepare(
          `INSERT OR IGNORE INTO opportunities (
             id, slug, title, archetype, source_signal, target_origins,
             demand_score, determinism_score, volatility_risk, ev_score,
             compliance_status, compliance_reason, status, created_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`
        )
          .bind(
            cand.id,
            cand.slug,
            cand.title,
            cand.archetype,
            cand.sourceSignalJson,
            cand.targetOriginsJson,
            cand.demandScore,
            cand.determinismScore,
            cand.volatilityRisk,
            cand.evScore,
            cand.complianceStatus,
            cand.complianceReason ?? null,
            cand.status,
            nowIso
          )
          .run();
      }
    }

    if (report.jobType === 'BUILD' && report.buildResult) {
      const b = report.buildResult;
      const existingProd = await c.env.DB.prepare(
        `SELECT id, build_attempts FROM products WHERE opportunity_id = ?1 OR slug = ?2 LIMIT 1`
      )
        .bind(b.opportunityId, b.slug)
        .first<{ id: string; build_attempts: number }>();

      const prodId = existingProd?.id ?? b.productId;
      const attempts = (existingProd?.build_attempts ?? 0) + 1;

      if (b.succeeded) {
        await c.env.DB.prepare(
          `INSERT INTO products (
             id, opportunity_id, slug, state, version, apify_actor_id,
             apify_ppe_event_usd, edge_worker_url, x402_call_price_usdc,
             github_docs_path, build_attempts, published_at, updated_at
           ) VALUES (?1, ?2, ?3, 'LIVE', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
           ON CONFLICT(id) DO UPDATE SET
             state = 'LIVE',
             version = ?4,
             apify_actor_id = COALESCE(?5, products.apify_actor_id),
             apify_ppe_event_usd = COALESCE(?6, products.apify_ppe_event_usd),
             edge_worker_url = COALESCE(?7, products.edge_worker_url),
             x402_call_price_usdc = COALESCE(?8, products.x402_call_price_usdc),
             github_docs_path = COALESCE(?9, products.github_docs_path),
             build_attempts = ?10,
             published_at = COALESCE(products.published_at, ?11),
             updated_at = ?11`
        )
          .bind(
            prodId,
            b.opportunityId,
            b.slug,
            b.version,
            b.apifyActorId ?? null,
            b.apifyPpeEventUsd ?? 0.004,
            b.edgeWorkerUrl ?? null,
            b.x402CallPriceUsdc ?? 0.005,
            b.githubDocsPath ?? null,
            attempts,
            nowIso
          )
          .run();
      } else {
        // State Machine Rule: BUILDING -> DEPRECATED when build_attempts > 3 (or upstream access restricted)
        const shouldDeprecate = b.accessRestricted || attempts >= 3;
        const nextState = shouldDeprecate ? 'DEPRECATED' : 'BUILDING';
        await c.env.DB.prepare(
          `INSERT INTO products (
             id, opportunity_id, slug, state, build_attempts, deprecated_at, deprecation_reason, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
           ON CONFLICT(id) DO UPDATE SET
             state = ?4,
             build_attempts = ?5,
             deprecated_at = ?6,
             deprecation_reason = ?7,
             updated_at = ?8`
        )
          .bind(
            prodId,
            b.opportunityId,
            b.slug,
            nextState,
            attempts,
            shouldDeprecate ? nowIso : null,
            shouldDeprecate ? b.failureReason ?? 'MAX_BUILD_ATTEMPTS_EXCEEDED' : null,
            nowIso
          )
          .run();
      }
    }

    if (report.jobType === 'CANARY' && report.canaryResult) {
      for (const item of report.canaryResult.results) {
        await c.env.DB.prepare(
          `INSERT INTO metrics_daily (product_id, metric_date, canary_passed, avg_latency_ms)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(product_id, metric_date) DO UPDATE SET
             canary_passed = ?3,
             avg_latency_ms = ?4`
        )
          .bind(item.productId, todayUtc, item.passed ? 1 : 0, item.latencyMs)
          .run();

        if (item.passed) {
          await c.env.DB.prepare(
            `UPDATE products SET consecutive_canary_failures = 0, updated_at = ?1 WHERE id = ?2`
          )
            .bind(nowIso, item.productId)
            .run();
        } else if (item.accessRestricted) {
          // Zero-bypass rule: permanent 403/CAPTCHA immediately transitions to DEPRECATED
          await c.env.DB.prepare(
            `UPDATE products
             SET state = 'DEPRECATED',
                 deprecated_at = ?1,
                 deprecation_reason = ?2,
                 updated_at = ?1
             WHERE id = ?3`
          )
            .bind(
              nowIso,
              item.errorReason ?? 'UPSTREAM_ACCESS_RESTRICTED',
              item.productId
            )
            .run();
        } else {
          // 2 consecutive canary failures -> REPAIRING
          const prod = await c.env.DB.prepare(
            `SELECT consecutive_canary_failures FROM products WHERE id = ?1`
          )
            .bind(item.productId)
            .first<{ consecutive_canary_failures: number }>();
          const nextFailures = (prod?.consecutive_canary_failures ?? 0) + 1;
          const nextState = nextFailures >= 2 ? 'REPAIRING' : 'LIVE';
          await c.env.DB.prepare(
            `UPDATE products
             SET consecutive_canary_failures = ?1, state = ?2, updated_at = ?3
             WHERE id = ?4`
          )
            .bind(nextFailures, nextState, nowIso, item.productId)
            .run();
        }
      }
    }

    if (report.jobType === 'REPAIR' && report.repairResult) {
      const r = report.repairResult;
      const prod = await c.env.DB.prepare(
        `SELECT repair_attempts FROM products WHERE id = ?1`
      )
        .bind(r.productId)
        .first<{ repair_attempts: number }>();
      const attempts = (prod?.repair_attempts ?? 0) + 1;

      if (r.action === 'REPAIRED') {
        await c.env.DB.prepare(
          `UPDATE products
           SET state = 'LIVE',
               consecutive_canary_failures = 0,
               repair_attempts = ?1,
               version = COALESCE(?2, version),
               updated_at = ?3
           WHERE id = ?4`
        )
          .bind(attempts, r.version ?? null, nowIso, r.productId)
          .run();
      } else {
        // DEPRECATE immediately if requested OR if repair_attempts >= 2
        const shouldDeprecate = r.action === 'DEPRECATE' || attempts >= 2;
        await c.env.DB.prepare(
          `UPDATE products
           SET state = ?1,
               repair_attempts = ?2,
               deprecated_at = ?3,
               deprecation_reason = ?4,
               updated_at = ?5
           WHERE id = ?6`
        )
          .bind(
            shouldDeprecate ? 'DEPRECATED' : 'REPAIRING',
            attempts,
            shouldDeprecate ? nowIso : null,
            shouldDeprecate ? r.reason ?? 'MAX_REPAIR_ATTEMPTS_EXCEEDED' : null,
            nowIso,
            r.productId
          )
          .run();
      }
    }

    return c.json({ ok: true, processedJobType: report.jobType });
  });

  return app;
}

const defaultApp = createOrchestratorApp();

export default {
  fetch(request: Request, env: OrchestratorBindings, ctx: ExecutionContext) {
    return defaultApp.fetch(request, env, ctx);
  },
  async scheduled(
    _controller: ScheduledController,
    env: OrchestratorBindings,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(runOrchestratorTick(env).then(() => undefined));
  },
};
