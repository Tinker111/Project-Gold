export type ProviderId =
  | 'gemini_free'
  | 'cerebras_free'
  | 'groq_free'
  | 'openrouter_free'
  | 'workers_ai';

export interface ProviderConfig {
  id: ProviderId;
  baseUrl: string;
  apiKeyEnv: string;
  accountIdEnv?: string;
  tier: 'coding' | 'fast';
  models: string[];
  rpdSafeCap: number;
  tpmLimit: number;
}

export interface ProviderQuotaState {
  rpdUsed: number;
  dayWindow?: string;
  cooldownUntil?: string;
  consecutiveErrors?: number;
}

export type QuotaStateMap = Record<string, ProviderQuotaState>;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface BoundedLLMResult {
  content: string;
  providerUsed: ProviderId;
  modelUsed: string;
}

/**
 * Pooled multi-provider $0.00 Free-LLM configuration.
 * Matches Project Gold 01-Zero-Cost-Architecture.md Section 6.
 */
export const FREE_LLM_POOL: ProviderConfig[] = [
  {
    id: 'gemini_free',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GEMINI_API_KEY',
    tier: 'coding',
    models: [
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ],
    rpdSafeCap: 40,
    tpmLimit: 250_000,
  },
  {
    id: 'cerebras_free',
    baseUrl: 'https://api.cerebras.ai/v1',
    apiKeyEnv: 'CEREBRAS_API_KEY',
    tier: 'coding',
    models: ['qwen-3-coder', 'llama-3.3-70b'],
    rpdSafeCap: 250,
    tpmLimit: 60_000,
  },
  {
    id: 'groq_free',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    tier: 'coding',
    models: [
      'openai/gpt-oss-120b',
      'qwen/qwen3.8-27b',
      'openai/gpt-oss-20b',
      'llama-3.3-70b-versatile',
    ],
    rpdSafeCap: 300,
    tpmLimit: 30_000,
  },
  {
    id: 'openrouter_free',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    tier: 'coding',
    models: ['openrouter/free'],
    rpdSafeCap: 45,
    tpmLimit: 40_000,
  },
  {
    id: 'workers_ai',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1',
    apiKeyEnv: 'WORKERS_AI_API_TOKEN',
    accountIdEnv: 'CLOUDFLARE_ACCOUNT_ID',
    tier: 'fast',
    models: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct'],
    rpdSafeCap: 150,
    tpmLimit: 30_000,
  },
];

const SENSITIVE_ENV_NAMES = [
  'APIFY_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'GH_DISPATCH_PAT',
  'ORCHESTRATOR_HMAC_SECRET',
  'AGENT_OPS_WALLET_KEY',
  'AGENT_OPS_WALLET_PRIVATE_KEY',
  'GEMINI_API_KEY',
  'CEREBRAS_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'WORKERS_AI_API_TOKEN',
] as const;

/**
 * Enforces Prompt Privacy Security Rule (01 Section 6 & 03 Section 1):
 * Verifies no secret environment variable values were accidentally interpolated into LLM prompts.
 */
export function assertPromptSecretIsolation(
  messages: ChatMessage[],
  envSource: Record<string, string | undefined> = process.env
): void {
  const secretValues = SENSITIVE_ENV_NAMES.map((name) => envSource[name])
    .filter((v): v is string => typeof v === 'string' && v.trim().length >= 8);

  for (const msg of messages) {
    for (const secret of secretValues) {
      if (msg.content.includes(secret)) {
        throw new Error(
          'PROMPT_SECRET_LEAK_BLOCKED: Outgoing LLM message contained a protected secret value.'
        );
      }
    }
  }
}

