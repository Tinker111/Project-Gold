# Project Gold — 01: Serverless Control Plane, Sub-Agent State Machine & Free-LLM Router

> **Architectural Mandate:** Run unattended for months at **$0.00** without infinite retry spirals, state corruption, or quota exhaustion by separating a **deterministic serverless state machine** from **disposable execution sandboxes**.

---

## 1. Core Architectural Principles

1. **Deterministic Orchestrator Over Free-Running Loops:** Unconstrained `while True` LLM agents drift, hallucinate state, and burn rate limits retrying doomed ideas. In Project Gold, a deterministic TypeScript state machine decides *what* job runs next, *how many* tokens/retries it may consume, and *whether* verification passed. LLMs are invoked strictly as bounded functions inside specific pipeline stages.
2. **Control Plane vs. Execution Plane Isolation:**
   - **Control Plane (Cloudflare Workers Cron + D1 SQLite):** Always-on, zero-maintenance, holds the canonical portfolio database, enforces CFO/quota budgets, and dispatches jobs. Never runs untrusted generated scraper code.
   - **Execution Plane (GitHub Actions Ephemeral Containers):** Every build, live smoke test, deployment, and self-healing repair executes inside a fresh Ubuntu runner that is destroyed when the job finishes—making persistent OS corruption impossible.
3. **Zero-Mock Final Verification:** Unit tests can pass while real-world endpoints fail. No tool transitions to `LIVE` unless it executes a real network smoke test inside the sandbox, validates against a strict `Zod` output schema, finishes under 8 seconds, and passes Apify cloud execution under a `$0.03` hard charge cap.

---

## 2. System Topology & Orchestration Flow

```mermaid
flowchart LR
    subgraph Control["Control Plane (Cloudflare Free Tier)"]
        Cron["Cron Trigger (0 */4 * * *)"] --> Orch["Orchestrator Worker"]
        Orch <--> D1[("Cloudflare D1 SQLite")]
        Webhook["Callback Endpoint (/v1/ci-report)"] --> Orch
    end

    subgraph Exec["Execution Plane (GitHub Actions Free Tier)"]
        Dispatch["workflow_dispatch (agent-cycle.yml)"] --> JobRouter["Job Dispatcher CLI"]
        JobRouter --> Scout["Scout & EV Scorer"]
        JobRouter --> Builder["Core Builder + Verifier"]
        JobRouter --> Publisher["Apify + Worker + Docs Publisher"]
        JobRouter --> SRE["Canary & Self-Healer"]
    end

    subgraph LLMPool["Multi-Provider $0 LLM Router"]
        Gemini["Gemini API Free"]
        Cerebras["Cerebras Free (1M tok/d)"]
        Groq["Groq Free"]
        OR["OpenRouter (:free)"]
        WAI["Cloudflare Workers AI"]
    end

    Orch -->|"HTTPS POST (Signed Dispatch)"| Dispatch
    Exec -->|"Signed JSON Telemetry"| Webhook
    Builder <--> LLMPool
    Scout <--> LLMPool
    SRE <--> LLMPool
```

### Why Public Template Repo + Encrypted Secrets Gives Infinite $0 Compute
GitHub Actions provides **2,000 free minutes/month** on private repositories and **unlimited free minutes** on public standard Linux runners. Because Project Gold's products are public developer utilities with open documentation (and **all tokens/keys stay strictly inside GitHub Encrypted Secrets**, which are never exposed to forks or logs), hosting the `project-gold-factory` repository publicly eliminates CI minute caps completely while preserving secret security. *(If you prefer a private control repo, 6 daily cycles x ~6 minutes = ~1,080 minutes/month, which still fits comfortably inside the 2,000 free private minutes.)*

---

## 3. Cloudflare D1 SQLite Schema (`schema.sql`)

