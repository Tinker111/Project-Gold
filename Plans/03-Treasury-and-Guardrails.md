# Project Gold — 03: Deterministic CFO Engine, Dual-Wallet Treasury & Compliance Guardrails

> **Safety Invariant:** Prompts cannot guarantee financial or legal safety. Every budget ceiling, wallet routing rule, margin shield, and anti-ban compliance filter is enforced in **immutable TypeScript gatekeepers** outside the LLM's write scope.

---

## 1. Architectural Separation of Powers

To prevent prompt injection (from scraped third-party web pages) or coding hallucinations from ever draining funds or violating platform Terms of Service, Project Gold enforces strict filesystem and secret isolation:

1. **Read-Only Orchestrator & Guardrails (`orchestrator-worker/`, `scripts/gates/`):**
   - Sub-agents (`ScoutAgent`, `CoreBuilderAgent`, `SREMaintainerAgent`) can **only** create or modify files inside `products/<slug>/`.
   - Any CI run that modifies files outside `products/<slug>/` and `multi-tool-edge-gateway/src/generated-registry.ts` is aborted before deployment by `git diff --name-only` inspection.
2. **Secret Isolation:**
   - LLM API calls execute in a stripped subprocess environment containing only the LLM provider's own key. `APIFY_TOKEN`, `CLOUDFLARE_API_TOKEN`, and wallet configs are never passed into LLM context or tool-calling sandboxes.

---

## 2. Cryptographic Dual-Wallet Treasury Architecture

```mermaid
flowchart LR
    subgraph Inflows["Autonomous Revenue Streams"]
        ApifyRev["Apify Store PPE Net Revenue (USD)"]
        X402Rev["Cloudflare Edge x402 Payments (USDC on Base)"]
    end

    ApifyRev -->|"Monthly Auto-Payout"| OwnerBank["Owner Bank / PayPal Vault (100% Untouched)"]

    X402Rev --> Router{"Phase & Cap Check (Deterministic CFO)"}
    Router -->|"Phase 1 ($0-$50 Total Profit) OR Ops Wallet >= $25"| ColdVault["Owner Offline Cold Vault (Public 0x Only - Zero Cloud Key)"]
    Router -->|"Phase 2 (>$50 Profit) AND Monthly Reinvest < $25 (50% Alternating Split)"| OpsWallet["Agent Operational Hot Wallet (Max $25 Cap)"]

    OpsWallet -->|"Hardcoded Contract Allowlist Only"| OpenRouter["OpenRouter On-Chain USDC Credit Top-Up ($10 Chunks)"]
```

### 2.1 Vault A: Owner Offline Cold Vault (`BASE_PAYOUT_ADDRESS`)
- **Zero Private Key Exposure:** Generated offline on Day 0 by the human owner (e.g., Ledger, Trezor, Coinbase Wallet, or offline seed). Only the **public Base `0x...` address** is placed in Cloudflare Worker environment variables.
- **Zero Gas Needed to Receive:** Under `x402` EIP-3009 (`transferWithAuthorization`), Coinbase's CDP Facilitator broadcasts settlement transactions and pays Base L2 gas. Your Cold Vault starts with `$0.00 ETH` and `$0.00 USDC` and cleanly accumulates USDC with zero maintenance.
- **Guaranteed Profit Floor:** Receives **100%** of `x402` revenue during Phase 1, and **at least 50%** (plus all overflow above `$25/month`) during Phase 2—while **100%** of Apify Store payouts land directly in your linked bank/PayPal account.

