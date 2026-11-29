import { describe, expect, it } from 'vitest';
import { executeCore } from './execute.js';
import { InputSchema, OutputItemSchema } from './schema.js';

describe('rdap-ssl-security-auditor — Live Zero-Mock Smoke & Schema Suite', () => {
  it('normalizes URL inputs into clean apex domains via InputSchema', () => {
    const parsed = InputSchema.parse({
      domains: ['https://www.Cloudflare.com/pricing', 'example.com'],
    });
    expect(parsed.domains).toEqual(['cloudflare.com', 'example.com']);
  });

  it('executes live RDAP + DoH + HTTPS security header audit on default trial inputs in <8,000ms', async () => {
    const startMs = Date.now();
    const items = await executeCore({});
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(8_000);
    expect(items.length).toBe(2);

    for (const item of items) {
      const validated = OutputItemSchema.parse(item);
      expect(validated.domain.length).toBeGreaterThan(3);
      expect(validated.httpsAndHeaders.reachable).toBe(true);
      expect(validated.dns.aRecords.length).toBeGreaterThan(0);
      expect(validated.securityScore).toBeGreaterThanOrEqual(30);
      expect(validated.securityScore).toBeLessThanOrEqual(100);
    }

    const cf = items.find((i) => i.domain === 'cloudflare.com');
    expect(cf).toBeDefined();
    expect(cf?.rdap.found).toBe(true);
    expect(cf?.dns.hasSpf).toBe(true);
  }, 15_000);
});
