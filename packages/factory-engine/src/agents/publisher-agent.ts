import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  calculateSafeApifyEventPrice,
  runCfoPreflight,
} from '../gates/cfo-guard.js';
import {
  RegistryProductMeta,
  generateEdgeGatewayRegistry,
} from '../registry-generator.js';

const execFileAsync = promisify(execFile);

export const CLOUD_SMOKE_MAX_CHARGE_USD = 0.03;
export const CLOUD_SMOKE_MAX_ITEMS = 3;
export const CLOUD_SMOKE_TIMEOUT_SEC = 30;

export interface PublishRequest {
  repoRoot: string;
  product: RegistryProductMeta & {
    apifyEventPriceUsd: number;
    categories?: string[];
  };
  allLiveProducts: RegistryProductMeta[];
  edgeGatewayBaseUrl?: string;
  apifyToken?: string;
  cloudflareApiToken?: string;
  registerInMachineDirectories?: boolean;
  fetchImpl?: typeof fetch;
}

export interface PublishOutcome {
  edgeRegistryPath: string;
  catalogDocPath: string;
  edgeWorkerUrl: string;
  apifyPublished: boolean;
  apifyActorId?: string;
  apifyPpeEventUsd: number;
  cloudDeployExecuted: boolean;
  notes: string[];
}

function writeCatalogOpenApiAndDocs(
  repoRoot: string,
  product: PublishRequest['product'],
  edgeBaseUrl: string
): string {
  const catalogDir = path.join(repoRoot, 'catalog', product.slug);
  fs.mkdirSync(catalogDir, { recursive: true });

  const openApiSpec = {
    openapi: '3.1.0',
    info: {
      title: product.title,
      version: '0.1.0',
      description: product.description,
    },
    servers: [{ url: edgeBaseUrl }],
    paths: {
      [`/tools/${product.slug}/run`]: {
        post: {
          summary: `Execute ${product.title} via x402 Base USDC`,
          description: `Account-free micropayment endpoint ($${product.priceUsdc} USDC on Base eip155:8453).`,
          responses: {
            '200': { description: 'Validated JSON records delivered' },
            '402': { description: 'x402 Payment Required challenge header' },
            '503': { description: 'Upstream timeout prior to settlement (0 charge)' },
          },
        },
      },
      [`/tools/${product.slug}/mcp`]: {
        post: {
          summary: `Streamable HTTP MCP endpoint for ${product.title}`,
          description:
            'JSON-RPC 2.0 MCP server: initialize and tools/list are $0.00; tools/call settles via x402 Base USDC.',
          responses: {
            '200': { description: 'MCP JSON-RPC response' },
            '402': { description: 'x402 Payment Required for tools/call' },
          },
        },
      },
    },
  };

  const openApiPath = path.join(catalogDir, 'openapi.json');
  fs.writeFileSync(openApiPath, JSON.stringify(openApiSpec, null, 2) + '\n', 'utf8');

  const srcReadme = path.join(repoRoot, 'products', product.slug, 'README.md');
  if (fs.existsSync(srcReadme)) {
    fs.copyFileSync(srcReadme, path.join(catalogDir, 'README.md'));
  }

  return path.relative(repoRoot, openApiPath).replace(/\\/g, '/');
}

/**
 * 5. PublisherAgent (01-Zero-Cost-Architecture.md Section 5 & 02 Section 3.3):
 * Updates consolidated Edge Gateway registry, generates OpenAPI 3.1 + catalog docs,
 * enforces CFO $0.03 cloud smoke cap + >= 4x CU PPE pricing on Apify Store,
 * and deploys Cloudflare Edge Gateway when credentials are present.
 */
