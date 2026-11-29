# Domain RDAP, DNS, SSL & HTTP Security Header Auditor API

Structured B2B domain intelligence, RDAP registration lookup, DNS email-security verification (`SPF`, `DMARC`, `DNSSEC`), HTTPS TLS reachability, HTTP security header posture (`HSTS`, `CSP`, `X-Frame-Options`, `X-Content-Type-Options`, `Permissions-Policy`), and RFC 9116 `security.txt` auditor—available via **Apify Store (Pay-Per-Event)**, **Streamable HTTP MCP**, and **x402 Base USDC**.

---

## Pricing at a Glance

| Channel | Billing Model | Free Trial Guarantee | Unit Price | 10 Domains | 100 Domains | 1,000 Domains |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Apify Store** | Pay-Per-Event (`USD`) | **First 2 records FREE** on every run; `$0` result fee on errors | `$0.005` start + `$0.004` / record | `$0.037` | `$0.397` | `$3.997` |
| **Cloudflare Edge (`x402` + `MCP`)** | Gasless Base `USDC` (`eip155:8453`) | Discovery & `MCP tools/list` are **$0.00 FREE** | `$0.005 USDC` / call (up to 20 domains) | `$0.005` | `$0.025` | `$0.250` |

---

## Quickstart Snippets

### 1. `curl` (x402 HTTP Payment Discovery)

```bash
curl -i -X POST "https://project-gold-edge-gateway.workers.dev/tools/rdap-ssl-security-auditor/run" \
  -H "Content-Type: application/json" \
  -d '{"domains": ["cloudflare.com", "github.com"]}'
```

### 2. TypeScript (`@x402/fetch` Autonomous Agent Client)

```typescript
import { wrapFetchWithPayment } from '@x402/fetch';

const paidFetch = wrapFetchWithPayment(fetch, walletClient);
const response = await paidFetch(
  'https://project-gold-edge-gateway.workers.dev/tools/rdap-ssl-security-auditor/run',
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ domains: ['cloudflare.com', 'stripe.com'], includeDns: true }),
  }
);
const { data } = await response.json();
console.log(data);
```

### 3. Python (`httpx` / Apify REST API)

```python
import os
import httpx

resp = httpx.post(
    "https://api.apify.com/v2/acts/gold_agent~rdap-ssl-security-auditor/run-sync-get-dataset-items",
    params={"token": os.environ["APIFY_TOKEN"], "maxTotalChargeUsd": "0.10"},
    json={"domains": ["cloudflare.com", "vercel.com"], "includeDns": True},
    timeout=30.0,
)
resp.raise_for_status()
for record in resp.json():
    print(record["domain"], record["securityGrade"], record["securityScore"])
```

### 4. `n8n` HTTP Request Node

- **Method:** `POST`
- **URL:** `https://api.apify.com/v2/acts/gold_agent~rdap-ssl-security-auditor/run-sync-get-dataset-items?token={{$credentials.apifyToken}}`
- **JSON Body:**
  ```json
  {
    "domains": ["{{ $json.companyDomain }}"],
    "includeDns": true,
    "checkSecurityTxt": true
  }
  ```

### 5. Claude Desktop / Cursor (`Streamable HTTP MCP`)

```json
{
  "mcpServers": {
    "rdap-ssl-security-auditor": {
      "type": "streamable-http",
      "url": "https://project-gold-edge-gateway.workers.dev/tools/rdap-ssl-security-auditor/mcp"
    }
  }
}
```
