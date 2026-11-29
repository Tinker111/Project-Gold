export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface ParsedRobotsTxt {
  groups: Map<string, RobotsRule[]>;
}

/**
 * RFC 9309 compliant robots.txt parser supporting User-agent groups, Allow/Disallow,
 * wildcard (*), and end-of-URL ($) anchors.
 */
export function parseRobotsTxt(rawText: string): ParsedRobotsTxt {
  const groups = new Map<string, RobotsRule[]>();
  const lines = rawText.split(/\r?\n/);

  let activeAgents: string[] = [];
  let sawDirectiveInCurrentGroup = false;

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/#.*$/, '').trim();
    if (!withoutComment) continue;

    const colonIdx = withoutComment.indexOf(':');
    if (colonIdx === -1) continue;

    const field = withoutComment.slice(0, colonIdx).trim().toLowerCase();
    const value = withoutComment.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (sawDirectiveInCurrentGroup) {
        activeAgents = [];
        sawDirectiveInCurrentGroup = false;
      }
      const ua = value.toLowerCase();
      if (ua) {
        activeAgents.push(ua);
        if (!groups.has(ua)) {
          groups.set(ua, []);
        }
      }
      continue;
    }

    if (field === 'allow' || field === 'disallow') {
      sawDirectiveInCurrentGroup = true;
      if (activeAgents.length === 0) {
        continue;
      }
      // Empty Disallow means allow everything
      if (field === 'disallow' && value === '') {
        continue;
      }
      for (const ua of activeAgents) {
        const list = groups.get(ua) ?? [];
        list.push({ allow: field === 'allow', pattern: value });
        groups.set(ua, list);
      }
    }
  }

  return { groups };
}

function robotsPatternMatches(pattern: string, targetPath: string): boolean {
  if (!pattern) return false;
  const anchoredEnd = pattern.endsWith('$');
  const rawBody = anchoredEnd ? pattern.slice(0, -1) : pattern;

  const escaped = rawBody
    .split('*')
    .map((segment) => segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');

  const regex = new RegExp(`^${escaped}${anchoredEnd ? '$' : ''}`);
  return regex.test(targetPath);
}

/**
 * Evaluates whether `targetPath` is allowed for `userAgent` (falling back to `*`),
 * applying RFC 9309 longest-matching-pattern precedence (with Allow winning ties).
 */
export function isPathAllowedByRobots(
  parsed: ParsedRobotsTxt,
  targetPath: string,
  userAgent = 'projectgoldbot'
): boolean {
  const normalizedPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  const uaKey = userAgent.toLowerCase();

  const applicableRules =
    parsed.groups.get(uaKey) ?? parsed.groups.get('*') ?? [];

  if (applicableRules.length === 0) {
    return true;
  }

  let bestMatch: RobotsRule | undefined;
  for (const rule of applicableRules) {
    if (!robotsPatternMatches(rule.pattern, normalizedPath)) {
      continue;
    }
    if (
      !bestMatch ||
      rule.pattern.length > bestMatch.pattern.length ||
      (rule.pattern.length === bestMatch.pattern.length && rule.allow)
    ) {
      bestMatch = rule;
    }
  }

  return bestMatch ? bestMatch.allow : true;
}

export interface RobotsCheckResult {
  allowed: boolean;
  blockedOrigins: Array<{ origin: string; path: string; reason: string }>;
}

/**
 * Layer 3a: Live robots.txt fetcher & path checker for target origins.
 */
export async function verifyOriginsRobotsTxt(
  origins: string[],
  samplePaths: string[] = ['/'],
  fetchImpl: typeof fetch = fetch
): Promise<RobotsCheckResult> {
  const blockedOrigins: Array<{ origin: string; path: string; reason: string }> = [];
  const pathsToTest = samplePaths.length > 0 ? samplePaths : ['/'];

  for (const rawOrigin of origins) {
    let base: URL;
    try {
      base = new URL(rawOrigin);
    } catch {
      blockedOrigins.push({
        origin: rawOrigin,
        path: '/',
        reason: 'INVALID_ORIGIN_URL',
      });
      continue;
    }

    const robotsUrl = new URL('/robots.txt', base.origin).toString();
    let res: Response;
    try {
      res = await fetchImpl(robotsUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'ProjectGoldBot/1.0 (+https://github.com/gold-utility-labs)',
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Unreachable robots.txt is treated as non-disallowing per RFC 9309 unless 401/403
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      // Check if it's an explicit anti-bot block on the root domain
      const text = await res.text().catch(() => '');
      const challenge = detectUpstreamBlockOrChallenge(res.status, text);
      if (challenge.blocked && challenge.reason !== 'HTTP_403_FORBIDDEN') {
        blockedOrigins.push({
          origin: base.origin,
          path: '/robots.txt',
          reason: challenge.reason ?? 'UPSTREAM_CHALLENGE_DETECTED',
        });
      }
      continue;
    }

    if (!res.ok) {
      continue;
    }

    const bodyText = await res.text();
    const parsed = parseRobotsTxt(bodyText);

    for (const testPath of pathsToTest) {
      if (!isPathAllowedByRobots(parsed, testPath, '*')) {
        blockedOrigins.push({
          origin: base.origin,
          path: testPath,
          reason: 'ROBOTS_TXT_DISALLOWED_FOR_WILDCARD',
        });
      }
    }
  }

  return {
    allowed: blockedOrigins.length === 0,
    blockedOrigins,
  };
}

/**
 * Detects CAPTCHA challenges, anti-bot interstitials, or login walls so the system
 * immediately aborts/deprecates without EVER attempting a bypass.
 */
export function detectUpstreamBlockOrChallenge(
  httpStatus: number,
  bodySample: string
): { blocked: boolean; reason?: string } {
  const sample = bodySample.slice(0, 16_384);

  if (
    /cf-turnstile|challenges\.cloudflare\.com|Just a moment\.\.\.|Attention Required! \| Cloudflare/i.test(
      sample
    )
  ) {
    return { blocked: true, reason: 'CLOUDFLARE_CHALLENGE_WALL' };
  }

  if (/g-recaptcha|www\.google\.com\/recaptcha|h-captcha|hcaptcha\.com\/1\/api/i.test(sample)) {
    return { blocked: true, reason: 'CAPTCHA_GATE_DETECTED' };
  }

  if (httpStatus === 401 || httpStatus === 407) {
    return { blocked: true, reason: `HTTP_${httpStatus}_AUTH_REQUIRED` };
  }

  if (httpStatus === 403) {
    return { blocked: true, reason: 'HTTP_403_FORBIDDEN' };
  }

  return { blocked: false };
}

const SSN_REGEX = /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/;
const PERSONAL_EMAIL_REGEX =
  /\b[A-Za-z0-9._%+-]+@(?:gmail\.com|googlemail\.com|yahoo\.com|ymail\.com|icloud\.com|me\.com|outlook\.com|hotmail\.com|live\.com|msn\.com|aol\.com|proton\.me|protonmail\.com)\b/i;
const CREDIT_CARD_CANDIDATE_REGEX = /\b(?:\d[ -]*?){13,19}\b/g;

function passesLuhnCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  // Require known major IIN prefixes (Visa 4, MC 51-55/2221-2720, Amex 34/37, Discover 6011/65)
  if (!/^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5))/.test(digits)) {
    return false;
  }
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum > 0 && sum % 10 === 0;
}

