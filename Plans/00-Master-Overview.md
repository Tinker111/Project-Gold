# Project Gold — 00: Master Strategy & Zero-Budget Autonomous Profit Flywheel

> **Objective:** Build and operate a 100% autonomous AI agent software factory that generates compounding internet profit without human intervention—starting with a strict **$0.00 upfront budget** after a single 60-minute Day-0 setup.

---

## 1. Executive Thesis

Most "autonomous money-making AI agent" concepts fail in production for one of four structural reasons:
1. **Capital Risk:** Trading and prediction-market agents require upfront risk capital and can lose principal in minutes due to model latency or hallucinated signals.
2. **Cold-Start Distribution & Spam Bans:** Standalone SaaS apps and affiliate content farms start with zero domain authority; agents that try to compensate via automated cold emails, Reddit replies, or social DMs quickly get banned.
3. **Human Bottlenecks:** Freelance and code-bounty agents depend on subjective human code reviewers, scope negotiations, and irregular payouts.
4. **Runaway Inference Burn:** Continuous, unconstrained agent loops (`while True` bash agents) routinely burn $50–$300/month in frontier LLM tokens while earning $0.

**Project Gold solves all four failure modes simultaneously** by operating an **Autonomous Micro-Utility & Public-Data Factory**:
- **Zero-Cost Inputs:** Runs 100% in the cloud on verified, no-credit-card free tiers (Cloudflare Workers + D1 SQLite, GitHub Actions ephemeral runners, Apify Free tier, Coinbase CDP free `x402` facilitator, and a pooled multi-provider free-LLM router).
- **Built-In Marketplace Distribution & Billing:** Instead of building custom checkout funnels, the agent ships deterministic data extractors, validators, and B2B/developer utilities directly into marketplaces where buyers (both humans and other AI agents) are already searching with payment methods attached.
- **Write-Once, Sell-Twice Leverage:** Every tool is built once as a clean, typed TypeScript package (`core/`) and dual-published automatically to:
  1. **Apify Store (Pay-Per-Event USD):** Captures 100,000+ human developers, data teams, and no-code (`n8n` / `Make`) workflows via Apify internal search and high-authority Google SEO.
  2. **Cloudflare Edge (`Streamable HTTP MCP` + `x402` USDC on Base):** Captures autonomous AI agents and MCP clients (`Claude`, `Cursor`, `LangGraph`, `Coinbase AgentKit`) via instant, account-free HTTP `402 Payment Required` micropayments settled gaslessly in USDC on Base.
- **Evolutionary Portfolio Dynamics:** Rather than betting everything on one complex app, the agent ships 1–2 tightly scoped micro-utilities per day (~35–50/month), enforces deterministic quality gates before publishing, automatically repairs winners, and ruthlessly archives 0-revenue tools after 30 days.

### Why This Model Wins (Model Comparison)

| Dimension | **Dual-Channel Micro-APIs & Actors (Project Gold)** | Standalone Stripe Micro-SaaS | Programmatic SEO / Affiliate Sites | Crypto / Prediction Market Trading | Code / Bug Bounties |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Day-0 Capital Required** | **$0.00** | $15–$50/mo (domains, hosting) | $10–$50/mo (domains, CMS) | $100–$5,000+ risk capital | $0.00 |
| **Built-In Buyer Traffic** | **High** (Apify Store + MCP/x402 catalogs) | Zero (must build from scratch) | Zero for 3–6 months (SEO sandbox) | N/A | Medium |
| **Automated Verification** | **Deterministic** (live JSON schema + latency check) | Hard (UI/UX edge cases) | Subjective (content quality) | Backtest overfitting risk | Human maintainer gated |
| **Customer Support Load** | **Near-Zero** (self-serve JSON API + auto-refund/0-charge on error) | High (billing disputes, UI bugs) | Low | Zero | High (PR review comments) |
| **Account Ban Risk** | **Low** (compliant public data & stateless tools) | Stripe chargeback risk | Google core update wipeout | Smart contract / market loss | GitHub spam ban if noisy |

---

## 2. Locked Design Commitments

1. **Upfront Spend:** Strictly **$0.00** on Day 0. No credit card is required to launch Phase 1.
2. **Human Involvement Boundary:**
   - **Day 0 (60 Minutes):** Human creates free accounts, generates an offline Base USDC cold-vault address (`0x...`), links payout details on Apify, and injects scoped API secrets into GitHub and Cloudflare.
   - **Day 1 Onward (0 Minutes):** Ideation, compliance screening, coding, live smoke verification, dual-channel deployment, documentation/SEO generation, daily health monitoring, selector self-healing, and 30-day pruning execute with **100% zero human intervention**.
