import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  Archetype,
  CanaryItemResult,
  CiReportPayload,
  JobTypeSchema,
  QuotaBucketUpdate,
  QuotaStateMap,
  RegistryProductMeta,
  currentUtcDayWindow,
  runAdversarialVerifier,
  runComplianceAndEVGate,
  runCoreBuilderAgent,
  runPublisherAgent,
  runScoutAgent,
  runSreMaintainerAgent,
  verifyGitDiffScope,
} from '@gold/factory-engine';
import { ulid } from 'ulid';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function signHmacSha256Hex(
  secret: string,
  timestampSec: string,
  rawBody: string
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(`${timestampSec}.${rawBody}`)
  );
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

interface OrchestratorJobContext {
  phase: 1 | 2;
  quotas: Array<{
    provider_id: string;
    rpd_used: number;
    day_window: string;
    cooldown_until: string | null;
    consecutive_errors: number;
  }>;
  liveProducts: Array<{
    id: string;
    slug: string;
    title: string;
    x402_call_price_usdc: number | null;
    apify_ppe_event_usd: number | null;
    target_origins: string;
    archetype: string;
  }>;
  existingSlugs: string[];
  targetOpportunity?: {
    id: string;
    slug: string;
    title: string;
    archetype: Archetype;
    source_signal: string;
    target_origins: string;
  } | null;
  targetProduct?: {
    id: string;
    opportunity_id: string;
    slug: string;
    version: string;
    title?: string;
    target_origins?: string;
    apify_ppe_event_usd?: number | null;
    x402_call_price_usdc?: number | null;
  } | null;
}

