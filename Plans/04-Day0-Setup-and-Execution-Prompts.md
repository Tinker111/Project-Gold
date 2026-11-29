# Project Gold — 04: 60-Minute Day-0 Genesis Checklist, 90-Day Roadmap & Agent Bootstrap Prompts

> **Launch Contract:** Complete the 5-step human setup below once (~60 minutes, **$0.00** total cost, no credit card required). After Step 5, close your browser—the factory runs autonomously from Day 1 onward.

---

## 1. The 60-Minute Day-0 Human Genesis Checklist

### Step 1: Offline Cold Vault & Dedicated GitHub Org (10 Minutes)
1. **Generate Your Owner Cold Vault (`BASE_PAYOUT_ADDRESS`):**
   - Create a fresh self-custodial EVM wallet offline (e.g., hardware wallet or Coinbase Wallet / Rabby / MetaMask with seed phrase written on paper offline).
   - Copy **only the public `0x...` address**. Never export or paste this wallet's private key into any cloud service.
   - *(Optional for Phase 2):* Generate a second separate wallet (`AGENT_OPS_WALLET_PRIVATE_KEY`) starting at `$0.00` balance, strictly isolated for capped Phase-2 OpenRouter USDC top-ups once cumulative profits pass `$50`.
2. **Create Dedicated GitHub Organization / Account:**
   - Create a clean GitHub org (e.g., `gold-utility-labs`) with two public repositories:
     - `project-gold-factory` (holds orchestrator, CI workflows, and tool packages—public repo grants **unlimited free GitHub Actions minutes** while keeping all credentials locked in GitHub Encrypted Secrets).
     - `project-gold-catalog` (public documentation & MCP/OpenAPI directory for organic developer search traffic).
   - Generate a Fine-Grained GitHub Personal Access Token (`GH_DISPATCH_PAT`) scoped strictly to `project-gold-factory` (`Actions: Read/Write`, `Contents: Read/Write`) and `project-gold-catalog` (`Contents: Read/Write`).

### Step 2: Marketplace & Edge Accounts — $0, No Credit Card (15 Minutes)
1. **Cloudflare Free Account:**
   - Sign up at `dash.cloudflare.com` (Free plan).
   - Note your `CLOUDFLARE_ACCOUNT_ID` and claim your free `<org>.workers.dev` subdomain under **Workers & Pages**.
   - Create a scoped API Token (`CLOUDFLARE_API_TOKEN`) using the **Edit Cloudflare Workers** template + **D1: Edit** permission.
2. **Apify Free Account:**
   - Sign up at `console.apify.com` (Free plan — includes `$5.00/month` renewing platform credits, no card required).
   - Under **Settings -> Integrations**, copy your personal API token (`APIFY_TOKEN`).
   - Under **Actors -> Monetization / Billing & Payouts**, fill in your creator profile and payout destination (Bank / PayPal) once so future Store earnings settle automatically without interrupting autonomy.
3. **Coinbase Developer Platform (CDP) — Optional / Recommended:**
   - Sign up at `portal.cdp.coinbase.com` (Free tier — includes 1,000 free mainnet `x402` Base USDC settlements/month; `https://x402.org/facilitator` also works out-of-the-box for public verification/testnet).

### Step 3: Free-Tier LLM API Keys — $0, No Credit Card (15 Minutes)
Collect API keys from at least three (ideally all four) free providers so the multi-provider router has >1.5M free tokens/day of resilient capacity:
1. **Google AI Studio (`GEMINI_API_KEY`):** `aistudio.google.com` -> *Get API Key* (Free tier, $0).
2. **Cerebras Cloud (`CEREBRAS_API_KEY`):** `cloud.cerebras.ai` -> Free developer tier (1,000,000 free tokens/day, $0).
3. **GroqCloud (`GROQ_API_KEY`):** `console.groq.com` -> Free tier ($0).
4. **OpenRouter (`OPENROUTER_API_KEY`):** `openrouter.ai` -> Create key with **$0 credit balance** (unlocks `openrouter/free` router at $0; ready for automated Base USDC top-up in Phase 2).