```sql
-- 1. Discovered Market Opportunities
CREATE TABLE IF NOT EXISTS opportunities (
    id TEXT PRIMARY KEY,                      -- ULID
    slug TEXT NOT NULL UNIQUE,                -- e.g. "sec-edgar-8k-item-extractor"
    title TEXT NOT NULL,
    archetype TEXT NOT NULL,                  -- 'public_registry' | 'b2b_catalog' | 'deterministic_utility' | 'site_auditor'
    source_signal TEXT NOT NULL,              -- JSON: Apify store gap stats, GitHub issue URLs, MCP catalog gap
    target_origins TEXT NOT NULL,             -- JSON array of base domains accessed (empty for pure compute utilities)
    demand_score REAL NOT NULL DEFAULT 0,     -- 0.0 to 10.0
    determinism_score REAL NOT NULL DEFAULT 0,-- 0.0 to 10.0
    volatility_risk REAL NOT NULL DEFAULT 5,  -- 1.0 (low risk) to 10.0 (high DOM churn)
    ev_score REAL NOT NULL DEFAULT 0,         -- Computed composite priority score
    compliance_status TEXT NOT NULL,          -- 'PENDING' | 'PASSED' | 'BLOCKED'
    compliance_reason TEXT,
    status TEXT NOT NULL DEFAULT 'SCOUTED',   -- 'SCOUTED' | 'APPROVED' | 'REJECTED' | 'CONVERTED'
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_opp_queue ON opportunities(status, compliance_status, ev_score DESC);

-- 2. Portfolio Products & Lifecycle State
CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    slug TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,                      -- 'BUILDING' | 'VERIFYING' | 'LIVE' | 'REPAIRING' | 'DEPRECATED'
    version TEXT NOT NULL DEFAULT '0.1.0',
    apify_actor_id TEXT,                      -- e.g. "gold_agent~sec-edgar-8k-item-extractor"
    apify_ppe_event_usd REAL,                 -- e.g. 0.004
    edge_worker_url TEXT,                     -- e.g. "https://gold-tools.<subdomain>.workers.dev/tools/<slug>"
    x402_call_price_usdc REAL,                -- e.g. 0.005
    github_docs_path TEXT,
    build_attempts INTEGER NOT NULL DEFAULT 0,
    repair_attempts INTEGER NOT NULL DEFAULT 0,
    consecutive_canary_failures INTEGER NOT NULL DEFAULT 0,
    published_at TEXT,
    deprecated_at TEXT,
    deprecation_reason TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_products_state ON products(state);

-- 3. Daily Product Telemetry & Unit Economics
CREATE TABLE IF NOT EXISTS metrics_daily (
    product_id TEXT NOT NULL REFERENCES products(id),
    metric_date TEXT NOT NULL,                -- YYYY-MM-DD
    apify_external_runs INTEGER NOT NULL DEFAULT 0,
    apify_paid_events INTEGER NOT NULL DEFAULT 0,
    apify_gross_usd REAL NOT NULL DEFAULT 0,
    apify_platform_cost_usd REAL NOT NULL DEFAULT 0,
    apify_net_usd REAL NOT NULL DEFAULT 0,
    x402_challenges_402 INTEGER NOT NULL DEFAULT 0,
    x402_settled_calls INTEGER NOT NULL DEFAULT 0,
    x402_settled_usdc REAL NOT NULL DEFAULT 0,
    canary_passed INTEGER NOT NULL DEFAULT 1, -- 1 = healthy, 0 = failed
    avg_latency_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (product_id, metric_date)
);

-- 4. Multi-Provider Free LLM Quota State
CREATE TABLE IF NOT EXISTS llm_quota_buckets (
    provider_id TEXT PRIMARY KEY,             -- 'gemini_free' | 'cerebras_free' | 'groq_free' | 'openrouter_free' | 'workers_ai'
    model_primary TEXT NOT NULL,
    model_fallback TEXT NOT NULL,
    rpd_limit INTEGER NOT NULL,
    rpd_used INTEGER NOT NULL DEFAULT 0,
    tpm_limit INTEGER NOT NULL,
    day_window TEXT NOT NULL,                 -- YYYY-MM-DD UTC reset tracker
    cooldown_until TEXT,                      -- ISO timestamp if 429 received
    consecutive_errors INTEGER NOT NULL DEFAULT 0
);

-- 5. Deterministic CFO & Treasury Ledger
CREATE TABLE IF NOT EXISTS treasury_ledger (
    id TEXT PRIMARY KEY,
    recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
    phase INTEGER NOT NULL DEFAULT 1,         -- 1 = Strict $0 Free Tier, 2 = Self-Funded Graduation
    cumulative_apify_net_usd REAL NOT NULL DEFAULT 0,
    cumulative_x402_cold_usdc REAL NOT NULL DEFAULT 0,
    cumulative_x402_ops_usdc REAL NOT NULL DEFAULT 0,
    cumulative_reinvested_usdc REAL NOT NULL DEFAULT 0,
    apify_free_credit_remaining_usd REAL NOT NULL DEFAULT 5.0
);
```

---

## 4. Product Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> SCOUTED
    SCOUTED --> APPROVED: Compliance == PASSED and EV_Score >= 7.0
    SCOUTED --> REJECTED: Compliance == BLOCKED or EV_Score < 7.0

    APPROVED --> BUILDING: Orchestrator Dispatches Build Slot
    BUILDING --> VERIFYING: TypeScript Compiles + Unit Fixtures Pass
    BUILDING --> DEPRECATED: Build Attempts > 3

    VERIFYING --> LIVE: Live Smoke + Apify Cloud Call (<$0.03) + Worker Deploy Pass
    VERIFYING --> BUILDING: Smoke Fails and Build Attempts <= 3

    LIVE --> LIVE: Daily Canary OK and Margin >= 35%
    LIVE --> REPAIRING: 2 Consecutive Canary Failures (Selector/Schema Drift)
    REPAIRING --> VERIFYING: Patch Generated (Repair Attempts <= 2)
    REPAIRING --> DEPRECATED: Repair Attempts > 2

    LIVE --> DEPRECATED: Age >= 30d with 0 Paid Events OR Unfixable Negative Margin
    REJECTED --> [*]
    DEPRECATED --> [*]