async function fetchJobContextFromOrchestrator(
  jobType: string,
  targetId?: string
): Promise<OrchestratorJobContext | null> {
  const callbackUrl = process.env.ORCHESTRATOR_CALLBACK_URL;
  const hmacSecret = process.env.ORCHESTRATOR_HMAC_SECRET;
  if (!callbackUrl || !hmacSecret) {
    return null;
  }

  const contextUrl = new URL('/v1/job-context', callbackUrl);
  contextUrl.searchParams.set('jobType', jobType);
  if (targetId) contextUrl.searchParams.set('targetId', targetId);

  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256Hex(hmacSecret, ts, '');

  const res = await fetch(contextUrl.toString(), {
    method: 'GET',
    headers: {
      'X-Gold-Timestamp': ts,
      'X-Gold-Signature': sig,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`ORCHESTRATOR_CONTEXT_FETCH_FAILED: HTTP ${res.status}`);
  }
  return (await res.json()) as OrchestratorJobContext;
}

async function discoverLocalLiveProducts(): Promise<RegistryProductMeta[]> {
  const productsRoot = path.join(REPO_ROOT, 'products');
  if (!fs.existsSync(productsRoot)) return [];
  const list: RegistryProductMeta[] = [];

  for (const entry of fs.readdirSync(productsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const schemaPath = path.join(productsRoot, entry.name, 'core/schema.ts');
    if (!fs.existsSync(schemaPath)) continue;

    const mod = (await import(pathToFileURL(schemaPath).href)) as {
      PricingMetadata?: {
        slug?: string;
        title?: string;
        description?: string;
        x402CallPriceUsdc?: number;
      };
    };
    list.push({
      productId: `local-${entry.name}`,
      slug: entry.name,
      title: mod.PricingMetadata?.title ?? entry.name,
      description: mod.PricingMetadata?.description ?? `${entry.name} API`,
      priceUsdc: mod.PricingMetadata?.x402CallPriceUsdc ?? 0.005,
    });
  }
  return list;
}

async function assertCleanGitScope(allowedSlug?: string): Promise<void> {
  const out = await execFileAsync('git', ['status', '--porcelain'], {
    cwd: REPO_ROOT,
  });
  const changedFiles = out.stdout
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);

  const check = verifyGitDiffScope(changedFiles, allowedSlug);
  if (!check.valid) {
    throw new Error(
      `GIT_SCOPE_ISOLATION_VIOLATION: Sub-agent modified protected paths outside allowed scope: ${check.violations.join(', ')}`
    );
  }
}

async function commitAndPushIfCi(commitMessage: string): Promise<void> {
  if (process.env.GITHUB_ACTIONS !== 'true') return;

  const statusOut = await execFileAsync('git', ['status', '--porcelain'], {
    cwd: REPO_ROOT,
  });
  if (!statusOut.stdout.trim()) return;

  await execFileAsync('git', ['config', 'user.name', 'project-gold-bot'], {
    cwd: REPO_ROOT,
  });
  await execFileAsync(
    'git',
    ['config', 'user.email', 'project-gold-bot@users.noreply.github.com'],
    { cwd: REPO_ROOT }
  );
  await execFileAsync('git', ['add', 'products', 'multi-tool-edge-gateway/src/generated-registry.ts', 'catalog'], {
    cwd: REPO_ROOT,
  });
  await execFileAsync('git', ['commit', '-m', commitMessage], { cwd: REPO_ROOT });
  await execFileAsync('git', ['push'], { cwd: REPO_ROOT });
}

function serializeQuotaUpdates(quotaState: QuotaStateMap): QuotaBucketUpdate[] {
  const todayUtc = currentUtcDayWindow();
  const validProviders = new Set([
    'gemini_free',
    'cerebras_free',
    'groq_free',
    'openrouter_free',
    'workers_ai',
  ]);
  const updates: QuotaBucketUpdate[] = [];
  for (const [providerId, st] of Object.entries(quotaState)) {
    if (!validProviders.has(providerId)) continue;
    updates.push({
      providerId: providerId as QuotaBucketUpdate['providerId'],
      rpdUsed: st.rpdUsed,
      dayWindow: st.dayWindow ?? todayUtc,
      cooldownUntil: st.cooldownUntil ?? null,
      consecutiveErrors: st.consecutiveErrors ?? 0,
    });
  }
  return updates;
}

async function postCiReport(payload: CiReportPayload): Promise<void> {
  const callbackUrl = process.env.ORCHESTRATOR_CALLBACK_URL;
  const hmacSecret = process.env.ORCHESTRATOR_HMAC_SECRET;
  if (!callbackUrl || !hmacSecret) {
    console.log('[run-cycle] Local mode (no ORCHESTRATOR_CALLBACK_URL):', JSON.stringify(payload, null, 2));
    return;
  }

  const rawBody = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signHmacSha256Hex(hmacSecret, ts, rawBody);

  const res = await fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gold-Timestamp': ts,
      'X-Gold-Signature': sig,
    },
    body: rawBody,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`CI_REPORT_CALLBACK_FAILED: HTTP ${res.status}`);
  }
}

function bumpPatchVersion(version: string): string {
  const parts = version.split('.').map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return '0.1.1';
  }
  return `${parts[0]}.${parts[1]}.${(parts[2] ?? 0) + 1}`;
}