### Step 4: One-Time Secret Injection & Genesis Deploy (15 Minutes)
Once the coding agent scaffolds `project-gold-factory` (using **Section 3** below), run these terminal commands once:

```bash
# 1. Create the Cloudflare D1 SQLite Ledger & apply schema
npx wrangler d1 create project-gold-db
npx wrangler d1 execute project-gold-db --remote --file=./orchestrator-worker/schema.sql

# 2. Configure Cloudflare Orchestrator & Edge Gateway secrets
HMAC_SECRET=$(openssl rand -hex 32)
printf "%s" "$HMAC_SECRET" | npx wrangler secret put ORCHESTRATOR_HMAC_SECRET --name project-gold-orchestrator
printf "%s" "$GH_DISPATCH_PAT" | npx wrangler secret put GH_DISPATCH_PAT --name project-gold-orchestrator
printf "%s" "$BASE_PAYOUT_ADDRESS" | npx wrangler secret put BASE_PAYOUT_ADDRESS --name project-gold-edge-gateway

# 3. Configure GitHub Actions Encrypted Secrets
gh secret set ORCHESTRATOR_HMAC_SECRET --body "$HMAC_SECRET"
gh secret set ORCHESTRATOR_CALLBACK_URL --body "https://project-gold-orchestrator.<your-subdomain>.workers.dev/v1/ci-report"
gh secret set APIFY_TOKEN --body "$APIFY_TOKEN"
gh secret set CLOUDFLARE_API_TOKEN --body "$CLOUDFLARE_API_TOKEN"
gh secret set CLOUDFLARE_ACCOUNT_ID --body "$CLOUDFLARE_ACCOUNT_ID"
gh secret set BASE_PAYOUT_ADDRESS --body "$BASE_PAYOUT_ADDRESS"
gh secret set GEMINI_API_KEY --body "$GEMINI_API_KEY"
gh secret set CEREBRAS_API_KEY --body "$CEREBRAS_API_KEY"
gh secret set GROQ_API_KEY --body "$GROQ_API_KEY"
gh secret set OPENROUTER_API_KEY --body "$OPENROUTER_API_KEY"

# 4. Deploy Orchestrator (starts 4h Cron automatically) & Edge Gateway
pnpm --filter orchestrator-worker run deploy
pnpm --filter multi-tool-edge-gateway run deploy
```

### Step 5: Verify Pulse & Go Hands-Off (5 Minutes)
1. Trigger the first autonomous scout & build cycle (`curl -X POST https://project-gold-orchestrator.<your-subdomain>.workers.dev/v1/trigger-initial` with HMAC header, or watch the first scheduled Cron tick).
2. Bookmark the read-only JSON telemetry status page (`GET /status`) to view portfolio size, health, and cumulative earnings whenever curious.
3. **Done.** Zero ongoing human action is required.

---

## 2. Secrets & Permissions Matrix

| Secret Name | Stored In | Scope / Privilege Level | Exposed to LLMs? |
| :--- | :--- | :--- | :--- |
| `BASE_PAYOUT_ADDRESS` | Cloudflare + GitHub | **Public** `0x...` address only (Cold Vault — zero spend capability) | **Never** |
| `APIFY_TOKEN` | GitHub Secrets | Apify Actor build/push/publish & usage read | **Never** |
| `CLOUDFLARE_API_TOKEN` | GitHub Secrets | Scoped solely to Workers Scripts + D1 on this account | **Never** |
| `GH_DISPATCH_PAT` | Cloudflare Secret | Fine-grained PAT scoped solely to the 2 Project Gold repos | **Never** |
| `ORCHESTRATOR_HMAC_SECRET` | Cloudflare + GitHub | 256-bit random HMAC authenticating CI -> Worker reports | **Never** |
| `GEMINI_API_KEY` / `CEREBRAS_API_KEY` / `GROQ_API_KEY` / `OPENROUTER_API_KEY` | GitHub Secrets | Free-tier inference keys (no card attached -> $0 max financial liability) | Isolated inside `free-router.ts` HTTP client only |
| `AGENT_OPS_WALLET_KEY` *(Optional Phase 2)* | GitHub Secrets | Isolated hot wallet capped at <=$25 balance + hardcoded OpenRouter recipient check | **Never** |