3. **Strict Legal & Anti-Ban Perimeter:**
   - **Allowed:** Unauthenticated public government/regulatory/municipal records, public B2B catalogs/pricing/job feeds, and stateless deterministic utilities (parsers, schema converters, DNS/SSL/RDAP/security/SEO site auditors).
   - **Strictly Forbidden:** Login walls, session cookies, personal identifiable information (PII), DRM/copyrighted media, `robots.txt` disallowed paths, and CAPTCHA or anti-bot bypasses.
4. **Treasury & Self-Funding Waterfall:**
   - **Phase 1 ($0–$50 Cumulative Profit):** 100% free-tier operation; 100% of net payouts accumulate in the owner's bank/PayPal (from Apify) and offline Base USDC Cold Vault (from `x402`).
   - **Phase 2 (>$50 Cumulative Verified Profit):** At least **50% of all revenue remains untouched** as pure owner profit; up to **50% (strictly capped at $25/month)** may self-fund capacity upgrades (e.g., on-chain Base USDC top-ups to OpenRouter to unlock higher daily request limits and paid fallback tokens) without ever touching a human credit card.

---

## 3. End-to-End Autonomous Value & Cashflow Flywheel

```mermaid
flowchart TD
    Cron["Cloudflare Worker Cron (Every 4h)"] --> State["Cloudflare D1 Portfolio Ledger"]
    State --> CFO["Deterministic CFO & Quota Gate"]
    CFO -->|"Free Quota Available"| GHA["GitHub Actions Disposable Sandbox"]

    subgraph Factory["Autonomous Factory Pipeline ($0 Compute & Free-LLM Pool)"]
        Scout["1. Opportunity Scout (Store Gaps & Agent Demand)"] --> Filter["2. Hard Compliance & EV Gate"]
        Filter --> Build["3. Shared-Core TypeScript Builder"]
        Build --> Smoke["4. Adversarial Live Smoke Verifier"]
        Smoke --> Ship["5. Zero-UI Dual-Channel Publisher"]
        Heal["6. Daily Canary & Self-Healing SRE"] --> Smoke
    end

    GHA --> Factory

    Ship -->|"apify push + PUT /v2/acts"| Store["Apify Store (Pay-Per-Event USD)"]
    Ship -->|"wrangler deploy"| Worker["Cloudflare Worker (MCP + x402 Base USDC)"]
    Ship -->|"Git Push"| Catalog["Public GitHub Catalog & MCP Registries"]

    Catalog -->|"Organic Google & Agent Discovery"| Store
    Catalog -->|"/.well-known/x402 & Bazaar"| Worker

    Store -->|"80% Net Share (Buyer Pays Compute)"| FiatVault["Owner Bank / PayPal Account"]
    Worker -->|"HTTP 402 Gasless EIP-3009 USDC"| CryptoSplit["Dual-Wallet Treasury Router"]

    CryptoSplit -->|"100% in Phase 1 / >=50% in Phase 2"| ColdVault["Owner Offline Base USDC Vault"]
    CryptoSplit -->|"<=50% in Phase 2 (Cap $25/mo)"| OpsWallet["Agent Hot Wallet -> OpenRouter USDC Top-Up"]
    OpsWallet -->|"Unlocks 1,000+ RPD & Fallback LLMs"| Build
```

---

## 4. Verified $0.00 Stack & Unit Economics (November 2026)

### 4.1 Infrastructure Free-Tier Ledger

| Layer | Provider & Tier | Verified Free Allowance | Overage / Safety Mechanism | Day-0 Cost |
| :--- | :--- | :--- | :--- | :--- |
| **Control Plane & Cron** | Cloudflare Workers Free | 100,000 req/day, Cron Triggers, `*.workers.dev` | Hard Worker rate-limiter caps free routes at 60k/day | **$0.00** |
| **State Database** | Cloudflare D1 Free | 5 GB storage, 5M rows read/day, 100k writes/day | Batched SQL writes (<2,000 writes/day actual usage) | **$0.00** |
| **Build & Test Sandboxes** | GitHub Actions Free | Unlimited mins on public repos; 2,000 mins/mo private | Public template monorepo + encrypted GitHub Secrets | **$0.00** |
| **Human/Dev Marketplace** | Apify Free Plan | No card required; $5/mo renewing test credit; free PPE Store publishing | `maxTotalChargeUsd: 0.03` per CI smoke test (~150 deploys/mo); buyer runs never bill creator | **$0.00** |
| **Agent Payment Rail** | Coinbase CDP `x402` Facilitator | 1,000 settled Base USDC tx/mo free; gas paid by facilitator (EIP-3009) | $0.001/tx after 1,000 paid sales (covered 20x–200x by revenue) | **$0.00** |
| **LLM Inference Pool** | Gemini Free + Cerebras (1M tok/day) + Groq Free + OpenRouter `:free` + Workers AI | ~1.5M–3M combined tokens/day across 5 independent quotas | D1 token-bucket router paces builds to 1–2 tools/day; sleeps on `429` | **$0.00** |
| **Organic SEO Hosting** | GitHub Repos + GitHub Pages | Unlimited public repos + static docs hosting | Zero cost at any traffic scale | **$0.00** |