### 2.2 Vault B: Phase-2 Capped Operational Hot Wallet (`AGENT_OPS_WALLET`)
- **Purpose:** Enables 100% zero-human-touch capacity scaling once the portfolio proves real market traction—specifically buying `$10` Base USDC top-ups on OpenRouter (which immediately upgrades OpenRouter's `:free` endpoint limit from `50 req/day` to `1,000 req/day` plus provides paid fallback tokens for complex repairs).
- **Activation Gate:** Remains dormant (`0%` routing) until `cumulative_apify_net_usd + cumulative_x402_cold_usdc >= $50.00` verified via API and Base RPC `balanceOf`.
- **Hard Ceiling (`$25.00` Max Exposure):**
  - Even in Phase 2, the Edge Gateway alternates `payTo` on at most 50% of calls *only* while `opsWalletBalanceUsdc < 15.00` and `monthlyReinvestedUsdc < 25.00`.
  - The signing script (`scripts/cfo-topup.ts`) validates a hardcoded destination check before signing any transfer—refusing to sign for any recipient address not matching the verified OpenRouter Base USDC deposit contract/flow or exceeding `$10.00` in a single transaction.

---

## 3. Deterministic CFO Circuit Breakers (`src/gates/cfo-guard.ts`)

| Guardrail | Metric Monitored | Trigger Threshold | Automated Deterministic Action |
| :--- | :--- | :--- | :--- |
| **1. Apify Free-Credit Floor** | `GET /v2/users/me/limits` (`currentMonthlyUsageUsd`) | `>= $4.50` of `$5.00` free credit | Pause new Apify cloud smoke tests until monthly billing cycle reset; continue local tests & Cloudflare `x402` deployments at `$0`. |
| **2. Per-Test Spend Cap** | `run-sync` query params | Every CI smoke run | Hardcodes `maxItems=3&maxTotalChargeUsd=0.03&timeout=30` on all CI smoke runs. |
| **3. Negative-Margin Shield** | `metrics_daily` (`apify_platform_cost_usd` vs `apify_gross_usd`) | `platform_cost > 0.45 * gross_usd` over >= 5 runs | Automatically `PUT /v2/acts/{id}` raising `eventPriceUsd` to `4.5x` measured CU cost; if still unprofitable after 5 more runs, set `DEPRECATED`. |
| **4. Cloudflare Free-Tier Shield** | Edge Gateway unauthenticated traffic | `> 60,000` non-paid req/day (out of 100k free) | Return `429 Retry-After` on free `/catalog.json` & crawler routes, reserving 40,000 req/day strictly for paid `x402` calls & Cron ticks. |
| **5. x402 Facilitator Fee Check** | Monthly settled `x402` tx count | `> 1,000` tx/month (`$0.001` CDP fee kicks in) | Enforce minimum `x402` tool call price `>= $0.003 USDC` across all tools so `$0.001` settlement fee never exceeds `33%` of gross call revenue. |
| **6. 30-Day Dead-Tool Reaper** | Product age & `external_paid_events` | `age >= 30 days` AND `paid_events == 0` | Unlist Actor (`isPublic: false`), remove route from Edge Gateway, mark `DEPRECATED` in D1 so canary probes stay lean forever. |

### Reference CFO Pre-Flight Gate Code

```typescript
// scripts/gates/cfo-guard.ts
export interface CfoPreflightResult {
  canRunApifyCloudSmoke: boolean;
  canBuildNewProduct: boolean;
  reason?: string;
}

export async function runCfoPreflight(apifyToken: string): Promise<CfoPreflightResult> {
  const res = await fetch(`https://api.apify.com/v2/users/me/limits?token=${apifyToken}`);
  if (!res.ok) {
    return { canRunApifyCloudSmoke: false, canBuildNewProduct: false, reason: 'APIFY_LIMITS_UNREACHABLE' };
  }

  const { data } = (await res.json()) as {
    data: { limits: { maxMonthlyUsageUsd: number }; current: { monthlyUsageUsd: number } };
  };

  const remainingUsd = (data.limits.maxMonthlyUsageUsd ?? 5.0) - data.current.monthlyUsageUsd;

  if (remainingUsd < 0.5) {
    return {
      canRunApifyCloudSmoke: false,
      canBuildNewProduct: true, // Can still build Edge x402 tools; defer Apify push until monthly reset
      reason: `Apify free test buffer low ($${remainingUsd.toFixed(2)} remaining)`,
    };
  }

  return { canRunApifyCloudSmoke: true, canBuildNewProduct: true };
}
```

---

## 4. Three-Layer Legal, Ethical & Anti-Ban Compliance Gate

Account suspension on Apify, Cloudflare, or GitHub is the single biggest existential threat to a zero-human-intervention system. Every candidate passes three non-bypassable checks:

### Layer 1: Opportunity Pre-Screen (`src/gates/opportunity-compliance.ts`)
Automatically marks `compliance_status = 'BLOCKED'` if the opportunity title, description, or target domain touches:
- **Personal / Consumer PII:** Social media personal profiles, residential people-search/phonebooks, personal email/phone scrapers, dating apps, healthcare/patient portals, background/criminal check lookups.
- **Authenticated / Gated Surfaces:** Anything requiring login credentials, session cookies, OAuth user tokens, or paywall circumvention.
- **Protected Media & High-Risk Categories:** DRM video/audio downloading, copyrighted full-article republishing, gambling, adult content, or financial trading advice.

### Layer 2: Static AST & Dependency Scanner (`src/gates/static-code-gate.ts`)
Before `AdversarialVerifier` runs generated code, a static scanner inspects `products/<slug>/`:
- **Forbidden Packages:** Blocks `2captcha`, `anticaptcha`, `capmonster`, `puppeteer-extra-plugin-stealth`, `nodriver`, `cloudscraper`, or undocumented proxy-tunnel binaries.
- **Forbidden Headers & Cookies:** Blocks hardcoded `Cookie:`, `Authorization:` targeting third-party sites, or spoofed residential session tokens.
- **Polite Identification & Rate Limiting:** Requires outbound `fetch` calls to respect per-domain concurrency `<= 2` and `<= 1 request/sec` with clean timeout handling.

### Layer 3: Live `robots.txt` & Runtime PII Scrubber (`src/gates/runtime-scrubber.ts`)
- **Mandatory `robots.txt` Check:** For any tool with non-empty `target_origins`, the verifier fetches `https://<origin>/robots.txt` and verifies the target path is allowed for `*` user-agents before approving.
- **Output PII Redaction:** Every output record returned during verification is scanned for consumer SSNs, credit card patterns, and personal (`@gmail.com`, `@yahoo.com`, `@icloud.com`, `@outlook.com`) email addresses—failing the build if unredacted personal data appears.

