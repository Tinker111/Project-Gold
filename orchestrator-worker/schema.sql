-- Project Gold — Cloudflare D1 SQLite Canonical Schema
-- Matches 01-Zero-Cost-Architecture.md Section 3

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
    edge_worker_url TEXT,                     -- e.g. "https://gold-tools.<subdomain>.workers.dev/tools/<slug>/run"
    x402_call_price_usdc REAL,                -- e.g. 0.005
    github_docs_path TEXT,
    build_attempts INTEGER NOT NULL DEFAULT 0,
    repair_attempts INTEGER NOT NULL DEFAULT 0,
    consecutive_canary_failures INTEGER NOT NULL DEFAULT 0,
    price_raised_once INTEGER NOT NULL DEFAULT 0,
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

-- 6. Cloudflare Free-Tier Shield Daily Discovery Counter (60k/day non-paid cap)
CREATE TABLE IF NOT EXISTS gateway_rate_limits (
    day_window TEXT PRIMARY KEY,              -- YYYY-MM-DD UTC
    free_requests INTEGER NOT NULL DEFAULT 0
);

-- Seed canonical $0 Free-LLM Quota Buckets
INSERT OR IGNORE INTO llm_quota_buckets (provider_id, model_primary, model_fallback, rpd_limit, rpd_used, tpm_limit, day_window)
VALUES
    ('gemini_free', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite-preview', 40, 0, 250000, date('now')),
    ('cerebras_free', 'qwen-3-coder', 'llama-3.3-70b', 250, 0, 60000, date('now')),
    ('groq_free', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 300, 0, 30000, date('now')),
    ('openrouter_free', 'openrouter/free', 'openrouter/free', 45, 0, 40000, date('now')),
    ('workers_ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct', 150, 0, 30000, date('now'));

-- Seed Reference Product #0 (rdap-ssl-security-auditor)
INSERT OR IGNORE INTO opportunities (
    id, slug, title, archetype, source_signal, target_origins,
    demand_score, determinism_score, volatility_risk, ev_score,
    compliance_status, status
) VALUES (
    '01JSEED0000000000000000000',
    'rdap-ssl-security-auditor',
    'Domain RDAP, DNS, SSL & HTTP Security Header Auditor API',
    'site_auditor',
    '{"seed":true,"description":"Reference Seed Product #0"}',
    '["https://rdap.org","https://cloudflare-dns.com"]',
    9.2, 9.5, 1.5, 8.37,
    'PASSED', 'CONVERTED'
);

INSERT OR IGNORE INTO products (
    id, opportunity_id, slug, state, version,
    apify_ppe_event_usd, x402_call_price_usdc, github_docs_path,
    build_attempts, published_at
) VALUES (
    '01JPROD0000000000000000000',
    '01JSEED0000000000000000000',
    'rdap-ssl-security-auditor',
    'LIVE',
    '0.1.0',
    0.004,
    0.005,
    'catalog/rdap-ssl-security-auditor/openapi.json',
    1,
    datetime('now')
);
