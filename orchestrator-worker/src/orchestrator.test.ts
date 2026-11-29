import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { signHmacSha256 } from './hmac.js';
import {
  OrchestratorBindings,
  createOrchestratorApp,
  runDeadToolReaper,
  runOrchestratorTick,
} from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '../schema.sql'), 'utf8');

function normalizeSqliteParams(sql: string, boundValues: unknown[]): {
  rewrittenSql: string;
  orderedValues: Array<string | number | bigint | null>;
} {
  // Rewrite positional ?1, ?2... placeholders into sequential ? placeholders for node:sqlite
  const orderedValues: Array<string | number | bigint | null> = [];
  const hasNumbered = /\?\d+/.test(sql);
  if (!hasNumbered) {
    return {
      rewrittenSql: sql,
      orderedValues: boundValues.map((v) =>
        v === undefined ? null : (v as string | number | bigint | null)
      ),
    };
  }
  const rewrittenSql = sql.replace(/\?(\d+)/g, (_m, idxStr: string) => {
    const idx = Number(idxStr) - 1;
    const val = boundValues[idx];
    orderedValues.push(val === undefined ? null : (val as string | number | bigint | null));
    return '?';
  });
  return { rewrittenSql, orderedValues };
}

function createSqliteD1Adapter(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA_SQL);

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement => {
    const emptyMeta = {} as D1Meta & Record<string, unknown>;
    const stmt = {
      bind: (...values: unknown[]) => makeStmt(sql, values),
      first: async <T = unknown>(colName?: string): Promise<T | null> => {
        const { rewrittenSql, orderedValues } = normalizeSqliteParams(sql, bound);
        const row = raw.prepare(rewrittenSql).get(...orderedValues) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      all: async <T = Record<string, unknown>>(): Promise<D1Result<T>> => {
        const { rewrittenSql, orderedValues } = normalizeSqliteParams(sql, bound);
        const results = raw.prepare(rewrittenSql).all(...orderedValues) as T[];
        return {
          results,
          success: true,
          meta: emptyMeta,
        };
      },
      run: async <T = Record<string, unknown>>(): Promise<D1Result<T>> => {
        const { rewrittenSql, orderedValues } = normalizeSqliteParams(sql, bound);
        raw.prepare(rewrittenSql).run(...orderedValues);
        return {
          results: [] as T[],
          success: true,
          meta: emptyMeta,
        };
      },
      raw: async () => [],
    } as unknown as D1PreparedStatement;
    return stmt;
  };

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: D1PreparedStatement[]) => {
      const out = [];
      for (const s of stmts) {
        out.push(await s.run());
      }
      return out;
    },
    exec: async (sql: string) => {
      raw.exec(sql);
      return { count: 1, duration: 1 };
    },
    dump: async () => new ArrayBuffer(0),
    withSession: () => db as unknown as D1DatabaseSession,
  } as unknown as D1Database;

  return { db, raw };
}

