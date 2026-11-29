# Project Gold — Zero-Budget Autonomous AI Software Factory

A deterministic, dual-channel B2B micro-utility and public-data factory engineered to operate unattended on **$0.00 free-tier cloud infrastructure** (Cloudflare Workers + D1 SQLite, GitHub Actions ephemeral runners, Apify Store Pay-Per-Event, Coinbase/x402 Base USDC, and a pooled multi-provider free-LLM router).

---

## Repository Architecture

```text
project-gold/
├── Plans/                                  # Complete blueprint specifications (00 through 04)
├── orchestrator-worker/                    # Control Plane: Cloudflare Worker 4h Cron + D1 SQLite state machine
│   ├── schema.sql                          # Canonical D1 tables (opportunities, products, metrics_daily, llm_quota_buckets, treasury_ledger)
│   └── src/index.ts                        # Priority scheduler, HMAC endpoints (/v1/ci-report, /v1/trigger-initial), /status, 30-day reaper
├── multi-tool-edge-gateway/                # Monetization Edge: Hono + @x402/hono + Streamable HTTP MCP for all LIVE tools
│   └── src/index.ts                        # /.well-known/agent.json, /catalog.json, /tools/:slug/run, /tools/:slug/mcp, 8s timeout guard
├── packages/
│   └── factory-engine/                     # Core Engine: Free-LLM router, 3-layer compliance/CFO gates, and 6 bounded sub-agents
├── products/
│   └── rdap-ssl-security-auditor/          # Reference Seed Product #0 (Core + Apify PPE Actor + Live Smoke Tests + SEO README)
├── catalog/                                # Generated OpenAPI 3.1 specs & SEO documentation
├── scripts/
│   ├── run-cycle.ts                        # Bounded GitHub Actions job dispatcher (SCOUT | BUILD | REPAIR | CANARY)
│   ├── cfo-topup.ts                        # Phase-2 OpenRouter Base USDC top-up contract/cap verifier
│   ├── generate-registry.ts                # Deterministic Edge Gateway registry & OpenAPI generator
│   ├── verify-seed.ts                      # End-to-end AdversarialVerifier check on Seed Product #0
│   └── day0-bootstrap.sh                   # One-command Day-0 D1 setup, secret injection, and genesis deploy
└── .github/workflows/
    ├── agent-cycle.yml                     # Serial-concurrency 20-min capped autonomous execution sandbox
    └── ci.yml                              # Automated monorepo typecheck + live smoke test verification
```

---

## Local Verification

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run verify:seed
```

---

## Day-0 Genesis Launch (One-Time Setup)

1. Complete Steps 1–3 in [`Plans/04-Day0-Setup-and-Execution-Prompts.md`](./Plans/04-Day0-Setup-and-Execution-Prompts.md) to collect your offline Base Cold Vault public `0x...` address and $0 free-tier API tokens.
2. Push this repository to your GitHub organization (`project-gold-factory`).
3. Copy `.env.day0.example` to `.env.day0`, populate the values, and run:
   ```bash
   chmod +x scripts/day0-bootstrap.sh
   ./scripts/day0-bootstrap.sh
   ```
