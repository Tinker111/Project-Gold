#!/usr/bin/env bash
set -euo pipefail

# Project Gold — Automated Day-0 Genesis Deployment Script
# Implements 04-Day0-Setup-and-Execution-Prompts.md Steps 4 & 5

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -f "${REPO_ROOT}/.env.day0" ]]; then
  sed -i 's/\r$//' "${REPO_ROOT}/.env.day0"
  # shellcheck disable=SC1091
  set -a && source "${REPO_ROOT}/.env.day0" && set +a
fi

required_vars=(
  BASE_PAYOUT_ADDRESS
  GH_DISPATCH_PAT
  CLOUDFLARE_ACCOUNT_ID
  CLOUDFLARE_API_TOKEN
  CLOUDFLARE_WORKERS_SUBDOMAIN
  APIFY_TOKEN
)

for var_name in "${required_vars[@]}"; do
  if [[ -z "${!var_name:-}" ]]; then
    echo "Error: Missing required variable ${var_name}. Populate .env.day0 from .env.day0.example first." >&2
    exit 1
  fi
done

if [[ ! "${BASE_PAYOUT_ADDRESS}" =~ ^0x[a-fA-F0-9]{40}$ ]] || [[ "${BASE_PAYOUT_ADDRESS}" == "0x0000000000000000000000000000000000000000" ]]; then
  echo "Error: BASE_PAYOUT_ADDRESS must be your real non-zero Base EVM public address (0x...)." >&2
  exit 1
fi

# Normalize subdomain whether provided as "projectgold7" or "projectgold7.workers.dev"
CF_SUBDOMAIN_CLEAN="${CLOUDFLARE_WORKERS_SUBDOMAIN%.workers.dev}"

# Sync GITHUB_REPO_OWNER and GITHUB_REPO_NAME into orchestrator-worker/wrangler.jsonc
if [[ -n "${GITHUB_REPO_OWNER:-}" ]] && [[ -n "${GITHUB_REPO_NAME:-}" ]]; then
  node -e '
    const fs = require("fs");
    const p = process.argv[1];
    let txt = fs.readFileSync(p, "utf8");
    txt = txt.replace(/"GITHUB_REPO_OWNER":\s*"[^"]*"/, `"GITHUB_REPO_OWNER": "${process.env.GITHUB_REPO_OWNER}"`);
    txt = txt.replace(/"GITHUB_REPO_NAME":\s*"[^"]*"/, `"GITHUB_REPO_NAME": "${process.env.GITHUB_REPO_NAME}"`);
    fs.writeFileSync(p, txt);
  ' "${REPO_ROOT}/orchestrator-worker/wrangler.jsonc"
fi

echo "==> [1/5] Creating Cloudflare D1 SQLite Ledger (project-gold-db) & applying schema..."
D1_CREATE_JSON=$(npx wrangler d1 create project-gold-db 2>&1 || true)
D1_ID=$(printf "%s" "${D1_CREATE_JSON}" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -n 1 || true)

if [[ -n "${D1_ID}" ]]; then
  sed -i "s/00000000-0000-0000-0000-000000000000/${D1_ID}/g" \
    "${REPO_ROOT}/orchestrator-worker/wrangler.jsonc" \
    "${REPO_ROOT}/multi-tool-edge-gateway/wrangler.jsonc"
fi

npx wrangler d1 execute project-gold-db --remote --file="${REPO_ROOT}/orchestrator-worker/schema.sql"

echo "==> [2/5] Deploying Orchestrator (4h Cron) & Consolidated Edge Gateway..."
pnpm --filter project-gold-orchestrator run deploy
pnpm --filter project-gold-edge-gateway run deploy

ORCH_URL="https://project-gold-orchestrator.${CF_SUBDOMAIN_CLEAN}.workers.dev"
EDGE_URL="https://project-gold-edge-gateway.${CF_SUBDOMAIN_CLEAN}.workers.dev"
HMAC_SECRET=$(openssl rand -hex 32)

echo "==> [3/5] Injecting Cloudflare Worker Secrets..."
printf "%s" "${HMAC_SECRET}" | npx wrangler secret put ORCHESTRATOR_HMAC_SECRET --name project-gold-orchestrator
printf "%s" "${GH_DISPATCH_PAT}" | npx wrangler secret put GH_DISPATCH_PAT --name project-gold-orchestrator
printf "%s" "${APIFY_TOKEN}" | npx wrangler secret put APIFY_TOKEN --name project-gold-orchestrator
printf "%s" "${BASE_PAYOUT_ADDRESS}" | npx wrangler secret put BASE_PAYOUT_ADDRESS --name project-gold-orchestrator
printf "%s" "${BASE_PAYOUT_ADDRESS}" | npx wrangler secret put BASE_PAYOUT_ADDRESS --name project-gold-edge-gateway

echo "==> [4/5] Injecting GitHub Actions Encrypted Secrets..."
export GH_TOKEN="${GH_DISPATCH_PAT}"
REPO_SLUG="${GITHUB_REPO_OWNER:-gold-utility-labs}/${GITHUB_REPO_NAME:-project-gold-factory}"
gh secret set ORCHESTRATOR_HMAC_SECRET --repo "${REPO_SLUG}" --body "${HMAC_SECRET}"
gh secret set ORCHESTRATOR_CALLBACK_URL --repo "${REPO_SLUG}" --body "${ORCH_URL}/v1/ci-report"
gh secret set EDGE_GATEWAY_BASE_URL --repo "${REPO_SLUG}" --body "${EDGE_URL}"
gh secret set APIFY_TOKEN --repo "${REPO_SLUG}" --body "${APIFY_TOKEN}"
gh secret set CLOUDFLARE_API_TOKEN --repo "${REPO_SLUG}" --body "${CLOUDFLARE_API_TOKEN}"
gh secret set CLOUDFLARE_ACCOUNT_ID --repo "${REPO_SLUG}" --body "${CLOUDFLARE_ACCOUNT_ID}"
gh secret set BASE_PAYOUT_ADDRESS --repo "${REPO_SLUG}" --body "${BASE_PAYOUT_ADDRESS}"

for llm_var in GEMINI_API_KEY CEREBRAS_API_KEY GROQ_API_KEY OPENROUTER_API_KEY; do
  if [[ -n "${!llm_var:-}" ]]; then
    gh secret set "${llm_var}" --repo "${REPO_SLUG}" --body "${!llm_var}"
  fi
done

echo "==> [5/5] Triggering Initial Autonomous Cycle Pulse..."
TS=$(date +%s)
BODY="{}"
SIG=$(printf "%s.%s" "${TS}" "${BODY}" | openssl dgst -sha256 -hmac "${HMAC_SECRET}" -hex | awk '{print $NF}')

curl -fsSL -X POST "${ORCH_URL}/v1/trigger-initial" \
  -H "Content-Type: application/json" \
  -H "X-Gold-Timestamp: ${TS}" \
  -H "X-Gold-Signature: ${SIG}" \
  -d "${BODY}"

echo ""
echo "Genesis complete!"
echo "  Telemetry Status URL: ${ORCH_URL}/status"
echo "  x402 Agent Manifest:  ${EDGE_URL}/.well-known/agent.json"
echo "  Tool Catalog:         ${EDGE_URL}/catalog.json"
