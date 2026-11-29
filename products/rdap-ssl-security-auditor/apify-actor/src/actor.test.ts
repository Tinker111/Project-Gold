import { describe, expect, it } from 'vitest';
import type { AuditorOutputItem } from '@gold/rdap-ssl-security-auditor/schema';
import { ActorBillingAdapter, runRatingSafeActor } from './main.js';

function makeValidRecord(domain: string): AuditorOutputItem {
  return {
    domain,
    rdap: {
      found: true,
      handle: 'TEST-1',
      registrar: 'Cloudflare, Inc.',
      status: ['client transfer prohibited'],
      createdAt: '2010-01-01T00:00:00Z',
      expiresAt: '2030-01-01T00:00:00Z',
      lastChangedAt: '2026-01-01T00:00:00Z',
      nameservers: ['ns1.cloudflare.com'],
      dnssecSigned: true,
    },
    dns: {
      aRecords: ['104.16.132.229'],
      aaaaRecords: [],
      mxRecords: [],
      hasSpf: true,
      hasDmarc: true,
    },
    httpsAndHeaders: {
      reachable: true,
      finalUrl: `https://${domain}/`,
      statusCode: 200,
      hsts: 'max-age=31536000',
      contentSecurityPolicy: "default-src 'self'",
      xFrameOptions: 'DENY',
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'strict-origin',
      permissionsPolicy: null,
      serverBanner: 'cloudflare',
      securityTxtPresent: true,
    },
    securityScore: 95,
    securityGrade: 'A+',
    findings: [],
    latencyMs: 120,
    auditedAt: new Date().toISOString(),
  };
}

describe('rdap-ssl-security-auditor Apify PPE Billing Wrapper', () => {
  it('delivers first 2 records FREE, bills subsequent records, and stops cleanly on eventChargeLimitReached', async () => {
    const pushed: AuditorOutputItem[] = [];
    const charges: Array<{ eventName: string; count: number }> = [];
    let statusMsg = '';

    const adapter: ActorBillingAdapter = {
      init: async () => undefined,
      getInput: async () => ({
        domains: ['cloudflare.com', 'example.com', 'github.com', 'iana.org'],
      }),
      pushData: async (item) => {
        pushed.push(item);
      },
      charge: async (opts) => {
        charges.push(opts);
        // Simulate buyer's maxTotalChargeUsd cap reached on the 2nd billed event (4th item)
        return { eventChargeLimitReached: charges.length >= 1 };
      },
      setStatusMessage: async (msg) => {
        statusMsg = msg;
      },
      fail: async () => undefined,
      exit: async () => undefined,
    };

    const outcome = await runRatingSafeActor(adapter, async (input) =>
      input.domains.map((d) => makeValidRecord(d))
    );

    // 2 free + 1 billed (where limit reached triggers break before 4th item) = 3 delivered, 1 billed
    expect(outcome.failed).toBe(false);
    expect(outcome.deliveredCount).toBe(3);
    expect(outcome.billedCount).toBe(1);
    expect(pushed.length).toBe(3);
    expect(charges).toEqual([{ eventName: 'result-delivered', count: 1 }]);
    expect(statusMsg).toContain('Delivered 3 validated records (1 billed)');
  });

  it('never calls Actor.charge() when execution throws an upstream error', async () => {
    let chargeCount = 0;
    let failMsg = '';

    const adapter: ActorBillingAdapter = {
      init: async () => undefined,
      getInput: async () => ({ domains: ['cloudflare.com'] }),
      pushData: async () => undefined,
      charge: async () => {
        chargeCount++;
        return {};
      },
      setStatusMessage: async () => undefined,
      fail: async (msg) => {
        failMsg = msg;
      },
      exit: async () => undefined,
    };

    const outcome = await runRatingSafeActor(adapter, async () => {
      throw new Error('SIMULATED_UPSTREAM_FAILURE');
    });

    expect(outcome.failed).toBe(true);
    expect(chargeCount).toBe(0);
    expect(failMsg).toContain('Execution failed without billing result events');
  });
});