```

### Orchestrator Scheduling Priority (Every 4-Hour Tick)
On each cron tick (`0 */4 * * *`), the Cloudflare Orchestrator Worker queries D1 and dispatches **at most one bounded workflow batch** per tick in strict priority order:
1. **Priority 0 — Treasury & Quota Sync:** Sync Apify account usage (`GET /v2/users/me/limits`), Apify Actor run revenues, and Base mainnet USDC balances (`eth_call` `balanceOf` on `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`). Run the 30-day dead-tool reaper if UTC hour == `00`.
2. **Priority 1 — Revenue Defense (`REPAIRING`):** If an already-earning `LIVE` product failed two canary checks, dispatch `SREMaintainerAgent` immediately before building new tools.
3. **Priority 2 — Daily Canary Sweep:** Once per 24h, run lightweight live health probes across active `LIVE` tools (zero LLM tokens used unless a probe fails).
4. **Priority 3 — New Product Build (`APPROVED -> LIVE`):** If `APPROVED` queue has >= 3 candidates and daily free LLM coding quota >= 30% remaining, dispatch `CoreBuilderAgent -> AdversarialVerifier -> PublisherAgent` to ship **1 new dual-channel product**.
5. **Priority 4 — Opportunity Refill (`SCOUTED`):** If `APPROVED` queue drops below 5 candidates, dispatch `ScoutAgent` to discover and score 10 new niche candidates.

---

## 5. Specialized Sub-Agent Contracts

| Sub-Agent | Trigger | Allowed Tools | LLM Tier | Hard Cap / Determinism Rule |
| :--- | :--- | :--- | :--- | :--- |
| **1. `ScoutAgent`** | `APPROVED` queue < 5 | Read-only HTTP (`api.apify.com/v2/store`, GitHub Search API, `x402` Bazaar catalog) | Fast / High-TPM (`cerebras_free`, `groq_free`) | Max 4 LLM calls/run; outputs typed JSON array of 10 candidate specs. |
| **2. `ComplianceAndEVGate`** | Immediately after Scout | `robots.txt` fetcher, domain header probe, deterministic blocklist | Zero-LLM Layer 1 + 1 Flash rubric call | Hard TypeScript filter overrides LLM; blocks login walls, cookies, PII, CAPTCHAs. |
| **3. `CoreBuilderAgent`** | `APPROVED` item popped | File write strictly inside `products/<slug>/`, `tsc`, `vitest` | Coding Tier (`gemini_free` Pro/Flash, `openrouter_free` coder, `cerebras_free`) | Max 6 LLM turns; must produce `core/`, `apify-actor/`, `edge-worker/`, `README.md`. |
| **4. `AdversarialVerifier`** | Build artifacts ready | `vitest`, live `node` execution, AST static scanner | **Zero LLM** (Pure deterministic code) | Rejects mocked fetch, empty arrays, latency > 8s, PII regex hits, or missing Zod validation. |
| **5. `PublisherAgent`** | Local verifier passes | `apify-cli`, Apify REST API, `wrangler`, `gh` CLI | 1 Flash call (SEO polish if needed) | Enforces `maxTotalChargeUsd: 0.03` on cloud test; sets PPE pricing >= `4x` measured CU cost. |
| **6. `SREMaintainerAgent`** | `LIVE` canary fails 2x | Live HTML/JSON diff fetcher, file edit in `products/<slug>/core/` | Coding Tier | Max 2 repair cycles per incident; re-runs full `AdversarialVerifier` before redeploying. |

---

## 6. Multi-Provider $0.00 Free-LLM Quota Router

Free LLM endpoints are generous in aggregate (~1.5M–3M tokens/day across providers) but brittle individually due to per-minute bursts (`429`) and promotional model-ID rotations. The orchestrator solves this with an OpenAI-SDK-compatible fallback router backed by D1 state:

```typescript
// src/llm/free-router.ts
export interface ProviderConfig {
  id: 'gemini_free' | 'cerebras_free' | 'groq_free' | 'openrouter_free' | 'workers_ai';
  baseUrl: string;
  apiKeyEnv: string;
  tier: 'coding' | 'fast';
  models: string[]; // Ordered preference list in case a promotional model ID rotates
  rpdSafeCap: number;
}