export async function runPublisherAgent(req: PublishRequest): Promise<PublishOutcome> {
  const fetchImpl = req.fetchImpl ?? fetch;
  const notes: string[] = [];
  const edgeBaseUrl = (
    req.edgeGatewayBaseUrl ?? 'https://project-gold-edge-gateway.workers.dev'
  ).replace(/\/$/, '');

  // 1. Ensure current product is included in consolidated Edge Gateway registry
  const mergedLive = new Map<string, RegistryProductMeta>();
  for (const item of req.allLiveProducts) {
    mergedLive.set(item.slug, item);
  }
  mergedLive.set(req.product.slug, {
    productId: req.product.productId,
    slug: req.product.slug,
    title: req.product.title,
    description: req.product.description,
    priceUsdc: req.product.priceUsdc,
  });

  const edgeRegistryPath = generateEdgeGatewayRegistry(req.repoRoot, [
    ...mergedLive.values(),
  ]);
  const catalogDocPath = writeCatalogOpenApiAndDocs(
    req.repoRoot,
    req.product,
    edgeBaseUrl
  );

  let apifyPublished = false;
  let apifyActorId: string | undefined;
  let apifyPpeEventUsd = Math.max(0.002, req.product.apifyEventPriceUsd);
  let cloudDeployExecuted = false;

  // 2. Channel 1: Apify Store Zero-UI PPE Deployment (gated by CFO Preflight)
  const cfo = await runCfoPreflight(req.apifyToken, fetchImpl);
  if (req.apifyToken && cfo.canRunApifyCloudSmoke) {
    const actorDir = path.join(req.repoRoot, 'products', req.product.slug, 'apify-actor');
    try {
      const pushOut = await execFileAsync('npx', ['apify-cli', 'push', '--json'], {
        cwd: actorDir,
        env: { ...process.env, APIFY_TOKEN: req.apifyToken },
        timeout: 180_000,
      });
      const parsedPush = JSON.parse(pushOut.stdout) as { id?: string };
      apifyActorId = parsedPush.id;
    } catch (err) {
      notes.push(`Apify CLI push skipped/failed: ${(err as Error).message.slice(0, 200)}`);
    }

    if (apifyActorId) {
      // Capped Cloud Smoke Test: maxItems=3 & maxTotalChargeUsd=0.03 & timeout=30
      const smokeUrl =
        `https://api.apify.com/v2/acts/${encodeURIComponent(apifyActorId)}/run-sync-get-dataset-items` +
        `?token=${encodeURIComponent(req.apifyToken)}` +
        `&maxItems=${CLOUD_SMOKE_MAX_ITEMS}` +
        `&maxTotalChargeUsd=${CLOUD_SMOKE_MAX_CHARGE_USD}` +
        `&timeout=${CLOUD_SMOKE_TIMEOUT_SEC}`;

      const smokeRes = await fetchImpl(smokeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(40_000),
      });

      if (!smokeRes.ok) {
        throw new Error(
          `APIFY_CLOUD_SMOKE_FAILED: HTTP ${smokeRes.status} for Actor ${apifyActorId}`
        );
      }

      const smokeItems = (await smokeRes.json()) as unknown[];
      if (!Array.isArray(smokeItems) || smokeItems.length === 0) {
        throw new Error(`APIFY_CLOUD_SMOKE_EMPTY: Actor ${apifyActorId} returned 0 items.`);
      }

      // Measure actual platform compute cost from latest run if available
      let measuredCuCostPerItemUsd = 0.0004;
      try {
        const runsRes = await fetchImpl(
          `https://api.apify.com/v2/acts/${encodeURIComponent(apifyActorId)}/runs/last?token=${encodeURIComponent(req.apifyToken)}`,
          { signal: AbortSignal.timeout(8_000) }
        );
        if (runsRes.ok) {
          const runJson = (await runsRes.json()) as {
            data?: { usageTotalUsd?: number };
          };
          if (typeof runJson.data?.usageTotalUsd === 'number' && smokeItems.length > 0) {
            measuredCuCostPerItemUsd = runJson.data.usageTotalUsd / smokeItems.length;
          }
        }
      } catch {
        // Keep conservative default 0.0004
      }

      apifyPpeEventUsd = Math.max(
        req.product.apifyEventPriceUsd,
        calculateSafeApifyEventPrice(measuredCuCostPerItemUsd)
      );

      // Programmatic Store Monetization & Listing (PUT /v2/acts/{actorId})
      const putRes = await fetchImpl(
        `https://api.apify.com/v2/acts/${encodeURIComponent(apifyActorId)}?token=${encodeURIComponent(req.apifyToken)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            isPublic: true,
            title: req.product.title,
            description: req.product.description.slice(0, 300),
            categories: req.product.categories ?? ['BUSINESS', 'DEVELOPER_TOOLS'],
            pricingInfos: [
              {
                pricingModel: 'PAY_PER_EVENT',
                startedAt: new Date().toISOString(),
                pricingPerEvent: {
                  actorChargeEvents: {
                    'actor-start': {
                      eventTitle: 'Actor start',
                      eventDescription: 'Run initialization',
                      eventPriceUsd: 0.005,
                    },
                    'result-delivered': {
                      eventTitle: 'Validated record delivered',
                      eventDescription:
                        'Per validated record after 2 free trial items per run',
                      eventPriceUsd: apifyPpeEventUsd,
                    },
                  },
                },
              },
            ],
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );

      if (!putRes.ok) {
        throw new Error(`APIFY_STORE_PUT_FAILED: HTTP ${putRes.status}`);
      }
      apifyPublished = true;
      notes.push(`Published Apify PPE Actor ${apifyActorId} at $${apifyPpeEventUsd}/event`);
    }
  } else if (cfo.reason) {
    notes.push(`Apify cloud publish deferred: ${cfo.reason}`);
  }

  // 3. Channel 2: Cloudflare Edge Gateway Deploy
  if (req.cloudflareApiToken) {
    const gatewayDir = path.join(req.repoRoot, 'multi-tool-edge-gateway');
    await execFileAsync('npx', ['wrangler', 'deploy'], {
      cwd: gatewayDir,
      env: { ...process.env, CLOUDFLARE_API_TOKEN: req.cloudflareApiToken },
      timeout: 120_000,
    });
    cloudDeployExecuted = true;
    notes.push('Deployed multi-tool-edge-gateway to Cloudflare Workers');
  }

  const edgeWorkerUrl = `${edgeBaseUrl}/tools/${req.product.slug}/run`;

  // 4. Optional Open Machine-Payment Directory Registration
  if (req.registerInMachineDirectories && cloudDeployExecuted) {
    try {
      await fetchImpl('https://402index.io/api/v1/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: edgeWorkerUrl,
          mcpEndpoint: `${edgeBaseUrl}/tools/${req.product.slug}/mcp`,
          manifestUrl: `${edgeBaseUrl}/.well-known/agent.json`,
        }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort external directory indexing
    }
  }

  return {
    edgeRegistryPath,
    catalogDocPath,
    edgeWorkerUrl,
    apifyPublished,
    apifyActorId,
    apifyPpeEventUsd,
    cloudDeployExecuted,
    notes,
  };
}