### 4.2 Per-Transaction Unit Economics

#### Channel A: Apify Store (Pay-Per-Event)
- **Pricing Structure:** Each Actor defines granular events in `.actor/pay_per_event.json` (e.g., `result-delivered` at `$0.002`–`$0.01` per structured record, with the first 2 records per run free so new users can test risk-free).
- **Cost Deduction Formula:** Apify retains a `20%` marketplace commission and deducts actual platform Compute Units (CU) consumed by paid runs from the creator's payout pool (creators are **never** billed out-of-pocket if an Actor earns $0).
- **Margin Rule:** Lightweight HTTP/Cheerio/API Actors consume ~$0.0001–$0.0004 of compute per item. Enforcing `event_price >= 4 * measured_cu_cost` yields a **60%–75% net creator margin** on every paid run.

#### Channel B: Cloudflare Edge (`Streamable HTTP MCP` + `x402` Base USDC)
- **Pricing Structure:** Discovery (`/.well-known/x402`, `MCP tools/list`) is `$0.00`. Execution (`POST /v1/run` or `MCP tools/call`) returns `HTTP 402` requesting `$0.002`–`$0.02` USDC on Base (`eip155:8453`).
- **Cost Structure:** Worker execution runs inside Cloudflare's free 100k req/day tier (or $5/mo for 10M reqs at massive scale). Coinbase CDP settles the first 1,000 on-chain USDC transactions/month for `$0.00` (gasless EIP-3009) and charges `$0.001` thereafter.
- **Margin Rule:** At `$0.005` per paid tool call, net margin is **100%** for the first 1,000 calls/month and **80%–95%** thereafter, settling straight to your Base USDC address in ~1 second with zero chargebacks.

---

## 5. Evolutionary Portfolio Math (180-Day Horizon)

Individual micro-tools follow a steep power law: most niche experiments see modest or zero demand, while a small fraction hit recurring B2B automation workflows (`n8n` schedules, daily competitive trackers, agent toolchains) and compound steadily.

| Timeframe | Cumulative Tools Built | Active Portfolio (After 30-Day Reaper) | Est. Top-Decile Winners | Est. Gross Monthly Volume | Operating Cost (Self-Funded Only) | Est. Net Monthly Owner Profit |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Days 1–30** | 35–45 | 35–45 | 2–4 emerging | $10 – $60 | $0.00 | **$10 – $60** |
| **Days 31–60** | 75–90 | 30–45 (first prune) | 5–8 compounding | $60 – $220 | $0.00 – $10.00 (Phase-2 trigger) | **$50 – $210** |
| **Days 61–90** | 120–140 | 45–65 | 10–14 established | $180 – $550 | $10.00 – $25.00 (capped) | **$165 – $525** |
| **Days 91–180** | 220–280 | 75–110 | 20–30 established | $500 – $2,000+ | $25.00 (hard cap) | **$475 – $1,975+** |

*Note: Projections reflect realistic marketplace cold-start curves rather than hype. Profitability is mathematically protected on the downside because fixed out-of-pocket burn is locked at **$0.00**.*

---

## 6. Blueprint Suite Navigation

This folder (`!!Project Gold / Plans`) contains five modular specifications designed for both human review and direct ingestion by an AI coding agent:

1. **`00-Master-Overview.md` *(This Document)*** — Strategic thesis, $0 stack economics, cashflow flywheel, and portfolio math.
2. **`01-Zero-Cost-Architecture.md`** — Serverless Cloudflare Cron + D1 SQLite schema, GitHub Actions sandbox orchestration, 6-stage product state machine, and the multi-provider $0 Free-LLM Router.
3. **`02-Dual-Channel-Monetization.md`** — Shared-core TypeScript monorepo template, zero-UI Apify PPE deployment API calls, Cloudflare Hono + MCP + `x402` USDC implementation, and programmatic SEO.
4. **`03-Treasury-and-Guardrails.md`** — Dual-wallet cryptographic security (offline Cold Vault vs. capped Phase-2 Hot Wallet), deterministic CFO circuit breakers, 30-day reaper, and 3-layer legal/anti-ban compliance gate.
5. **`04-Day0-Setup-and-Execution-Prompts.md`** — Step-by-step 60-minute human genesis checklist, secret matrix, 90-day KPI roadmap, and copy-paste prompts to build the system automatically.