export const FREE_LLM_POOL: ProviderConfig[] = [
  {
    id: 'gemini_free',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GEMINI_API_KEY',
    tier: 'coding',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    rpdSafeCap: 40, // Conservative daily buffer inside free tier
  },
  {
    id: 'cerebras_free',
    baseUrl: 'https://api.cerebras.ai/v1',
    apiKeyEnv: 'CEREBRAS_API_KEY',
    tier: 'coding',
    models: ['qwen-3-coder', 'llama-3.3-70b'],
    rpdSafeCap: 250, // Backed by 1M free tokens/day tier
  },
  {
    id: 'groq_free',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    tier: 'fast',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    rpdSafeCap: 300,
  },
  {
    id: 'openrouter_free',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    tier: 'coding',
    models: ['openrouter/free'], // Auto-routes to highest-capability active :free model
    rpdSafeCap: 45, // 50 RPD on $0 tier; jumps to 1,000 RPD in Phase 2 after $10 USDC top-up
  },
];

export async function callBoundedLLM(
  taskTier: 'coding' | 'fast',
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  quotaState: Record<string, { rpdUsed: number; cooldownUntil?: string }>
): Promise<{ content: string; providerUsed: string; modelUsed: string }> {
  const nowIso = new Date().toISOString();
  const candidates = FREE_LLM_POOL.filter((p) => {
    const state = quotaState[p.id] ?? { rpdUsed: 0 };
    const tierOk = taskTier === 'fast' ? true : p.tier === 'coding';
    const underCap = state.rpdUsed < p.rpdSafeCap;
    const notCooling = !state.cooldownUntil || state.cooldownUntil < nowIso;
    return tierOk && underCap && notCooling && Boolean(process.env[p.apiKeyEnv]);
  });

  if (candidates.length === 0) {
    throw new Error('ALL_FREE_LLM_QUOTAS_RESTING: Deferring job cleanly to next 4h cron tick.');
  }

  for (const provider of candidates) {
    for (const model of provider.models) {
      const res = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env[provider.apiKeyEnv]}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, messages, temperature: 0.1, max_tokens: 8192 }),
      });

      if (res.status === 429) {
        // Mark 30-minute cooldown on this provider and immediately fall over to next provider
        quotaState[provider.id] = {
          rpdUsed: (quotaState[provider.id]?.rpdUsed ?? 0) + 1,
          cooldownUntil: new Date(Date.now() + 30 * 60_000).toISOString(),
        };
        break;
      }

      if (res.status === 404 || res.status === 400) {
        // Model ID deprecated or rotated; try fallback model within same provider
        continue;
      }

      if (res.ok) {
        const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
        quotaState[provider.id] = { rpdUsed: (quotaState[provider.id]?.rpdUsed ?? 0) + 1 };
        return {
          content: data.choices[0].message.content,
          providerUsed: provider.id,
          modelUsed: model,
        };
      }
    }
  }

  throw new Error('LLM_POOL_EXHAUSTED_THIS_TICK');
}
```

> **Prompt Privacy Security Rule:** Because free-tier LLM providers may log prompts for model training, `callBoundedLLM` runs inside an isolated module that **never** receives `process.env` secrets, API tokens, or wallet addresses—only public URLs, public HTML/JSON snippets, and open-source TypeScript tool code.

---

## 7. Ephemeral GitHub Actions Runner Spec (`.github/workflows/agent-cycle.yml`)

```yaml
name: Project Gold Autonomous Cycle

on:
  workflow_dispatch:
    inputs:
      job_type:
        description: "SCOUT | BUILD | REPAIR | CANARY"
        required: true
      target_id:
        description: "Opportunity ID or Product ID from D1"
        required: false

concurrency:
  group: project-gold-serial-executor
  cancel-in-progress: false

jobs:
  execute-autonomous-step:
    runs-on: ubuntu-latest
    timeout-minutes: 20 # Hard ceiling preventing runaway jobs
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
          cache: "pnpm"
      - uses: pnpm/action-setup@v4
        with:
          version: 9
      - name: Install dependencies & CLIs
        run: pnpm install --frozen-lockfile
      - name: Run bounded autonomous job
        env:
          JOB_TYPE: ${{ inputs.job_type }}
          TARGET_ID: ${{ inputs.target_id }}
          ORCHESTRATOR_CALLBACK_URL: ${{ secrets.ORCHESTRATOR_CALLBACK_URL }}
          ORCHESTRATOR_HMAC_SECRET: ${{ secrets.ORCHESTRATOR_HMAC_SECRET }}
          APIFY_TOKEN: ${{ secrets.APIFY_TOKEN }}
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          BASE_PAYOUT_ADDRESS: ${{ secrets.BASE_PAYOUT_ADDRESS }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          CEREBRAS_API_KEY: ${{ secrets.CEREBRAS_API_KEY }}
          GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
        run: pnpm tsx scripts/run-cycle.ts
```
