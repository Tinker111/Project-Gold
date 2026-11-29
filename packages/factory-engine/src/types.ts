import { z } from 'zod';

export const ArchetypeSchema = z.enum([
  'public_registry',
  'b2b_catalog',
  'deterministic_utility',
  'site_auditor',
]);
export type Archetype = z.infer<typeof ArchetypeSchema>;

export const ComplianceStatusSchema = z.enum(['PENDING', 'PASSED', 'BLOCKED']);
export type ComplianceStatus = z.infer<typeof ComplianceStatusSchema>;

export const OpportunityStatusSchema = z.enum([
  'SCOUTED',
  'APPROVED',
  'REJECTED',
  'CONVERTED',
]);
export type OpportunityStatus = z.infer<typeof OpportunityStatusSchema>;

export const ProductStateSchema = z.enum([
  'BUILDING',
  'VERIFYING',
  'LIVE',
  'REPAIRING',
  'DEPRECATED',
]);
export type ProductState = z.infer<typeof ProductStateSchema>;

export const JobTypeSchema = z.enum(['SCOUT', 'BUILD', 'REPAIR', 'CANARY']);
export type JobType = z.infer<typeof JobTypeSchema>;

export const CompetitorTelemetrySchema = z.object({
  monthlyUsers: z.number().nonnegative().default(0),
  averageRating: z.number().min(0).max(5).optional(),
  lastModifiedIso: z.string().optional(),
  existingActorCount: z.number().int().nonnegative().default(0),
});
export type CompetitorTelemetry = z.infer<typeof CompetitorTelemetrySchema>;

export const OpportunityCandidateSchema = z.object({
  slug: z
    .string()
    .min(3)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be kebab-case'),
  title: z.string().min(8).max(120),
  description: z.string().min(16).max(600),
  archetype: ArchetypeSchema,
  targetOrigins: z.array(z.string().url()).max(10).default([]),
  targetSamplePaths: z.array(z.string()).max(10).default(['/']),
  demandSignal: z.number().min(0).max(10),
  competitorWeakness: z.number().min(0).max(10),
  determinismScore: z.number().min(0).max(10),
  volatilityRisk: z.number().min(1).max(10),
  suggestedApifyEventUsd: z.number().min(0.001).max(0.05).default(0.004),
  suggestedX402PriceUsdc: z.number().min(0.001).max(0.05).default(0.005),
  competitorTelemetry: CompetitorTelemetrySchema.optional(),
  sourceSignal: z.record(z.unknown()).default({}),
});
export type OpportunityCandidate = z.infer<typeof OpportunityCandidateSchema>;

export interface ScoredOpportunity extends OpportunityCandidate {
  id: string;
  evScore: number;
  complianceStatus: ComplianceStatus;
  complianceReason?: string;
  status: OpportunityStatus;
}

export const QuotaBucketUpdateSchema = z.object({
  providerId: z.enum([
    'gemini_free',
    'cerebras_free',
    'groq_free',
    'openrouter_free',
    'workers_ai',
  ]),
  rpdUsed: z.number().int().nonnegative(),
  dayWindow: z.string(),
  cooldownUntil: z.string().nullable().optional(),
  consecutiveErrors: z.number().int().nonnegative().default(0),
});
export type QuotaBucketUpdate = z.infer<typeof QuotaBucketUpdateSchema>;

export const CanaryItemResultSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  passed: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  accessRestricted: z.boolean().default(false),
  errorReason: z.string().optional(),
});
export type CanaryItemResult = z.infer<typeof CanaryItemResultSchema>;

export const CiReportPayloadSchema = z.object({
  jobType: JobTypeSchema,
  targetId: z.string().optional(),
  timestamp: z.string(),
  quotaUpdates: z.array(QuotaBucketUpdateSchema).default([]),
  scoutResult: z
    .object({
      candidates: z.array(
        z.object({
          id: z.string(),
          slug: z.string(),
          title: z.string(),
          archetype: ArchetypeSchema,
          sourceSignalJson: z.string(),
          targetOriginsJson: z.string(),
          demandScore: z.number(),
          determinismScore: z.number(),
          volatilityRisk: z.number(),
          evScore: z.number(),
          complianceStatus: ComplianceStatusSchema,
          complianceReason: z.string().optional(),
          status: OpportunityStatusSchema,
        })
      ),
    })
    .optional(),
  buildResult: z
    .object({
      opportunityId: z.string(),
      productId: z.string(),
      slug: z.string(),
      succeeded: z.boolean(),
      accessRestricted: z.boolean().default(false),
      version: z.string().default('0.1.0'),
      apifyActorId: z.string().optional(),
      apifyPpeEventUsd: z.number().optional(),
      edgeWorkerUrl: z.string().optional(),
      x402CallPriceUsdc: z.number().optional(),
      githubDocsPath: z.string().optional(),
      latencyMs: z.number().int().nonnegative().default(0),
      failureReason: z.string().optional(),
    })
    .optional(),
  repairResult: z
    .object({
      productId: z.string(),
      slug: z.string(),
      action: z.enum(['REPAIRED', 'FAILED_ATTEMPT', 'DEPRECATE']),
      version: z.string().optional(),
      reason: z.string().optional(),
      latencyMs: z.number().int().nonnegative().default(0),
    })
    .optional(),
  canaryResult: z
    .object({
      results: z.array(CanaryItemResultSchema),
    })
    .optional(),
});
export type CiReportPayload = z.infer<typeof CiReportPayloadSchema>;