---

## 5. Autonomous Failure Modes & Self-Recovery Matrix

| Failure Scenario | How Detected | Autonomous Recovery Action (Zero Human Touch) |
| :--- | :--- | :--- |
| **Free LLM provider returns `429` or `503`** | HTTP status in `free-router.ts` | Set 30-min provider cooldown in D1; immediately fail over to next provider in `FREE_LLM_POOL`; if all resting, exit cleanly and resume next 4h tick. |
| **Promotional `:free` model ID deprecated (`404`)** | HTTP `400`/`404` in `free-router.ts` | Automatically step down `provider.models[]` fallback array (and query `/v1/models` on OpenRouter to refresh active `:free` list). |
| **Target public site updates HTML/JSON structure** | Daily Canary probe fails `Zod` validation 2x in a row | Transition product `LIVE -> REPAIRING`; `SREMaintainerAgent` diffs live response vs fixture, patches `core/execute.ts` (max 2 tries), re-verifies, and redeploys. |
| **Target site permanently blocks cloud IPs (`403` / CAPTCHA)** | Canary or Verifier detects `403` / Challenge HTML | Never attempt to bypass; immediately transition product to `DEPRECATED`, unlist from Apify Store & Edge Gateway, and reallocate capacity to clean niches. |
| **Generated code hangs in infinite loop** | `Promise.race` 8s timeout + GitHub Actions `timeout-minutes: 20` | Process killed deterministically; `build_attempts` incremented; after 3 failed builds, opportunity marked `DEPRECATED`. |
| **Upstream slowness during paid `x402` call** | 8-second timeout before facilitator settlement | Worker returns `503 Service Unavailable` with `Retry-After: 30` **before** calling facilitator settle—buyer is never charged for timed-out calls. |
| **Prompt injection hidden inside scraped webpage** | Scrape data never enters orchestrator prompt during normal runs | Runtime extractors use deterministic parsers (`cheerio` / JSON / regex), not LLMs; during `SRE` repair, HTML snippets are truncated, stripped of text prose, and sandboxed from secrets. |