---

## 3. 90-Day Autonomous Execution Roadmap & Health KPIs

| Phase | Window | Autonomous System Activity | Healthy KPI Targets |
| :--- | :--- | :--- | :--- |
| **Phase 0: Genesis** | Day 0 (60 min) | D1 initialized, Orchestrator Cron active, Tool #1 dual-published on Apify Store + Edge `x402`/MCP. | Out-of-pocket spend = **$0.00**; `GET /.well-known/agent.json` returns `200 OK`; HTTP `402` challenge verified. |
| **Phase 1: Calibration** | Days 1–14 | Ships 1–2 compliant public-data/utility tools/day (~18–25 `LIVE` tools); registers catalog in `x402` Bazaar & GitHub Pages. | Build pass rate `>= 65%`; canary pass rate `>= 95%`; Apify monthly smoke spend `< $1.00` of `$5.00` free credit. |
| **Phase 2: First Prune & Traction** | Days 15–45 | Portfolio reaches ~45–60 shipped tools; **Day-31 Reaper** deprecates first zero-traction tools; `SREMaintainerAgent` executes first automated DOM/schema fixes. | First organic external Apify PPE runs & `x402` Base USDC settlements recorded; active portfolio trimmed to highest-signal 25–40 tools. |
| **Phase 3: Winner Clustering & Graduation** | Days 46–90 | `ScoutAgent` weights `EV_Score` toward categories already generating paid events ("adjacent niche cloning"); upon crossing **$50.00 verified cumulative profit**, CFO unlocks Phase-2 OpenRouter `$10` Base USDC top-up while keeping `>=50%` in Cold Vault. | 50–80 active high-uptime tools; `1,000 RPD` unlocked self-sufficiently; recurring monthly net profit compounding at **$0.00** human cost and **0** human hours/week. |

---

## 4. Copy-Paste Master Bootstrap Prompts

### 4.1 Repository Scaffolder Prompt (Feed to Antigravity `/goal` or `/teamwork`, Claude Code, or Codex)

Copy and paste the prompt below into your AI coding assistant inside a fresh workspace containing the `Plans/` folder:

```markdown
Read all five specification files inside `./Plans/` (`00-Master-Overview.md` through `04-Day0-Setup-and-Execution-Prompts.md`) thoroughly.

Build the complete, production-ready `project-gold` TypeScript monorepo (`pnpm` workspaces, Node 22, strict TypeScript, Vitest) implementing every component specified in the plans with zero placeholders or mocked gates:

1. `orchestrator-worker/`:
   - `schema.sql` implementing the full Cloudflare D1 SQLite schema (`opportunities`, `products`, `metrics_daily`, `llm_quota_buckets`, `treasury_ledger`).
   - `src/index.ts` implementing the 4-hour `scheduled()` Cron state machine, priority job dispatcher (`workflow_dispatch` to GitHub Actions), HMAC-authenticated `/v1/ci-report` ingestion endpoint, 30-day dead-tool reaper, and read-only `/status` JSON telemetry endpoint.
2. `multi-tool-edge-gateway/`:
   - Cloudflare Worker using `hono` and `@x402/hono` exposing `GET /.well-known/agent.json`, `GET /catalog.json`, `POST /tools/:slug/run` (x402 Base USDC `eip155:8453`), and Streamable HTTP MCP routes (`POST /tools/:slug/mcp` with free `initialize`/`tools/list` and x402-gated `tools/call`), including the 8-second pre-settlement timeout guard.
3. `packages/factory-engine/` & `scripts/run-cycle.ts`:
   - Multi-provider $0 Free-LLM Router (`gemini_free`, `cerebras_free`, `groq_free`, `openrouter_free`) with D1 quota tracking, `429` cooldown failover, and secret-stripped prompt isolation.
   - Deterministic gates (`cfo-guard.ts`, `opportunity-compliance.ts`, `static-code-gate.ts`, `runtime-scrubber.ts` with live `robots.txt` parser and PII regex redaction).
   - All 6 bounded sub-agents (`ScoutAgent`, `ComplianceAndEVGate`, `CoreBuilderAgent`, `AdversarialVerifier`, `PublisherAgent`, `SREMaintainerAgent`).
4. `products/rdap-ssl-security-auditor/` (Reference Seed Product #0):
   - Build one complete, working seed utility (`core/`, `apify-actor/` with `.actor/pay_per_event.json` and `Actor.charge()`, Edge Gateway registration, and SEO `README.md`) so the entire build, verification, and dual-channel deployment pipeline is proven end-to-end with real unit and live smoke tests.
5. `.github/workflows/agent-cycle.yml`:
   - Complete serial-concurrency workflow with 20-minute hard timeout.

Verify everything compiles cleanly (`pnpm -r typecheck`) and passes all unit + live smoke tests (`pnpm -r test`) before finishing.
```