export function currentUtcDayWindow(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Resets RPD counters cleanly when crossing UTC midnight.
 */
export function normalizeQuotaWindow(
  quotaState: QuotaStateMap,
  todayUtc: string = currentUtcDayWindow()
): void {
  for (const [providerId, state] of Object.entries(quotaState)) {
    if (state.dayWindow && state.dayWindow !== todayUtc) {
      quotaState[providerId] = {
        rpdUsed: 0,
        dayWindow: todayUtc,
        cooldownUntil: state.cooldownUntil,
        consecutiveErrors: 0,
      };
    }
  }
}

/**
 * Computes remaining daily coding-tier quota ratio (0.0 to 1.0) for Orchestrator Priority 3 gate.
 */
export function computeRemainingCodingQuotaRatio(
  quotaState: QuotaStateMap,
  configuredProviders?: ProviderId[],
  phase: 1 | 2 = 1
): number {
  const codingPool = FREE_LLM_POOL.filter(
    (p) =>
      p.tier === 'coding' &&
      (!configuredProviders || configuredProviders.includes(p.id))
  );
  if (codingPool.length === 0) return 0;

  let totalCap = 0;
  let totalRemaining = 0;
  for (const provider of codingPool) {
    const cap =
      provider.id === 'openrouter_free' && phase === 2 ? 950 : provider.rpdSafeCap;
    const used = Math.min(cap, quotaState[provider.id]?.rpdUsed ?? 0);
    totalCap += cap;
    totalRemaining += Math.max(0, cap - used);
  }

  return totalCap === 0 ? 0 : totalRemaining / totalCap;
}

async function discoverOpenRouterFreeModels(
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<string[]> {
  try {
    const res = await fetchImpl('https://openrouter.ai/api/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as { data?: Array<{ id?: string }> };
    return (payload.data ?? [])
      .map((m) => m.id ?? '')
      .filter((id) => id.endsWith(':free'))
      .slice(0, 3);
  } catch {
    return [];
  }
}

export interface CallBoundedLLMOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  phase?: 1 | 2;
  maxTokens?: number;
  temperature?: number;
}

/**
 * Multi-provider $0 Free-LLM Router with D1-compatible quota tracking,
 * 429 30-minute cooldown failover, 400/404 model rotation, and secret isolation.
 */
export async function callBoundedLLM(
  taskTier: 'coding' | 'fast',
  messages: ChatMessage[],
  quotaState: QuotaStateMap,
  options: CallBoundedLLMOptions = {}
): Promise<BoundedLLMResult> {
  const envSource = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const phase = options.phase ?? 1;
  const todayUtc = currentUtcDayWindow();

  // 1. Enforce strict secret isolation before touching the network
  assertPromptSecretIsolation(messages, envSource);
  normalizeQuotaWindow(quotaState, todayUtc);

  // Build isolated map of ONLY LLM API keys (never Apify, Cloudflare Workers deploy, GitHub, or Wallet keys)
  const isolatedKeys: Record<string, string | undefined> = {};
  for (const provider of FREE_LLM_POOL) {
    isolatedKeys[provider.apiKeyEnv] = envSource[provider.apiKeyEnv];
    if (provider.accountIdEnv) {
      isolatedKeys[provider.accountIdEnv] = envSource[provider.accountIdEnv];
    }
  }

  const nowIso = new Date().toISOString();
  const candidates = FREE_LLM_POOL.filter((p) => {
    const state = quotaState[p.id] ?? { rpdUsed: 0, dayWindow: todayUtc };
    const effectiveCap =
      p.id === 'openrouter_free' && phase === 2 ? 950 : p.rpdSafeCap;
    const tierOk = taskTier === 'fast' ? true : p.tier === 'coding';
    const underCap = state.rpdUsed < effectiveCap;
    const notCooling = !state.cooldownUntil || state.cooldownUntil < nowIso;
    const hasKey = Boolean(isolatedKeys[p.apiKeyEnv]);
    const hasAccount = !p.accountIdEnv || Boolean(isolatedKeys[p.accountIdEnv]);
    return tierOk && underCap && notCooling && hasKey && hasAccount;
  });

  if (candidates.length === 0) {
    throw new Error(
      'ALL_FREE_LLM_QUOTAS_RESTING: Deferring job cleanly to next 4h cron tick.'
    );
  }

  for (const provider of candidates) {
    const apiKey = isolatedKeys[provider.apiKeyEnv]!;
    const endpointBase = provider.accountIdEnv
      ? provider.baseUrl.replace('{accountId}', isolatedKeys[provider.accountIdEnv]!)
      : provider.baseUrl;

    const modelsToTry = [...provider.models];
    let triedDynamicRefresh = false;

    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i]!;
      let res: Response;
      try {
        res = await fetchImpl(`${endpointBase}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages,
            temperature: options.temperature ?? 0.1,
            max_tokens: options.maxTokens ?? 8192,
          }),
          signal: AbortSignal.timeout(45_000),
        });
      } catch {
        const prev = quotaState[provider.id] ?? { rpdUsed: 0 };
        quotaState[provider.id] = {
          ...prev,
          dayWindow: todayUtc,
          consecutiveErrors: (prev.consecutiveErrors ?? 0) + 1,
        };
        break;
      }

      if (res.status === 429 || res.status === 503) {
        const prev = quotaState[provider.id] ?? { rpdUsed: 0 };
        quotaState[provider.id] = {
          rpdUsed: prev.rpdUsed + 1,
          dayWindow: todayUtc,
          cooldownUntil: new Date(Date.now() + 30 * 60_000).toISOString(),
          consecutiveErrors: (prev.consecutiveErrors ?? 0) + 1,
        };
        break;
      }

      if (res.status === 404 || res.status === 400) {
        if (provider.id === 'openrouter_free' && !triedDynamicRefresh) {
          triedDynamicRefresh = true;
          const discovered = await discoverOpenRouterFreeModels(apiKey, fetchImpl);
          for (const dynamicModel of discovered) {
            if (!modelsToTry.includes(dynamicModel)) {
              modelsToTry.push(dynamicModel);
            }
          }
        }
        continue;
      }

      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.length > 0) {
          const prev = quotaState[provider.id] ?? { rpdUsed: 0 };
          quotaState[provider.id] = {
            rpdUsed: prev.rpdUsed + 1,
            dayWindow: todayUtc,
            cooldownUntil: undefined,
            consecutiveErrors: 0,
          };
          return {
            content,
            providerUsed: provider.id,
            modelUsed: model,
          };
        }
      }
    }
  }

  throw new Error('LLM_POOL_EXHAUSTED_THIS_TICK');
}
