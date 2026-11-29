import { z } from 'zod';
import {
  CallBoundedLLMOptions,
  QuotaStateMap,
  callBoundedLLM,
} from '../llm/free-router.js';
import { SCOUT_SYSTEM_PROMPT } from '../prompts.js';
import { OpportunityCandidate, OpportunityCandidateSchema } from '../types.js';

export const MAX_SCOUT_LLM_CALLS = 4;

export interface MarketSignalSnapshot {
  apifyStoreSample: Array<{
    name: string;
    title: string;
    totalUsers?: number;
    rating?: number;
    modifiedAt?: string;
  }>;
  githubIssueSignals: Array<{
    title: string;
    url: string;
  }>;
  existingSlugs: string[];
  winningArchetypes: string[];
}

export async function fetchPublicMarketSignals(
  existingSlugs: string[] = [],
  winningArchetypes: string[] = [],
  fetchImpl: typeof fetch = fetch
): Promise<MarketSignalSnapshot> {
  let apifyStoreSample: MarketSignalSnapshot['apifyStoreSample'] = [];
  let githubIssueSignals: MarketSignalSnapshot['githubIssueSignals'] = [];

  try {
    const apifyRes = await fetchImpl(
      'https://api.apify.com/v2/store?limit=25&category=BUSINESS',
      { signal: AbortSignal.timeout(6_000) }
    );
    if (apifyRes.ok) {
      const json = (await apifyRes.json()) as {
        data?: {
          items?: Array<{
            name?: string;
            title?: string;
            stats?: { totalUsers?: number; actorReviewRating?: number };
            modifiedAt?: string;
          }>;
        };
      };
      apifyStoreSample = (json.data?.items ?? []).slice(0, 20).map((item) => ({
        name: item.name ?? 'unknown',
        title: item.title ?? '',
        totalUsers: item.stats?.totalUsers,
        rating: item.stats?.actorReviewRating,
        modifiedAt: item.modifiedAt,
      }));
    }
  } catch {
    // Non-fatal: continue with other public discovery sources
  }

  try {
    const ghQuery = encodeURIComponent('"mcp server" OR "apify actor" in:title,body state:open');
    const ghRes = await fetchImpl(
      `https://api.github.com/search/issues?q=${ghQuery}&per_page=10&sort=reactions`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ProjectGoldScout/1.0',
        },
        signal: AbortSignal.timeout(6_000),
      }
    );
    if (ghRes.ok) {
      const json = (await ghRes.json()) as {
        items?: Array<{ title?: string; html_url?: string }>;
      };
      githubIssueSignals = (json.items ?? []).slice(0, 10).map((it) => ({
        title: (it.title ?? '').slice(0, 140),
        url: it.html_url ?? '',
      }));
    }
  } catch {
    // Non-fatal
  }

  return {
    apifyStoreSample,
    githubIssueSignals,
    existingSlugs,
    winningArchetypes,
  };
}

function extractJsonArray(rawText: string): unknown {
  const fencedMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1]!.trim() : rawText.trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('NO_JSON_ARRAY_IN_SCOUT_OUTPUT');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

export interface RunScoutOptions extends CallBoundedLLMOptions {
  existingSlugs?: string[];
  winningArchetypes?: string[];
  marketSnapshotOverride?: MarketSignalSnapshot;
  targetCount?: number;
}

/**
 * 1. ScoutAgent (01-Zero-Cost-Architecture.md Section 5):
 * Discovers candidate B2B public-data / deterministic micro-utilities.
 * Hard cap: Max 4 LLM calls/run on Fast/High-TPM tier.
 */
export async function runScoutAgent(
  quotaState: QuotaStateMap,
  options: RunScoutOptions = {}
): Promise<{ candidates: OpportunityCandidate[]; llmCallsUsed: number }> {
  const targetCount = options.targetCount ?? 10;
  const snapshot =
    options.marketSnapshotOverride ??
    (await fetchPublicMarketSignals(
      options.existingSlugs ?? [],
      options.winningArchetypes ?? [],
      options.fetchImpl ?? fetch
    ));

  const existingSet = new Set((options.existingSlugs ?? []).map((s) => s.toLowerCase()));
  let llmCallsUsed = 0;
  let lastValidationError = '';

  while (llmCallsUsed < MAX_SCOUT_LLM_CALLS) {
    llmCallsUsed++;
    const userPrompt = JSON.stringify(
      {
        requestedCount: targetCount,
        existingSlugsToAvoid: [...existingSet].slice(0, 100),
        winningArchetypeBoost: snapshot.winningArchetypes,
        apifyStoreTelemetry: snapshot.apifyStoreSample,
        githubDeveloperRequests: snapshot.githubIssueSignals,
        previousValidationFeedback: lastValidationError || undefined,
        requiredItemSchema: {
          slug: 'kebab-case-slug',
          title: 'Clear B2B Developer Utility Title',
          description: 'Concise value proposition and structured output summary',
          archetype: 'public_registry | b2b_catalog | deterministic_utility | site_auditor',
          targetOrigins: ['https://example.gov'],
          targetSamplePaths: ['/'],
          demandSignal: 8.5,
          competitorWeakness: 8.0,
          determinismScore: 9.0,
          volatilityRisk: 2.0,
          suggestedApifyEventUsd: 0.004,
          suggestedX402PriceUsdc: 0.005,
        },
      },
      null,
      2
    );

    const response = await callBoundedLLM(
      'fast',
      [
        { role: 'system', content: SCOUT_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      quotaState,
      options
    );

    try {
      const parsedRaw = extractJsonArray(response.content);
      const validated = z.array(OpportunityCandidateSchema).min(1).parse(parsedRaw);
      const deduplicated = validated.filter((c) => !existingSet.has(c.slug.toLowerCase()));
      if (deduplicated.length === 0) {
        lastValidationError = 'All proposed slugs already exist in portfolio; propose fresh slugs.';
        continue;
      }
      return {
        candidates: deduplicated.slice(0, targetCount),
        llmCallsUsed,
      };
    } catch (err) {
      lastValidationError = (err as Error).message.slice(0, 400);
    }
  }

  throw new Error(
    `SCOUT_AGENT_MAX_CALLS_EXCEEDED: Failed to produce valid OpportunityCandidate array within ${MAX_SCOUT_LLM_CALLS} calls (${lastValidationError}).`
  );
}