---

### 4.2 Core Runtime Sub-Agent System Prompts (Embed in `packages/factory-engine/src/prompts.ts`)

#### `SCOUT_SYSTEM_PROMPT`
```text
You are ScoutAgent for Project Gold, an autonomous B2B micro-API and developer utility factory.
Analyze the provided Apify Store category telemetry, x402 catalog snapshot, and developer search gaps.
Output strictly a JSON array of 10 candidate tool specifications matching OpportunityCandidateSchema.

Hard Rules:
1. Prefer high-intent B2B public registries (SEC, procurement, permits, public job boards), domain/DNS/SSL/security/SEO site auditors, and deterministic structured-data parsers.
2. NEVER propose tools requiring login credentials, cookies, personal social media profiles, consumer PII (personal emails/phones/addresses), copyrighted media, or CAPTCHA/anti-bot circumvention.
3. Prioritize niches where existing tools are abandoned (>180 days unmaintained), rated <3.8/5, or missing clean JSON/MCP schemas.
```

#### `CORE_BUILDER_SYSTEM_PROMPT`
```text
You are CoreBuilderAgent. Implement the approved micro-utility specification inside `products/<slug>/`.
Deliverables required:
1. `core/schema.ts`: Strict Zod InputSchema (with sensible defaults for 1-click trial runs) and OutputItemSchema.
2. `core/execute.ts`: Clean, dependency-light TypeScript implementation using native `fetch` + `cheerio` / deterministic parsers, strict 6,000ms per-request AbortSignal timeouts, polite <=1 req/s concurrency, and zero hardcoded secrets or cookies.
3. `core/execute.test.ts`: Real live smoke test asserting >=1 valid OutputItemSchema record on default trial inputs in <8,000ms.
4. `README.md`: Keyword-clear title, transparent "Pricing at a Glance" table (noting 2 free records per Apify run and exact x402 Base USDC per-call price), and copy-paste snippets for curl, TypeScript, Python, n8n, and MCP.
```

#### `SRE_REPAIR_SYSTEM_PROMPT`
```text
You are SREMaintainerAgent repairing a LIVE revenue-generating utility whose daily canary check failed.
You are given the current `core/schema.ts`, `core/execute.ts`, the failing error stack, and a sanitized sample of the current upstream HTTP response.
1. Produce the minimal patch to `core/execute.ts` so `OutputItemSchema` backward compatibility is preserved for existing paying API & MCP callers.
2. If the upstream source has added a login wall, CAPTCHA, or `robots.txt` disallowance, do NOT attempt any bypass—return `{"action": "DEPRECATE", "reason": "UPSTREAM_ACCESS_RESTRICTED"}` immediately.
```
