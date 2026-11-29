import { z } from 'zod';

function normalizeDomainInput(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const withoutProto = trimmed.replace(/^https?:\/\//, '');
  const hostOnly = withoutProto.split('/')[0]?.split(':')[0] ?? '';
  return hostOnly.replace(/^www\./, '');
}

export const DomainNameSchema = z
  .string()
  .min(3)
  .max(253)
  .transform(normalizeDomainInput)
  .refine(
    (d) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z]{2,63})+$/.test(d),
    'Must be a valid registered domain name (e.g., "cloudflare.com")'
  );

export const InputSchema = z.object({
  domains: z
    .array(DomainNameSchema)
    .min(1)
    .max(20)
    .default(['cloudflare.com', 'example.com']),
  includeDns: z.boolean().default(true),
  checkSecurityTxt: z.boolean().default(true),
});

export type AuditorInput = z.infer<typeof InputSchema>;

export const FindingSchema = z.object({
  severity: z.enum(['INFO', 'LOW', 'MEDIUM', 'HIGH']),
  code: z.string(),
  message: z.string(),
});

export const OutputItemSchema = z.object({
  domain: z.string(),
  rdap: z.object({
    found: z.boolean(),
    handle: z.string().nullable(),
    registrar: z.string().nullable(),
    status: z.array(z.string()),
    createdAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    lastChangedAt: z.string().nullable(),
    nameservers: z.array(z.string()),
    dnssecSigned: z.boolean().nullable(),
  }),
  dns: z.object({
    aRecords: z.array(z.string()),
    aaaaRecords: z.array(z.string()),
    mxRecords: z.array(z.string()),
    hasSpf: z.boolean(),
    hasDmarc: z.boolean(),
  }),
  httpsAndHeaders: z.object({
    reachable: z.boolean(),
    finalUrl: z.string().nullable(),
    statusCode: z.number().int().nullable(),
    hsts: z.string().nullable(),
    contentSecurityPolicy: z.string().nullable(),
    xFrameOptions: z.string().nullable(),
    xContentTypeOptions: z.string().nullable(),
    referrerPolicy: z.string().nullable(),
    permissionsPolicy: z.string().nullable(),
    serverBanner: z.string().nullable(),
    securityTxtPresent: z.boolean(),
  }),
  securityScore: z.number().int().min(0).max(100),
  securityGrade: z.enum(['A+', 'A', 'B', 'C', 'D', 'F']),
  findings: z.array(FindingSchema),
  latencyMs: z.number().int().nonnegative(),
  auditedAt: z.string(),
});

export type AuditorOutputItem = z.infer<typeof OutputItemSchema>;

export const PricingMetadata = {
  slug: 'rdap-ssl-security-auditor',
  title: 'Domain RDAP, DNS, SSL & HTTP Security Header Auditor API',
  description:
    'Audits any B2B domain across IANA RDAP registration records, DNSSEC/SPF/DMARC via DNS-over-HTTPS, HTTPS reachability, HTTP security headers, and RFC 9116 security.txt into a deterministic 0-100 posture score.',
  apifyStartPriceUsd: 0.005,
  apifyEventPriceUsd: 0.004,
  freeItemsPerApifyRun: 2,
  x402CallPriceUsdc: 0.005,
} as const;
