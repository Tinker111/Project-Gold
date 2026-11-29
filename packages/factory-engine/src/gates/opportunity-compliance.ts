import {
  CompetitorTelemetry,
  ComplianceStatus,
  OpportunityCandidate,
} from '../types.js';

const FORBIDDEN_DOMAIN_PATTERNS: RegExp[] = [
  /(^|\.)facebook\.com$/i,
  /(^|\.)instagram\.com$/i,
  /(^|\.)tiktok\.com$/i,
  /(^|\.)linkedin\.com$/i,
  /(^|\.)twitter\.com$/i,
  /(^|\.)x\.com$/i,
  /(^|\.)tinder\.com$/i,
  /(^|\.)bumble\.com$/i,
  /(^|\.)hinge\.co$/i,
  /(^|\.)whitepages\.com$/i,
  /(^|\.)truepeoplesearch\.com$/i,
  /(^|\.)fastpeoplesearch\.com$/i,
  /(^|\.)spokeo\.com$/i,
  /(^|\.)beenverified\.com$/i,
  /(^|\.)onlyfans\.com$/i,
];

const FORBIDDEN_TOPIC_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /\b(personal\s+profile|people\s*search|phonebook|residential\s+address|home\s+address|ssn|social\s+security|voter\s+file|doxx)/i,
    reason: 'BLOCKED_CONSUMER_PII_SURFACE',
  },
  {
    pattern:
      /\b(personal\s+email\s+scraper|phone\s+number\s+finder|lead\s+cell\s+phone|gmail\s+extractor)/i,
    reason: 'BLOCKED_PERSONAL_CONTACT_SCRAPING',
  },
  {
    pattern:
      /\b(dating\s+app|patient\s+portal|medical\s+record|hipaa|criminal\s+record|mugshot|arrest\s+record|background\s+check)/i,
    reason: 'BLOCKED_SENSITIVE_CATEGORY',
  },
  {
    pattern:
      /\b(login\s+wall|session\s+cookie|cookie\s+auth|bypass\s+paywall|paywall\s+remover|authenticated\s+session|oauth\s+token\s+scrape)/i,
    reason: 'BLOCKED_AUTHENTICATED_OR_GATED_SURFACE',
  },
  {
    pattern:
      /\b(captcha\s+solver|bypass\s+cloudflare|bypass\s+turnstile|anti-?bot\s+bypass|recaptcha\s+bypass|2captcha)/i,
    reason: 'BLOCKED_ANTIBOT_OR_CAPTCHA_BYPASS',
  },
  {
    pattern:
      /\b(drm\s+decrypt|video\s+downloader|youtube\s+mp3|spotify\s+ripper|pirated|torrent|full-?article\s+republish)/i,
    reason: 'BLOCKED_DRM_OR_COPYRIGHTED_MEDIA',
  },
  {
    pattern:
      /\b(online\s+casino|sports\s+betting\s+picks|gambling\s+bot|adult\s+tube|nsfw|porn|crypto\s+trading\s+signal|financial\s+trading\s+advice)/i,
    reason: 'BLOCKED_HIGH_RISK_REGULATED_VERTICAL',
  },
];

export interface PreScreenResult {
  complianceStatus: ComplianceStatus;
  reason?: string;
}

/**
 * Layer 1: Deterministic Opportunity Pre-Screen (03-Treasury-and-Guardrails.md Section 4).
 * Hard TypeScript filter that overrides any LLM judgment.
 */
export function screenOpportunityCompliance(
  candidate: Pick<
    OpportunityCandidate,
    'slug' | 'title' | 'description' | 'targetOrigins'
  >
): PreScreenResult {
  const combinedText = `${candidate.slug} ${candidate.title} ${candidate.description}`;

  for (const rule of FORBIDDEN_TOPIC_PATTERNS) {
    if (rule.pattern.test(combinedText)) {
      return { complianceStatus: 'BLOCKED', reason: rule.reason };
    }
  }

  for (const rawOrigin of candidate.targetOrigins) {
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return {
        complianceStatus: 'BLOCKED',
        reason: `INVALID_TARGET_ORIGIN_URL: ${rawOrigin}`,
      };
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        complianceStatus: 'BLOCKED',
        reason: `UNSUPPORTED_ORIGIN_PROTOCOL: ${parsed.protocol}`,
      };
    }

    const hostname = parsed.hostname.toLowerCase();
    for (const domainRegex of FORBIDDEN_DOMAIN_PATTERNS) {
      if (domainRegex.test(hostname)) {
        return {
          complianceStatus: 'BLOCKED',
          reason: `BLOCKED_TARGET_DOMAIN: ${hostname}`,
        };
      }
    }
  }

  return { complianceStatus: 'PASSED' };
}

/**
 * Computes Competitor_Weakness boost from Apify Store telemetry (02 Section 2.2):
 * Existing Actors with >200 monthly users, ratings <3.8/5.0, or modifiedAt >180 days ago
 * receive priority boost (clamped to [0, 10]).
 */
export function computeCompetitorWeaknessScore(
  baseScore: number,
  telemetry?: CompetitorTelemetry,
  now: Date = new Date()
): number {
  let score = baseScore;
  if (!telemetry) {
    return Math.max(0, Math.min(10, Number(score.toFixed(2))));
  }

  if (telemetry.monthlyUsers > 200) {
    score += 0.8;
  }
  if (
    typeof telemetry.averageRating === 'number' &&
    telemetry.averageRating > 0 &&
    telemetry.averageRating < 3.8
  ) {
    score += 1.0;
  }
  if (telemetry.lastModifiedIso) {
    const modifiedMs = Date.parse(telemetry.lastModifiedIso);
    if (Number.isFinite(modifiedMs)) {
      const ageDays = (now.getTime() - modifiedMs) / (1000 * 60 * 60 * 24);
      if (ageDays > 180) {
        score += 1.2;
      }
    }
  }

  return Math.max(0, Math.min(10, Number(score.toFixed(2))));
}

/**
 * Exact EV Scoring Formula (02-Dual-Channel-Monetization.md Section 2.2):
 * EV_Score = (Demand_Signal * 0.35) + (Competitor_Weakness * 0.25) + (Determinism * 0.25) - (DOM_Volatility * 0.15)
 */
export function computeOpportunityEvScore(
  candidate: Pick<
    OpportunityCandidate,
    | 'demandSignal'
    | 'competitorWeakness'
    | 'determinismScore'
    | 'volatilityRisk'
    | 'competitorTelemetry'
  >,
  now: Date = new Date()
): number {
  const effectiveWeakness = computeCompetitorWeaknessScore(
    candidate.competitorWeakness,
    candidate.competitorTelemetry,
    now
  );

  const raw =
    candidate.demandSignal * 0.35 +
    effectiveWeakness * 0.25 +
    candidate.determinismScore * 0.25 -
    candidate.volatilityRisk * 0.15;

  return Number(raw.toFixed(3));
}

export const EV_APPROVAL_THRESHOLD = 7.0;

export function shouldApproveOpportunity(
  complianceStatus: ComplianceStatus,
  evScore: number
): boolean {
  return complianceStatus === 'PASSED' && evScore >= EV_APPROVAL_THRESHOLD;
}
