import fs from 'node:fs';
import path from 'node:path';
import {
  detectUpstreamBlockOrChallenge,
  sanitizeUpstreamSampleForRepair,
  verifyOriginsRobotsTxt,
} from '../gates/runtime-scrubber.js';
import {
  CallBoundedLLMOptions,
  QuotaStateMap,
  callBoundedLLM,
} from '../llm/free-router.js';
import { SRE_REPAIR_SYSTEM_PROMPT } from '../prompts.js';
import {
  AdversarialVerificationResult,
  runAdversarialVerifier,
} from './adversarial-verifier.js';
import { resolveSafeProductPath } from './core-builder-agent.js';

export const MAX_SRE_REPAIR_CYCLES = 2;

export interface SreRepairRequest {
  repoRoot: string;
  slug: string;
  targetOrigins: string[];
  failingErrorStack: string;
}

export interface SreRepairOutcome {
  action: 'REPAIRED' | 'FAILED_ATTEMPT' | 'DEPRECATE';
  cyclesUsed: number;
  reason?: string;
  verification?: AdversarialVerificationResult;
}

export interface SreRepairOptions extends CallBoundedLLMOptions {
  runCliSubprocessesInVerifier?: boolean;
}

/**
 * 6. SREMaintainerAgent (01-Zero-Cost-Architecture.md Section 5 & 03 Section 5):
 * Repairs LIVE tools when daily canary fails 2x due to upstream HTML/JSON drift.
 * - Immediately returns DEPRECATE (zero bypass!) if upstream added CAPTCHA, 401/403 block, or robots.txt disallow.
 * - Sanitizes upstream samples against prompt injection.
 * - Preserves core/schema.ts backward compatibility by editing ONLY core/execute.ts (max 2 cycles).
 */
export async function runSreMaintainerAgent(
  req: SreRepairRequest,
  quotaState: QuotaStateMap,
  options: SreRepairOptions = {}
): Promise<SreRepairOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;

  // 1. Pre-check robots.txt & live upstream status before spending any LLM tokens
  if (req.targetOrigins.length > 0) {
    const robots = await verifyOriginsRobotsTxt(req.targetOrigins, ['/'], fetchImpl);
    if (!robots.allowed) {
      return {
        action: 'DEPRECATE',
        cyclesUsed: 0,
        reason: `UPSTREAM_ROBOTS_DISALLOWED: ${robots.blockedOrigins[0]?.origin}`,
      };
    }
  }

  let sanitizedSample = '';
  for (const origin of req.targetOrigins.slice(0, 2)) {
    try {
      const res = await fetchImpl(origin, {
        headers: { 'User-Agent': 'ProjectGoldCanary/1.0' },
        signal: AbortSignal.timeout(6_000),
      });
      const rawBody = await res.text();
      const blockCheck = detectUpstreamBlockOrChallenge(res.status, rawBody);
      if (blockCheck.blocked) {
        return {
          action: 'DEPRECATE',
          cyclesUsed: 0,
          reason: `UPSTREAM_ACCESS_RESTRICTED: ${blockCheck.reason} on ${origin}`,
        };
      }
      sanitizedSample += `\n--- Origin ${origin} (HTTP ${res.status}) ---\n${sanitizeUpstreamSampleForRepair(rawBody, 2_500)}`;
    } catch (err) {
      sanitizedSample += `\n--- Origin ${origin} network error: ${(err as Error).message} ---`;
    }
  }

  const schemaPath = resolveSafeProductPath(req.repoRoot, req.slug, 'core/schema.ts');
  const executePath = resolveSafeProductPath(req.repoRoot, req.slug, 'core/execute.ts');
  const productDir = resolveSafeProductPath(req.repoRoot, req.slug, '.');

  const schemaCode = fs.readFileSync(schemaPath, 'utf8');
  const originalExecuteCode = fs.readFileSync(executePath, 'utf8');
  let currentExecuteCode = originalExecuteCode;
  let lastError = req.failingErrorStack;
  let cyclesUsed = 0;

  while (cyclesUsed < MAX_SRE_REPAIR_CYCLES) {
    cyclesUsed++;
    const llmRes = await callBoundedLLM(
      'coding',
      [
        { role: 'system', content: SRE_REPAIR_SYSTEM_PROMPT },
        {
          role: 'user',
          content: JSON.stringify(
            {
              slug: req.slug,
              lockedSchemaTs: schemaCode,
              currentExecuteTs: currentExecuteCode,
              failingErrorStack: lastError.slice(0, 1_500),
              sanitizedUpstreamSample: sanitizedSample.slice(0, 5_000),
            },
            null,
            2
          ),
        },
      ],
      quotaState,
      options
    );

    const fenced = llmRes.content.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonCandidate = fenced ? fenced[1]!.trim() : llmRes.content.trim();
    const start = jsonCandidate.indexOf('{');
    const end = jsonCandidate.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      lastError = 'SRE response was not valid JSON object.';
      continue;
    }

    let parsed: { action?: string; reason?: string; executeTs?: string };
    try {
      parsed = JSON.parse(jsonCandidate.slice(start, end + 1)) as typeof parsed;
    } catch (err) {
      lastError = `JSON parse error: ${(err as Error).message}`;
      continue;
    }

    if (parsed.action === 'DEPRECATE') {
      fs.writeFileSync(executePath, originalExecuteCode, 'utf8');
      return {
        action: 'DEPRECATE',
        cyclesUsed,
        reason: parsed.reason ?? 'UPSTREAM_ACCESS_RESTRICTED',
      };
    }

    if (typeof parsed.executeTs !== 'string' || parsed.executeTs.length < 40) {
      lastError = 'Missing patched executeTs field in repair response.';
      continue;
    }

    fs.writeFileSync(executePath, parsed.executeTs, 'utf8');
    currentExecuteCode = parsed.executeTs;

    const verification = await runAdversarialVerifier(productDir, {
      targetOrigins: req.targetOrigins,
      runCliSubprocesses: options.runCliSubprocessesInVerifier ?? true,
      fetchImpl,
    });

    if (verification.passed) {
      return {
        action: 'REPAIRED',
        cyclesUsed,
        verification,
      };
    }

    if (verification.accessRestricted) {
      fs.writeFileSync(executePath, originalExecuteCode, 'utf8');
      return {
        action: 'DEPRECATE',
        cyclesUsed,
        reason: verification.errorSummary ?? 'UPSTREAM_ACCESS_RESTRICTED',
      };
    }

    lastError = verification.errorSummary ?? 'Verification failed after patch.';
  }

  // Restore original execute.ts if repair attempts failed
  fs.writeFileSync(executePath, originalExecuteCode, 'utf8');
  return {
    action: 'FAILED_ATTEMPT',
    cyclesUsed,
    reason: lastError,
  };
}
