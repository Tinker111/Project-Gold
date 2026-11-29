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

interface ApifySourceFile {
  name: string;
  format: 'TEXT';
  content: string;
}

function buildSelfContainedApifySourceFiles(
  repoRoot: string,
  slug: string,
  title: string,
  description: string,
  apifyEventPriceUsd: number
): ApifySourceFile[] {
  const productDir = path.join(repoRoot, 'products', slug);
  const schemaTs = fs.readFileSync(path.join(productDir, 'core/schema.ts'), 'utf8');
  const executeTs = fs.readFileSync(path.join(productDir, 'core/execute.ts'), 'utf8');
  const readmeMd = fs.readFileSync(path.join(productDir, 'README.md'), 'utf8');

  const inputSchemaPath = path.join(productDir, 'apify-actor/.actor/input_schema.json');
  const inputSchemaJson = fs.existsSync(inputSchemaPath)
    ? fs.readFileSync(inputSchemaPath, 'utf8')
    : JSON.stringify(
        {
          title: `${title} Input`,
          type: 'object',
          schemaVersion: 1,
          properties: {},
          additionalProperties: true,
        },
        null,
        2
      );

  const actorJson = JSON.stringify(
    {
      actorSpecification: 1,
      name: slug,
      title,
      description: description.slice(0, 300),
      version: '0.1',
      buildTag: 'latest',
      dockerfile: './Dockerfile',
      readme: './README.md',
      input: './input_schema.json',
      usesStandbyMode: false,
    },
    null,
    2
  );

  const ppeJson = JSON.stringify(
    {
      'actor-start': {
        eventTitle: 'Actor start',
        eventDescription: 'Flat initialization fee per run.',
        eventPriceUsd: 0.005,
      },
      'result-delivered': {
        eventTitle: 'Valid structured record delivered',
        eventDescription:
          'Charged per validated output record written to the dataset (first 2 records per run are free).',
        eventPriceUsd: apifyEventPriceUsd,
      },
    },
    null,
    2
  );

  const standalonePkgJson = JSON.stringify(
    {
      name: `${slug}-apify-actor`,
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: {
        start: 'tsx src/main.ts',
      },
      dependencies: {
        apify: '^3.3.2',
        cheerio: '^1.0.0',
        tsx: '^4.19.2',
        zod: '^3.24.2',
      },
    },
    null,
    2
  );

  const dockerfile = [
    'FROM apify/actor-node:22',
    'WORKDIR /usr/src/app',
    'COPY package.json ./',
    'RUN npm install --omit=dev --no-audit --no-fund',
    'COPY . ./',
    'CMD ["npx", "tsx", "src/main.ts"]',
    '',
  ].join('\n');

  const standaloneMainTs = [
    `import { Actor } from 'apify';`,
    `import { InputSchema, OutputItemSchema } from '../core/schema.js';`,
    `import { executeCore } from '../core/execute.js';`,
    ``,
    `const FREE_ITEMS_PER_RUN = 2;`,
    ``,
    `async function main(): Promise<void> {`,
    `  await Actor.init();`,
    `  try {`,
    `    const rawInput = await Actor.getInput();`,
    `    const input = InputSchema.parse(rawInput ?? {});`,
    `    const items = await executeCore(input);`,
    `    let billedCount = 0;`,
    `    for (let i = 0; i < items.length; i++) {`,
    `      const validated = OutputItemSchema.parse(items[i]);`,
    `      await Actor.pushData(validated);`,
    `      if (i >= FREE_ITEMS_PER_RUN) {`,
    `        try {`,
    `          const chargeResult = await Actor.charge({ eventName: 'result-delivered', count: 1 });`,
    `          if (chargeResult?.eventChargeLimitReached) break;`,
    `          billedCount++;`,
    `        } catch {`,
    `          // Non-PPE test run mode`,
    `        }`,
    `      }`,
    `    }`,
    `    await Actor.setStatusMessage(\`Delivered \${items.length} validated records (\${billedCount} billed).\`);`,
    `  } catch (err) {`,
    `    await Actor.fail(\`Execution failed without billing result events: \${(err as Error).message}\`);`,
    `  } finally {`,
    `    await Actor.exit();`,
    `  }`,
    `}`,
    ``,
    `void main();`,
    ``,
  ].join('\n');

  return [
    { name: '.actor/actor.json', format: 'TEXT', content: actorJson },
    { name: '.actor/input_schema.json', format: 'TEXT', content: inputSchemaJson },
    { name: '.actor/pay_per_event.json', format: 'TEXT', content: ppeJson },
    { name: 'input_schema.json', format: 'TEXT', content: inputSchemaJson },
    { name: 'README.md', format: 'TEXT', content: readmeMd },
    { name: 'package.json', format: 'TEXT', content: standalonePkgJson },
    { name: 'Dockerfile', format: 'TEXT', content: dockerfile },
    { name: 'core/schema.ts', format: 'TEXT', content: schemaTs },
    { name: 'core/execute.ts', format: 'TEXT', content: executeTs },
    { name: 'src/main.ts', format: 'TEXT', content: standaloneMainTs },
  ];
}