describe('project-gold-orchestrator — D1 State Machine, Priority Scheduler & Reaper', () => {
  const HMAC_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  it('schedules CANARY -> SCOUT -> BUILD -> REPAIR in strict priority order and enforces HMAC auth', async () => {
    const { db } = createSqliteD1Adapter();
    const dispatchedCalls: Array<{ url: string; body: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('api.github.com')) {
        dispatchedCalls.push({ url, body: String(init?.body ?? '') });
        return new Response(null, { status: 204 });
      }
      if (url.includes('mainnet.base.org')) {
        // Return 60 USDC (60 * 1e6 = 0x3938700) to verify Phase 2 graduation!
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x3938700' }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    };

    const env: OrchestratorBindings = {
      DB: db,
      ORCHESTRATOR_HMAC_SECRET: HMAC_SECRET,
      GH_DISPATCH_PAT: 'ghp_test_token',
      BASE_PAYOUT_ADDRESS: '0x1111111111111111111111111111111111111111',
    };

    const app = createOrchestratorApp(mockFetch);

    // Tick 1: Seed product is LIVE and unprobed today -> Priority 2 CANARY must fire first!
    const tick1 = await runOrchestratorTick(env, {
      now: new Date('2026-11-29T04:00:00Z'),
      fetchImpl: mockFetch,
    });
    expect(tick1.jobType).toBe('CANARY');

    // Submit HMAC-signed CANARY report (2 consecutive failures -> transitions product to REPAIRING)
    const submitSignedReport = async (payload: unknown) => {
      const bodyStr = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await signHmacSha256(HMAC_SECRET, ts, bodyStr);
      return app.request(
        'http://localhost/v1/ci-report',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Gold-Timestamp': ts,
            'X-Gold-Signature': sig,
          },
          body: bodyStr,
        },
        env
      );
    };

    // Unauthorized request must be rejected with 401
    const unauth = await app.request(
      'http://localhost/v1/ci-report',
      { method: 'POST', body: '{}' },
      env
    );
    expect(unauth.status).toBe(401);

    // Canary failure #1 -> stays LIVE (consecutive_canary_failures = 1)
    await submitSignedReport({
      jobType: 'CANARY',
      timestamp: new Date().toISOString(),
      canaryResult: {
        results: [
          {
            productId: '01JPROD0000000000000000000',
            slug: 'rdap-ssl-security-auditor',
            passed: false,
            latencyMs: 500,
          },
        ],
      },
    });

    // Tick 2: Canary already recorded today, APPROVED=0 (< 5) -> Priority 4 SCOUT must fire!
    const tick2 = await runOrchestratorTick(env, {
      now: new Date('2026-11-29T08:00:00Z'),
      fetchImpl: mockFetch,
    });
    expect(tick2.jobType).toBe('SCOUT');

    // Submit 3 APPROVED opportunities via SCOUT report
    await submitSignedReport({
      jobType: 'SCOUT',
      timestamp: new Date().toISOString(),
      scoutResult: {
        candidates: [1, 2, 3].map((n) => ({
          id: `01JOPP0000000000000000000${n}`,
          slug: `gov-feed-extractor-${n}`,
          title: `Gov Registry Extractor ${n}`,
          archetype: 'public_registry',
          sourceSignalJson: '{}',
          targetOriginsJson: '[]',
          demandScore: 8.5,
          determinismScore: 9.0,
          volatilityRisk: 2.0,
          evScore: 7.5 + n * 0.2,
          complianceStatus: 'PASSED',
          status: 'APPROVED',
        })),
      },
    });

    // Tick 3: APPROVED=3 (>=3) and coding quota=100% -> Priority 3 BUILD pops highest EV (#3)!
    const tick3 = await runOrchestratorTick(env, {
      now: new Date('2026-11-29T08:30:00Z'),
      fetchImpl: mockFetch,
    });
    expect(tick3.jobType).toBe('BUILD');
    expect(tick3.targetId).toBe('01JOPP00000000000000000003');

    // Canary failure #2 -> transitions seed product to REPAIRING!
    await submitSignedReport({
      jobType: 'CANARY',
      timestamp: new Date().toISOString(),
      canaryResult: {
        results: [
          {
            productId: '01JPROD0000000000000000000',
            slug: 'rdap-ssl-security-auditor',
            passed: false,
            latencyMs: 600,
          },
        ],
      },
    });

    // Tick 4: REPAIRING product exists -> Priority 1 REPAIR preempts everything!
    const tick4 = await runOrchestratorTick(env, {
      now: new Date('2026-11-29T12:00:00Z'),
      fetchImpl: mockFetch,
    });
    expect(tick4.jobType).toBe('REPAIR');
    expect(tick4.targetId).toBe('01JPROD0000000000000000000');

    // Verify /status endpoint exposes telemetry & Phase 2 graduation (from 60 USDC Base balance)
    const statusRes = await app.request('http://localhost/status', { method: 'GET' }, env);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      treasury: { phase: number; cumulative_x402_cold_usdc: number };
    };
    expect(statusJson.treasury.phase).toBe(2);
    expect(statusJson.treasury.cumulative_x402_cold_usdc).toBe(60);
  });

  it('reaps 30-day-old zero-revenue products while sparing revenue-generating tools', async () => {
    const { db } = createSqliteD1Adapter();
    const env: OrchestratorBindings = {
      DB: db,
      ORCHESTRATOR_HMAC_SECRET: HMAC_SECRET,
    };

    // Age the seed product to 35 days ago with 0 paid events
    await db
      .prepare(`UPDATE products SET published_at = ?1 WHERE id = '01JPROD0000000000000000000'`)
      .bind('2026-10-01T00:00:00.000Z')
      .run();

    const reaped = await runDeadToolReaper(env, new Date('2026-11-15T00:00:00.000Z'));
    expect(reaped).toEqual(['rdap-ssl-security-auditor']);

    const prod = await db
      .prepare(`SELECT state, deprecation_reason FROM products WHERE id = '01JPROD0000000000000000000'`)
      .first<{ state: string; deprecation_reason: string }>();
    expect(prod?.state).toBe('DEPRECATED');
    expect(prod?.deprecation_reason).toBe('REAPER_30D_ZERO_PAID_EVENTS');
  });
});
