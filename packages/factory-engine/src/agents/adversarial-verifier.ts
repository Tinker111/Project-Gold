import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { z } from 'zod';
import {
  scanOutputForPii,
  verifyOriginsRobotsTxt,
} from '../gates/runtime-scrubber.js';
import { scanProductDirectory } from '../gates/static-code-gate.js';

const execFileAsync = promisify(execFile);

export const ADVERSARIAL_SMOKE_TIMEOUT_MS = 8_000;

export interface AdversarialVerificationResult {
  passed: boolean;
  stageFailed?:
    | 'STATIC_AST_GATE'
    | 'ROBOTS_TXT_GATE'
    | 'TYPESCRIPT_COMPILE'
    | 'VITEST_SUITE'
    | 'LIVE_SMOKE_EXECUTION'
    | 'ZOD_OUTPUT_SCHEMA'
    | 'PII_SCRUBBER';
  latencyMs: number;
  recordCount: number;
  accessRestricted?: boolean;
  errorSummary?: string;
}

export interface AdversarialVerifierOptions {
  targetOrigins?: string[];
  samplePaths?: string[];
  runCliSubprocesses?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * 4. AdversarialVerifier (01-Zero-Cost-Architecture.md Section 5):
 * Zero-LLM deterministic gatekeeper. Rejects mocked fetch, forbidden deps/cookies,
 * compilation errors, empty output arrays, latency > 8,000ms, missing Zod validation,
 * robots.txt disallowances, or unredacted personal PII.
 */
export async function runAdversarialVerifier(
  productDir: string,
  options: AdversarialVerifierOptions = {}
): Promise<AdversarialVerificationResult> {
  const absProductDir = path.resolve(productDir);
  const runCliSubprocesses = options.runCliSubprocesses ?? true;

  // 1. Layer 2: Static AST & Dependency Scanner
  const astScan = scanProductDirectory(absProductDir);
  if (!astScan.passed) {
    const summary = astScan.violations
      .map((v) => `[${v.rule}] ${v.file}: ${v.detail}`)
      .join('; ');
    return {
      passed: false,
      stageFailed: 'STATIC_AST_GATE',
      latencyMs: 0,
      recordCount: 0,
      errorSummary: summary,
    };
  }

  // 2. Layer 3a: Live robots.txt verification for any external origins
  if (options.targetOrigins && options.targetOrigins.length > 0) {
    const robots = await verifyOriginsRobotsTxt(
      options.targetOrigins,
      options.samplePaths ?? ['/'],
      options.fetchImpl ?? fetch
    );
    if (!robots.allowed) {
      const b = robots.blockedOrigins[0]!;
      return {
        passed: false,
        stageFailed: 'ROBOTS_TXT_GATE',
        latencyMs: 0,
        recordCount: 0,
        accessRestricted: true,
        errorSummary: `${b.reason}: ${b.origin}${b.path}`,
      };
    }
  }

  // 3. TypeScript Compilation Gate & Vitest Suite
  if (runCliSubprocesses) {
    try {
      await execFileAsync('pnpm', ['exec', 'tsc', '--noEmit'], {
        cwd: absProductDir,
        timeout: 30_000,
      });
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message: string };
      return {
        passed: false,
        stageFailed: 'TYPESCRIPT_COMPILE',
        latencyMs: 0,
        recordCount: 0,
        errorSummary: (execErr.stdout || execErr.stderr || execErr.message).slice(0, 800),
      };
    }

    try {
      await execFileAsync('pnpm', ['exec', 'vitest', 'run'], {
        cwd: absProductDir,
        timeout: 30_000,
      });
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message: string };
      return {
        passed: false,
        stageFailed: 'VITEST_SUITE',
        latencyMs: 0,
        recordCount: 0,
        errorSummary: (execErr.stdout || execErr.stderr || execErr.message).slice(0, 800),
      };
    }
  }

  // 4. Direct Live Smoke Execution under hard 8,000ms wall-clock timeout
  const cacheBust = `?v=${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const schemaUrl = pathToFileURL(path.join(absProductDir, 'core/schema.ts')).href + cacheBust;
  const executeUrl = pathToFileURL(path.join(absProductDir, 'core/execute.ts')).href + cacheBust;

  let schemaMod: {
    InputSchema?: z.ZodTypeAny;
    OutputItemSchema?: z.ZodTypeAny;
  };
  let executeMod: {
    executeCore?: (input: unknown) => Promise<unknown[]>;
  };

  try {
    schemaMod = (await import(schemaUrl)) as typeof schemaMod;
    executeMod = (await import(executeUrl)) as typeof executeMod;
  } catch (err) {
    return {
      passed: false,
      stageFailed: 'LIVE_SMOKE_EXECUTION',
      latencyMs: 0,
      recordCount: 0,
      errorSummary: `Dynamic module import failed: ${(err as Error).message}`,
    };
  }

  if (!schemaMod.InputSchema || !schemaMod.OutputItemSchema || !executeMod.executeCore) {
    return {
      passed: false,
      stageFailed: 'ZOD_OUTPUT_SCHEMA',
      latencyMs: 0,
      recordCount: 0,
      errorSummary:
        'core/schema.ts must export InputSchema + OutputItemSchema and core/execute.ts must export executeCore.',
    };
  }

  const startMs = Date.now();
  let items: unknown[];
  try {
    const defaultTrialInput = schemaMod.InputSchema.parse({});
    items = await Promise.race([
      executeMod.executeCore(defaultTrialInput),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`SMOKE_TIMEOUT_EXCEEDED_${ADVERSARIAL_SMOKE_TIMEOUT_MS}MS`)),
          ADVERSARIAL_SMOKE_TIMEOUT_MS
        )
      ),
    ]);
  } catch (err) {
    const elapsed = Date.now() - startMs;
    const message = (err as Error).message;
    const restricted =
      /401|403|CAPTCHA|CHALLENGE|ROBOTS/i.test(message);
    return {
      passed: false,
      stageFailed: 'LIVE_SMOKE_EXECUTION',
      latencyMs: elapsed,
      recordCount: 0,
      accessRestricted: restricted,
      errorSummary: message,
    };
  }

  const latencyMs = Date.now() - startMs;
  if (!Array.isArray(items) || items.length === 0) {
    return {
      passed: false,
      stageFailed: 'LIVE_SMOKE_EXECUTION',
      latencyMs,
      recordCount: 0,
      errorSummary: 'Live smoke test returned empty array; >= 1 real record required.',
    };
  }

  // 5. Strict Zod OutputItemSchema validation across every returned item
  try {
    for (const item of items) {
      schemaMod.OutputItemSchema.parse(item);
    }
  } catch (err) {
    return {
      passed: false,
      stageFailed: 'ZOD_OUTPUT_SCHEMA',
      latencyMs,
      recordCount: items.length,
      errorSummary: `OutputItemSchema validation failed: ${(err as Error).message}`,
    };
  }

  // 6. Layer 3b: Runtime Output PII Scrubber
  const piiScan = scanOutputForPii(items);
  if (!piiScan.clean) {
    return {
      passed: false,
      stageFailed: 'PII_SCRUBBER',
      latencyMs,
      recordCount: items.length,
      errorSummary: `Unredacted personal PII detected in output: ${JSON.stringify(piiScan.findings)}`,
    };
  }

  return {
    passed: true,
    latencyMs,
    recordCount: items.length,
  };
}