async function upsertAndBuildApifyActorViaApi(params: {
  repoRoot: string;
  slug: string;
  title: string;
  description: string;
  apifyEventPriceUsd: number;
  apifyToken: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const { fetchImpl, apifyToken } = params;
  const sourceFiles = buildSelfContainedApifySourceFiles(
    params.repoRoot,
    params.slug,
    params.title,
    params.description,
    params.apifyEventPriceUsd
  );

  // Lookup username to check if Actor already exists under `<username>~<slug>`
  const meRes = await fetchImpl(
    `https://api.apify.com/v2/users/me?token=${encodeURIComponent(apifyToken)}`,
    { signal: AbortSignal.timeout(10_000) }
  );
  if (!meRes.ok) {
    throw new Error(`APIFY_USERS_ME_FAILED: HTTP ${meRes.status}`);
  }
  const meJson = (await meRes.json()) as { data?: { username?: string } };
  const username = meJson.data?.username;
  const candidateHandle = username ? `${username}~${params.slug}` : '';

  const versionSpec = {
    versionNumber: '0.1',
    sourceType: 'SOURCE_FILES',
    buildTag: 'latest',
    sourceFiles,
  };

  let actorId: string | undefined;

  if (candidateHandle) {
    const existingRes = await fetchImpl(
      `https://api.apify.com/v2/acts/${encodeURIComponent(candidateHandle)}?token=${encodeURIComponent(apifyToken)}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (existingRes.ok) {
      const exJson = (await existingRes.json()) as { data?: { id?: string } };
      actorId = exJson.data?.id;
      if (actorId) {
        await fetchImpl(
          `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/versions/0.1?token=${encodeURIComponent(apifyToken)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(versionSpec),
            signal: AbortSignal.timeout(20_000),
          }
        );
      }
    }
  }

  if (!actorId) {
    const createRes = await fetchImpl(
      `https://api.apify.com/v2/acts?token=${encodeURIComponent(apifyToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: params.slug,
          title: params.title,
          description: params.description.slice(0, 300),
          isPublic: false,
          versions: [versionSpec],
        }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!createRes.ok) {
      const errBody = await createRes.text().catch(() => '');
      throw new Error(`APIFY_ACTOR_CREATE_FAILED: HTTP ${createRes.status} ${errBody.slice(0, 200)}`);
    }
    const createdJson = (await createRes.json()) as { data?: { id?: string } };
    actorId = createdJson.data?.id;
  }

  if (!actorId) {
    throw new Error('APIFY_ACTOR_ID_MISSING');
  }

  // Trigger Cloud Build and wait up to 120s for SUCCEEDED
  const buildRes = await fetchImpl(
    `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/builds?version=0.1&tag=latest&waitForFinish=120&token=${encodeURIComponent(apifyToken)}`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(135_000),
    }
  );
  if (!buildRes.ok) {
    throw new Error(`APIFY_BUILD_TRIGGER_FAILED: HTTP ${buildRes.status}`);
  }
  const buildJson = (await buildRes.json()) as { data?: { status?: string; id?: string } };
  let status = buildJson.data?.status;
  const buildId = buildJson.data?.id;

  // Poll briefly if build takes >120s
  let extraWaits = 0;
  while (status && !['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(status) && extraWaits < 6 && buildId) {
    extraWaits++;
    await new Promise((r) => setTimeout(r, 10_000));
    const checkRes = await fetchImpl(
      `https://api.apify.com/v2/actor-builds/${encodeURIComponent(buildId)}?token=${encodeURIComponent(apifyToken)}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (checkRes.ok) {
      const cj = (await checkRes.json()) as { data?: { status?: string } };
      status = cj.data?.status;
    }
  }

  if (status !== 'SUCCEEDED') {
    throw new Error(`APIFY_CLOUD_BUILD_NOT_SUCCEEDED: status=${status}`);
  }

  return actorId;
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
    try {
      apifyActorId = await upsertAndBuildApifyActorViaApi({
        repoRoot: req.repoRoot,
        slug: req.product.slug,
        title: req.product.title,
        description: req.product.description,
        apifyEventPriceUsd: req.product.apifyEventPriceUsd,
        apifyToken: req.apifyToken,
        fetchImpl,
      });
    } catch (err) {
      notes.push(`Apify cloud build deferred/failed: ${(err as Error).message.slice(0, 240)}`);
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

      if (putRes.ok) {
        apifyPublished = true;
        notes.push(`Published Apify PPE Actor ${apifyActorId} at $${apifyPpeEventUsd}/event`);
      } else {
        const putErrText = await putRes.text().catch(() => '');
        // Update private Actor metadata cleanly while owner completes one-time Apify Creator Profile / Payout Billing setup
        await fetchImpl(
          `https://api.apify.com/v2/acts/${encodeURIComponent(apifyActorId)}?token=${encodeURIComponent(req.apifyToken)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: req.product.title,
              description: req.product.description.slice(0, 300),
              categories: req.product.categories ?? ['BUSINESS', 'DEVELOPER_TOOLS'],
            }),
            signal: AbortSignal.timeout(10_000),
          }
        ).catch(() => undefined);

        notes.push(
          `Apify Actor ${apifyActorId} built & cloud-smoke-verified; public Store PPE listing awaits creator payout/profile setup (HTTP ${putRes.status}: ${putErrText.slice(0, 180)})`
        );
      }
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
