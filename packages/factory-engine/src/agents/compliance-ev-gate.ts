import { ulid } from 'ulid';
import {
   computeOpportunityEvScore,
  screenOpportunityCompliance,
  shouldApproveOpportunity,
} from '../gates/opportunity-compliance.js';
import { verifyOriginsRobotsTxt } from '../gates/runtime-scrubber.js';
import {
  CallBoundedLLMOptions,
  QuotaStateMap,
  callBoundedLLM,
} from '../llm/free-router.js';
import { COMPLIANCE_RUBRIC_SYSTEM_PROMPT } from '../prompts.js';
import { OpportunityCandidate, ScoredOpportunity } from '../types.js';

export interface ComplianceGateOptions extends CallBoundedLLMOptions {
  enableOptionalLlmRubric?: boolean;
}

/**
 * 2. ComplianceAndEVGate (01-Zero-Cost-Architecture.md Section 5):
 * Zero-LLM deterministic Layer 1 filter + live robots.txt probe + optional 1 Flash rubric call.
 * Hard TypeScript filter ALWAYS overrides LLM.
 */
export async function runComplianceAndEVGate(
  candidates: OpportunityCandidate[],
  quotaState: QuotaStateMap,
  options: ComplianceGateOptions = {}
): Promise<ScoredOpportunity[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const results: ScoredOpportunity[] = [];
  let flashRubricUsed = false;

  for (const candidate of candidates) {
    const id = ulid();
    const evScore = computeOpportunityEvScore(candidate);

    // Step 1: Hard Deterministic Pre-Screen (overrides everything)
    const preScreen = screenOpportunityCompliance(candidate);
    if (preScreen.complianceStatus === 'BLOCKED') {
      results.push({
        ...candidate,
        id,
        evScore,
        complianceStatus: 'BLOCKED',
        complianceReason: preScreen.reason,
        status: 'REJECTED',
      });
      continue;
    }

    // Step 2: Live robots.txt verification on all target origins
    if (candidate.targetOrigins.length > 0) {
      const robotsCheck = await verifyOriginsRobotsTxt(
        candidate.targetOrigins,
        candidate.targetSamplePaths,
        fetchImpl
      );
      if (!robotsCheck.allowed) {
        const firstBlock = robotsCheck.blockedOrigins[0]!;
        results.push({
          ...candidate,
          id,
          evScore,
          complianceStatus: 'BLOCKED',
          complianceReason: `${firstBlock.reason}: ${firstBlock.origin}${firstBlock.path}`,
          status: 'REJECTED',
        });
        continue;
      }
    }

    // Step 3: Optional single Flash rubric call (strictly max 1 call across batch per spec)
    let complianceStatus: 'PASSED' | 'BLOCKED' = 'PASSED';
    let complianceReason: string | undefined;

    if (options.enableOptionalLlmRubric && !flashRubricUsed && evScore >= 7.0) {
      flashRubricUsed = true;
      try {
        const rubricRes = await callBoundedLLM(
          'fast',
          [
            { role: 'system', content: COMPLIANCE_RUBRIC_SYSTEM_PROMPT },
            {
              role: 'user',
              content: JSON.stringify({
                slug: candidate.slug,
                title: candidate.title,
                description: candidate.description,
                targetOrigins: candidate.targetOrigins,
              }),
            },
          ],
          quotaState,
          options
        );
        const match = rubricRes.content.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]) as {
            approved?: boolean;
            reason?: string;
          };
          if (parsed.approved === false) {
            complianceStatus = 'BLOCKED';
            complianceReason = parsed.reason ?? 'BLOCKED_BY_FLASH_COMPLIANCE_RUBRIC';
          }
        }
      } catch {
        // Non-blocking if LLM pool is resting; deterministic Layer 1 + robots.txt already passed
      }
    }

    const approved = shouldApproveOpportunity(complianceStatus, evScore);
    results.push({
      ...candidate,
      id,
      evScore,
      complianceStatus,
      complianceReason:
        complianceReason ??
        (!approved && complianceStatus === 'PASSED'
          ? `EV_SCORE_BELOW_THRESHOLD (${evScore} < 7.0)`
          : undefined),
      status: approved ? 'APPROVED' : 'REJECTED',
    });
  }

  return results;
}