export interface PiiScanResult {
  clean: boolean;
  findings: Array<{ recordIndex: number; kind: 'SSN' | 'PERSONAL_EMAIL' | 'CREDIT_CARD' }>;
}

/**
 * Layer 3b: Runtime Output PII Scrubber (03-Treasury-and-Guardrails.md Section 4).
 * Scans output records for consumer SSNs, Luhn-valid payment cards, and personal email domains.
 */
export function scanOutputForPii(records: unknown[]): PiiScanResult {
  const findings: Array<{
    recordIndex: number;
    kind: 'SSN' | 'PERSONAL_EMAIL' | 'CREDIT_CARD';
  }> = [];

  for (let idx = 0; idx < records.length; idx++) {
    const serialized = JSON.stringify(records[idx] ?? '');

    if (SSN_REGEX.test(serialized)) {
      findings.push({ recordIndex: idx, kind: 'SSN' });
    }

    if (PERSONAL_EMAIL_REGEX.test(serialized)) {
      findings.push({ recordIndex: idx, kind: 'PERSONAL_EMAIL' });
    }

    const cardMatches = serialized.match(CREDIT_CARD_CANDIDATE_REGEX) ?? [];
    for (const rawMatch of cardMatches) {
      const digitsOnly = rawMatch.replace(/\D/g, '');
      if (passesLuhnCheck(digitsOnly)) {
        findings.push({ recordIndex: idx, kind: 'CREDIT_CARD' });
        break;
      }
    }
  }

  return {
    clean: findings.length === 0,
    findings,
  };
}

/**
 * Sanitizes upstream HTML/JSON samples before passing into SREMaintainerAgent
 * so embedded prose prompt injections cannot hijack the repair prompt (03 Section 5).
 */
export function sanitizeUpstreamSampleForRepair(rawBody: string, maxChars = 4_000): string {
  // Strip script/style/comment contents and collapse long free-text prose nodes while keeping DOM tags & keys
  const withoutScripts = rawBody
    .replace(/<script[\s\S]*?<\/script>/gi, '<script/>')
    .replace(/<style[\s\S]*?<\/style>/gi, '<style/>')
    .replace(/<!--[\s\S]*?-->/g, '');

  const collapsedText = withoutScripts.replace(/>([^<]{80,})</g, (_m, inner: string) => {
    const safePrefix = inner.replace(/\s+/g, ' ').trim().slice(0, 40);
    return `>${safePrefix}...[TRUNCATED_TEXT]<`;
  });

  return collapsedText.slice(0, maxChars);
}