export async function main(): Promise<void> {
  const jobType = JobTypeSchema.parse(process.env.JOB_TYPE ?? 'CANARY');
  const targetId = process.env.TARGET_ID?.trim() || undefined;

  const remoteCtx = await fetchJobContextFromOrchestrator(jobType, targetId);
  const phase: 1 | 2 = remoteCtx?.phase ?? 1;

  const quotaState: QuotaStateMap = {};
  for (const row of remoteCtx?.quotas ?? []) {
    quotaState[row.provider_id] = {
      rpdUsed: row.rpd_used,
      dayWindow: row.day_window,
      cooldownUntil: row.cooldown_until ?? undefined,
      consecutiveErrors: row.consecutive_errors,
    };
  }

  if (jobType === 'SCOUT') {
    const scout = await runScoutAgent(quotaState, {
      phase,
      existingSlugs: remoteCtx?.existingSlugs ?? [],
    });
    const scored = await runComplianceAndEVGate(scout.candidates, quotaState, {
      phase,
      enableOptionalLlmRubric: false,
    });

    await postCiReport({
      jobType: 'SCOUT',
      timestamp: new Date().toISOString(),
      quotaUpdates: serializeQuotaUpdates(quotaState),
      scoutResult: {
        candidates: scored.map((c) => ({
          id: c.id,
          slug: c.slug,
          title: c.title,
          archetype: c.archetype,
          sourceSignalJson: JSON.stringify({
            ...c.sourceSignal,
            description: c.description,
            suggestedApifyEventUsd: c.suggestedApifyEventUsd,
            suggestedX402PriceUsdc: c.suggestedX402PriceUsdc,
          }),
          targetOriginsJson: JSON.stringify(c.targetOrigins),
          demandScore: c.demandSignal,
          determinismScore: c.determinismScore,
          volatilityRisk: c.volatilityRisk,
          evScore: c.evScore,
          complianceStatus: c.complianceStatus,
          complianceReason: c.complianceReason,
          status: c.status,
        })),
      },
    });
    return;
  }

  if (jobType === 'BUILD') {
    const opp = remoteCtx?.targetOpportunity;
    if (!opp) {
      throw new Error(`BUILD_TARGET_NOT_FOUND: targetId=${targetId}`);
    }
    const signalMeta = JSON.parse(opp.source_signal || '{}') as {
      description?: string;
      suggestedApifyEventUsd?: number;
      suggestedX402PriceUsdc?: number;
    };
    const targetOrigins = JSON.parse(opp.target_origins || '[]') as string[];
    const productId = remoteCtx?.targetProduct?.id ?? ulid();
    const apifyPrice = signalMeta.suggestedApifyEventUsd ?? 0.004;
    const x402Price = signalMeta.suggestedX402PriceUsdc ?? 0.005;

    try {
      let lastVerificationLatency = 0;
      let accessRestricted = false;

      await runCoreBuilderAgent(
        REPO_ROOT,
        {
          opportunityId: opp.id,
          slug: opp.slug,
          title: opp.title,
          description: signalMeta.description ?? opp.title,
          archetype: opp.archetype,
          targetOrigins,
          apifyEventPriceUsd: apifyPrice,
          x402PriceUsdc: x402Price,
        },
        quotaState,
        {
          phase,
          verifierFeedbackCallback: async (productDir) => {
            const v = await runAdversarialVerifier(productDir, { targetOrigins });
            lastVerificationLatency = v.latencyMs;
            accessRestricted = Boolean(v.accessRestricted);
            return { passed: v.passed, errorSummary: v.errorSummary };
          },
        }
      );

      // Enforce git diff isolation BEFORE publishing or committing!
      await assertCleanGitScope(opp.slug);

      const liveMeta: RegistryProductMeta[] =
        remoteCtx?.liveProducts.map((p) => ({
          productId: p.id,
          slug: p.slug,
          title: p.title,
          description: p.title,
          priceUsdc: p.x402_call_price_usdc ?? 0.005,
        })) ?? (await discoverLocalLiveProducts());

      const published = await runPublisherAgent({
        repoRoot: REPO_ROOT,
        product: {
          productId,
          slug: opp.slug,
          title: opp.title,
          description: signalMeta.description ?? opp.title,
          priceUsdc: x402Price,
          apifyEventPriceUsd: apifyPrice,
        },
        allLiveProducts: liveMeta,
        apifyToken: process.env.APIFY_TOKEN,
        cloudflareApiToken: process.env.CLOUDFLARE_API_TOKEN,
        edgeGatewayBaseUrl: process.env.EDGE_GATEWAY_BASE_URL,
      });

      await assertCleanGitScope(opp.slug);
      await commitAndPushIfCi(`feat(product): ship ${opp.slug}`);

      await postCiReport({
        jobType: 'BUILD',
        targetId: opp.id,
        timestamp: new Date().toISOString(),
        quotaUpdates: serializeQuotaUpdates(quotaState),
        buildResult: {
          opportunityId: opp.id,
          productId,
          slug: opp.slug,
          succeeded: true,
          accessRestricted,
          version: '0.1.0',
          apifyActorId: published.apifyActorId,
          apifyPpeEventUsd: published.apifyPpeEventUsd,
          edgeWorkerUrl: published.edgeWorkerUrl,
          x402CallPriceUsdc: x402Price,
          githubDocsPath: published.catalogDocPath,
          latencyMs: lastVerificationLatency,
        },
      });
    } catch (err) {
      const msg = (err as Error).message;
      await postCiReport({
        jobType: 'BUILD',
        targetId: opp.id,
        timestamp: new Date().toISOString(),
        quotaUpdates: serializeQuotaUpdates(quotaState),
        buildResult: {
          opportunityId: opp.id,
          productId,
          slug: opp.slug,
          succeeded: false,
          accessRestricted: /401|403|CAPTCHA|ROBOTS/i.test(msg),
          version: '0.1.0',
          latencyMs: 0,
          failureReason: msg.slice(0, 500),
        },
      });
    }
    return;
  }

  if (jobType === 'REPAIR') {
    const prod = remoteCtx?.targetProduct;
    if (!prod) {
      throw new Error(`REPAIR_TARGET_NOT_FOUND: targetId=${targetId}`);
    }
    const targetOrigins = JSON.parse(prod.target_origins || '[]') as string[];

    const outcome = await runSreMaintainerAgent(
      {
        repoRoot: REPO_ROOT,
        slug: prod.slug,
        targetOrigins,
        failingErrorStack: 'Daily canary verification failed twice consecutively.',
      },
      quotaState,
      { phase }
    );

    let nextVersion = prod.version;
    if (outcome.action === 'REPAIRED') {
      await assertCleanGitScope(prod.slug);
      nextVersion = bumpPatchVersion(prod.version);
      const liveMeta = await discoverLocalLiveProducts();
      await runPublisherAgent({
        repoRoot: REPO_ROOT,
        product: {
          productId: prod.id,
          slug: prod.slug,
          title: prod.title ?? prod.slug,
          description: prod.title ?? prod.slug,
          priceUsdc: prod.x402_call_price_usdc ?? 0.005,
          apifyEventPriceUsd: prod.apify_ppe_event_usd ?? 0.004,
        },
        allLiveProducts: liveMeta,
        apifyToken: process.env.APIFY_TOKEN,
        cloudflareApiToken: process.env.CLOUDFLARE_API_TOKEN,
        edgeGatewayBaseUrl: process.env.EDGE_GATEWAY_BASE_URL,
      });
      await commitAndPushIfCi(`fix(${prod.slug}): autonomous SRE self-heal v${nextVersion}`);
    }

    await postCiReport({
      jobType: 'REPAIR',
      targetId: prod.id,
      timestamp: new Date().toISOString(),
      quotaUpdates: serializeQuotaUpdates(quotaState),
      repairResult: {
        productId: prod.id,
        slug: prod.slug,
        action: outcome.action,
        version: nextVersion,
        reason: outcome.reason,
        latencyMs: outcome.verification?.latencyMs ?? 0,
      },
    });
    return;
  }

  if (jobType === 'CANARY') {
    const productsToProbe =
      remoteCtx?.liveProducts.map((p) => ({
        productId: p.id,
        slug: p.slug,
        origins: JSON.parse(p.target_origins || '[]') as string[],
      })) ??
      (await discoverLocalLiveProducts()).map((p) => ({
        productId: p.productId,
        slug: p.slug,
        origins: [] as string[],
      }));

    const results: CanaryItemResult[] = [];
    for (const item of productsToProbe) {
      const productDir = path.join(REPO_ROOT, 'products', item.slug);
      const v = await runAdversarialVerifier(productDir, {
        targetOrigins: item.origins,
        runCliSubprocesses: false,
      });
      results.push({
        productId: item.productId,
        slug: item.slug,
        passed: v.passed,
        latencyMs: v.latencyMs,
        accessRestricted: Boolean(v.accessRestricted),
        errorReason: v.errorSummary,
      });
    }

    await postCiReport({
      jobType: 'CANARY',
      timestamp: new Date().toISOString(),
      quotaUpdates: [],
      canaryResult: { results },
    });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error('[run-cycle] Fatal error:', err);
    process.exit(1);
  });
}
