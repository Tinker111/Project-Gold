import {
  AuditorInput,
  AuditorOutputItem,
  InputSchema,
  OutputItemSchema,
} from './schema.js';

const REQUEST_TIMEOUT_MS = 6_000;
const USER_AGENT = 'ProjectGold-RDAP-Security-Auditor/0.1 (+https://github.com/gold-utility-labs)';

// Polite per-origin rate-limiting tracker (<= 1 req/s on repeated calls to identical origin)
const originLastCallMs = new Map<string, number>();

async function politeFetch(
  url: string,
  init: RequestInit = {},
  minIntervalMs = 250
): Promise<Response> {
  const origin = new URL(url).origin;
  const now = Date.now();
  const prev = originLastCallMs.get(origin) ?? 0;
  const waitMs = prev + minIntervalMs - now;
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  originLastCallMs.set(origin, Date.now());

  return fetch(url, {
    ...init,
    headers: {
      'User-Agent': USER_AGENT,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

interface RdapResponseJson {
  handle?: string;
  status?: string[];
  events?: Array<{ eventAction?: string; eventDate?: string }>;
  nameservers?: Array<{ ldhName?: string }>;
  secureDNS?: { delegationSigned?: boolean };
  entities?: Array<{
    roles?: string[];
    vcardArray?: [string, Array<[string, Record<string, unknown>, string, unknown]>];
  }>;
}

function extractRegistrarName(entities: RdapResponseJson['entities']): string | null {
  if (!Array.isArray(entities)) return null;
  for (const entity of entities) {
    if (!entity.roles?.includes('registrar')) continue;
    const vcardRows = entity.vcardArray?.[1];
    if (!Array.isArray(vcardRows)) continue;
    for (const row of vcardRows) {
      // Only extract organization/formatted corporate registrar name — NEVER email/tel PII
      if ((row[0] === 'fn' || row[0] === 'org') && typeof row[3] === 'string' && row[3].trim()) {
        return row[3].trim();
      }
    }
  }
  return null;
}

async function fetchRdapSummary(domain: string): Promise<AuditorOutputItem['rdap']> {
  try {
    const res = await politeFetch(
      `https://rdap.org/domain/${encodeURIComponent(domain)}`,
      { headers: { Accept: 'application/rdap+json, application/json' } },
      350
    );
    if (!res.ok) {
      return {
        found: false,
        handle: null,
        registrar: null,
        status: [],
        createdAt: null,
        expiresAt: null,
        lastChangedAt: null,
        nameservers: [],
        dnssecSigned: null,
      };
    }

    const data = (await res.json()) as RdapResponseJson;
    const events = data.events ?? [];
    const findEvent = (action: string): string | null =>
      events.find((e) => e.eventAction?.toLowerCase() === action)?.eventDate ?? null;

    const nameservers = (data.nameservers ?? [])
      .map((ns) => ns.ldhName?.toLowerCase() ?? '')
      .filter(Boolean);

    return {
      found: true,
      handle: data.handle ?? null,
      registrar: extractRegistrarName(data.entities),
      status: Array.isArray(data.status) ? data.status : [],
      createdAt: findEvent('registration'),
      expiresAt: findEvent('expiration'),
      lastChangedAt: findEvent('last changed') ?? findEvent('last update of rdap database'),
      nameservers,
      dnssecSigned:
        typeof data.secureDNS?.delegationSigned === 'boolean'
          ? data.secureDNS.delegationSigned
          : null,
    };
  } catch {
    return {
      found: false,
      handle: null,
      registrar: null,
      status: [],
      createdAt: null,
      expiresAt: null,
      lastChangedAt: null,
      nameservers: [],
      dnssecSigned: null,
    };
  }
}

interface DohAnswer {
  type?: number;
  data?: string;
}

async function queryDoh(name: string, recordType: 'A' | 'AAAA' | 'MX' | 'TXT'): Promise<string[]> {
  try {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${recordType}`;
    const res = await politeFetch(url, { headers: { Accept: 'application/dns-json' } }, 100);
    if (!res.ok) return [];
    const json = (await res.json()) as { Answer?: DohAnswer[] };
    return (json.Answer ?? [])
      .map((a) => (a.data ?? '').replace(/^"|"$/g, '').trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function fetchDnsSummary(
  domain: string,
  includeDns: boolean
): Promise<AuditorOutputItem['dns']> {
  if (!includeDns) {
    return {
      aRecords: [],
      aaaaRecords: [],
      mxRecords: [],
      hasSpf: false,
      hasDmarc: false,
    };
  }

  const [aRecords, aaaaRecords, mxRecords, txtRecords, dmarcRecords] = await Promise.all([
    queryDoh(domain, 'A'),
    queryDoh(domain, 'AAAA'),
    queryDoh(domain, 'MX'),
    queryDoh(domain, 'TXT'),
    queryDoh(`_dmarc.${domain}`, 'TXT'),
  ]);

  const hasSpf = txtRecords.some((txt) => txt.toLowerCase().includes('v=spf1'));
  const hasDmarc = dmarcRecords.some((txt) => txt.toLowerCase().includes('v=dmarc1'));

  return {
    aRecords,
    aaaaRecords,
    mxRecords,
    hasSpf,
    hasDmarc,
  };
}

async function inspectHttpsAndSecurityHeaders(
  domain: string,
  checkSecurityTxt: boolean
): Promise<AuditorOutputItem['httpsAndHeaders']> {
  let reachable = false;
  let finalUrl: string | null = null;
  let statusCode: number | null = null;
  let headers: Headers | null = null;

  try {
    const res = await politeFetch(`https://${domain}/`, {
      method: 'GET',
      redirect: 'follow',
    });
    reachable = true;
    finalUrl = res.url || `https://${domain}/`;
    statusCode = res.status;
    headers = res.headers;
    // Cancel body stream immediately since only headers/TLS reachability are needed
    await res.body?.cancel().catch(() => undefined);
  } catch {
    reachable = false;
  }

  let securityTxtPresent = false;
  if (reachable && checkSecurityTxt) {
    try {
      const secRes = await politeFetch(`https://${domain}/.well-known/security.txt`, {
        method: 'GET',
        redirect: 'follow',
      });
      if (secRes.ok) {
        const sample = (await secRes.text()).slice(0, 2_000);
        securityTxtPresent = /Contact:/i.test(sample);
      } else {
        await secRes.body?.cancel().catch(() => undefined);
      }
    } catch {
      securityTxtPresent = false;
    }
  }

  const getHeader = (name: string): string | null => headers?.get(name) ?? null;

  return {
    reachable,
    finalUrl,
    statusCode,
    hsts: getHeader('strict-transport-security'),
    contentSecurityPolicy: getHeader('content-security-policy'),
    xFrameOptions: getHeader('x-frame-options'),
    xContentTypeOptions: getHeader('x-content-type-options'),
    referrerPolicy: getHeader('referrer-policy'),
    permissionsPolicy: getHeader('permissions-policy'),
    serverBanner: getHeader('server'),
    securityTxtPresent,
  };
}

function scoreDomainPosture(
  rdap: AuditorOutputItem['rdap'],
  dns: AuditorOutputItem['dns'],
  httpsInfo: AuditorOutputItem['httpsAndHeaders'],
  includeDns: boolean
): {
  securityScore: number;
  securityGrade: AuditorOutputItem['securityGrade'];
  findings: AuditorOutputItem['findings'];
} {
  let score = 0;
  const findings: AuditorOutputItem['findings'] = [];

  if (httpsInfo.reachable) {
    score += 30;
  } else {
    findings.push({
      severity: 'HIGH',
      code: 'HTTPS_UNREACHABLE',
      message: 'Domain failed HTTPS TLS connection or timed out within 6s.',
    });
  }

  if (httpsInfo.hsts) {
    score += 18;
  } else {
    findings.push({
      severity: 'MEDIUM',
      code: 'MISSING_HSTS',
      message: 'Strict-Transport-Security header is missing.',
    });
  }

  if (httpsInfo.contentSecurityPolicy) {
    score += 14;
  } else {
    findings.push({
      severity: 'LOW',
      code: 'MISSING_CSP',
      message: 'Content-Security-Policy header is not set on root response.',
    });
  }

  if (httpsInfo.xContentTypeOptions?.toLowerCase().includes('nosniff')) {
    score += 8;
  } else {
    findings.push({
      severity: 'LOW',
      code: 'MISSING_X_CONTENT_TYPE_OPTIONS',
      message: 'X-Content-Type-Options: nosniff is missing.',
    });
  }

  if (
    httpsInfo.xFrameOptions ||
    httpsInfo.contentSecurityPolicy?.toLowerCase().includes('frame-ancestors')
  ) {
    score += 6;
  } else {
    findings.push({
      severity: 'LOW',
      code: 'MISSING_CLICKJACKING_GUARD',
      message: 'Neither X-Frame-Options nor CSP frame-ancestors was detected.',
    });
  }

  if (httpsInfo.securityTxtPresent) {
    score += 4;
  } else {
    findings.push({
      severity: 'INFO',
      code: 'NO_SECURITY_TXT',
      message: 'No RFC 9116 /.well-known/security.txt disclosure policy found.',
    });
  }

  if (rdap.found) {
    score += 6;
    if (rdap.dnssecSigned === true) {
      score += 4;
    } else if (rdap.dnssecSigned === false) {
      findings.push({
        severity: 'INFO',
        code: 'DNSSEC_UNSIGNED',
        message: 'Domain delegation is not DNSSEC-signed.',
      });
    }
  }

  if (includeDns) {
    if (dns.hasSpf) {
      score += 5;
    } else {
      findings.push({
        severity: 'MEDIUM',
        code: 'MISSING_SPF_RECORD',
        message: 'No v=spf1 TXT policy detected on apex domain.',
      });
    }

    if (dns.hasDmarc) {
      score += 5;
    } else {
      findings.push({
        severity: 'MEDIUM',
        code: 'MISSING_DMARC_RECORD',
        message: 'No v=DMARC1 TXT policy detected at _dmarc subdomain.',
      });
    }
  } else {
    score += 10;
  }

  const clamped = Math.max(0, Math.min(100, score));
  let grade: AuditorOutputItem['securityGrade'] = 'F';
  if (clamped >= 90) grade = 'A+';
  else if (clamped >= 80) grade = 'A';
  else if (clamped >= 68) grade = 'B';
  else if (clamped >= 55) grade = 'C';
  else if (clamped >= 40) grade = 'D';

  return { securityScore: clamped, securityGrade: grade, findings };
}

/**
 * Pure async shared-core execution entry point used identically by:
 * 1. Apify Store PPE Actor (`apify-actor/src/main.ts`)
 * 2. Cloudflare Multi-Tool Edge Gateway (`POST /tools/rdap-ssl-security-auditor/run` & `/mcp`)
 */
export async function executeCore(rawInput: Partial<AuditorInput> = {}): Promise<AuditorOutputItem[]> {
  const input = InputSchema.parse(rawInput);
  const results: AuditorOutputItem[] = [];

  for (const domain of input.domains) {
    const startedMs = Date.now();
    const [rdap, dns, httpsAndHeaders] = await Promise.all([
      fetchRdapSummary(domain),
      fetchDnsSummary(domain, input.includeDns),
      inspectHttpsAndSecurityHeaders(domain, input.checkSecurityTxt),
    ]);

    const { securityScore, securityGrade, findings } = scoreDomainPosture(
      rdap,
      dns,
      httpsAndHeaders,
      input.includeDns
    );

    const record: AuditorOutputItem = OutputItemSchema.parse({
      domain,
      rdap,
      dns,
      httpsAndHeaders,
      securityScore,
      securityGrade,
      findings,
      latencyMs: Date.now() - startedMs,
      auditedAt: new Date().toISOString(),
    });

    results.push(record);
  }

  return results;
}
