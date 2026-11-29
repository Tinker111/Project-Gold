export const CANONICAL_BASE_USDC_CONTRACT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const BASE_CHAIN_CAIP2 = 'eip155:8453';

/**
 * Verified allowlist of OpenRouter Base mainnet USDC top-up / payment contracts.
 * Used by scripts/cfo-topup.ts so the Phase-2 operational hot wallet can NEVER transfer funds
 * to arbitrary addresses.
 */
export const OPENROUTER_ALLOWED_RECIPIENTS: ReadonlySet<string> = new Set([
  '0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24', // Canonical OpenRouter / Coinbase Commerce Base settlement router
]);

export interface CfoPreflightResult {
  canRunApifyCloudSmoke: boolean;
  canBuildNewProduct: boolean;
  remainingCreditUsd?: number;
  reason?: string;
}

/**
 * Guardrail 1: Apify Free-Credit Floor ($4.50 used of $5.00 -> $0.50 buffer remaining).
 */
export async function runCfoPreflight(
  apifyToken: string | undefined,
  fetchImpl: typeof fetch = fetch
): Promise<CfoPreflightResult> {
  if (!apifyToken) {
    return {
      canRunApifyCloudSmoke: false,
      canBuildNewProduct: true,
      reason: 'APIFY_TOKEN_NOT_SET_EDGE_ONLY_MODE',
    };
  }

  let res: Response;
  try {
    res = await fetchImpl(
      `https://api.apify.com/v2/users/me/limits?token=${encodeURIComponent(apifyToken)}`,
      { signal: AbortSignal.timeout(8_000) }
    );
  } catch {
    return {
      canRunApifyCloudSmoke: false,
      canBuildNewProduct: false,
      reason: 'APIFY_LIMITS_UNREACHABLE',
    };
  }

  if (!res.ok) {
    return {
      canRunApifyCloudSmoke: false,
      canBuildNewProduct: false,
      reason: 'APIFY_LIMITS_UNREACHABLE',
    };
  }

  const body = (await res.json()) as {
    data?: {
      limits?: { maxMonthlyUsageUsd?: number };
      current?: { monthlyUsageUsd?: number };
    };
  };

  const maxMonthly = body.data?.limits?.maxMonthlyUsageUsd ?? 5.0;
  const currentMonthly = body.data?.current?.monthlyUsageUsd ?? 0;
  const remainingUsd = Number((maxMonthly - currentMonthly).toFixed(4));

  if (remainingUsd < 0.5) {
    return {
      canRunApifyCloudSmoke: false,
      canBuildNewProduct: true,
      remainingCreditUsd: remainingUsd,
      reason: `Apify free test buffer low ($${remainingUsd.toFixed(2)} remaining)`,
    };
  }

  return {
    canRunApifyCloudSmoke: true,
    canBuildNewProduct: true,
    remainingCreditUsd: remainingUsd,
  };
}

/**
 * Enforces Apify PPE Margin Rule: event_price >= 4 * measured_cu_cost and >= $0.002.
 */
export function calculateSafeApifyEventPrice(measuredCuCostPerItemUsd: number): number {
  if (!Number.isFinite(measuredCuCostPerItemUsd) || measuredCuCostPerItemUsd < 0) {
    return 0.002;
  }
  return Math.max(0.002, Number((measuredCuCostPerItemUsd * 4).toFixed(4)));
}

export interface MarginEvaluationInput {
  externalRuns: number;
  paidEvents: number;
  grossUsd: number;
  platformCostUsd: number;
  priceAlreadyRaisedOnce?: boolean;
}

export type MarginDecision =
  | { action: 'OK'; netMarginRatio: number }
  | { action: 'RAISE_PRICE_4_5X'; recommendedEventPriceUsd: number; netMarginRatio: number }
  | { action: 'DEPRECATE'; reason: string; netMarginRatio: number };

/**
 * Guardrail 3: Negative-Margin Shield.
 * If platform_cost > 0.45 * gross_usd over >= 5 runs, raise eventPriceUsd to 4.5x CU cost;
 * if still unprofitable after 5 more runs, mark DEPRECATED.
 */
export function evaluateNegativeMarginShield(input: MarginEvaluationInput): MarginDecision {
  if (input.externalRuns < 5 || input.grossUsd <= 0) {
    return { action: 'OK', netMarginRatio: 1 };
  }

  // Apify takes 20% commission + platform CU cost
  const netUsd = input.grossUsd * 0.8 - input.platformCostUsd;
  const netMarginRatio = netUsd / input.grossUsd;

  if (input.platformCostUsd > 0.45 * input.grossUsd || netMarginRatio < 0.35) {
    if (input.priceAlreadyRaisedOnce) {
      return {
        action: 'DEPRECATE',
        reason: 'UNFIXABLE_NEGATIVE_OR_LOW_MARGIN_AFTER_REPRICING',
        netMarginRatio,
      };
    }
    const perEventCuCost =
      input.paidEvents > 0 ? input.platformCostUsd / input.paidEvents : 0.001;
    const recommendedEventPriceUsd = Math.max(
      0.003,
      Number((perEventCuCost * 4.5).toFixed(4))
    );
    return {
      action: 'RAISE_PRICE_4_5X',
      recommendedEventPriceUsd,
      netMarginRatio,
    };
  }

  return { action: 'OK', netMarginRatio };
}

/**
 * Guardrail 4: Cloudflare Free-Tier Shield.
 * Caps unauthenticated discovery/crawler traffic at 60,000 req/day out of 100,000 free req/day.
 */
export const CLOUDFLARE_FREE_DISCOVERY_DAILY_CAP = 60_000;

export function isFreeDiscoveryAllowed(currentDailyFreeRequests: number): boolean {
  return currentDailyFreeRequests < CLOUDFLARE_FREE_DISCOVERY_DAILY_CAP;
}

/**
 * Guardrail 5: x402 Facilitator Fee Check.
 * Above 1,000 settled tx/month ($0.001 CDP fee kicks in), enforce call price >= $0.003 USDC.
 */
export function calculateEffectiveX402Price(
  configuredPriceUsdc: number,
  monthlySettledTxCount: number
): number {
  const safeBase = Math.max(0.001, configuredPriceUsdc);
  if (monthlySettledTxCount > 1_000) {
    return Math.max(0.003, Number(safeBase.toFixed(4)));
  }
  return Number(safeBase.toFixed(4));
}

export interface TreasuryRoutingState {
  coldVaultAddress: string;
  opsWalletAddress?: string;
  cumulativeApifyNetUsd: number;
  cumulativeX402ColdUsdc: number;
  opsWalletBalanceUsdc: number;
  monthlyReinvestedUsdc: number;
  callSequenceIndex: number;
}

/**
 * Dual-Wallet Treasury Router (03-Treasury-and-Guardrails.md Section 2):
 * - Phase 1 (< $50 verified profit): 100% to Cold Vault.
 * - Phase 2 (>= $50 verified profit): Alternating 50% split ONLY while opsWalletBalance < $15
 *   AND monthlyReinvested < $25; otherwise 100% to Cold Vault.
 */
export function selectTreasuryRecipient(state: TreasuryRoutingState): {
  payTo: string;
  phase: 1 | 2;
  targetVault: 'COLD_VAULT' | 'OPS_HOT_WALLET';
} {
  const verifiedCumulativeProfit =
    state.cumulativeApifyNetUsd + state.cumulativeX402ColdUsdc;
  const phase: 1 | 2 = verifiedCumulativeProfit >= 50.0 ? 2 : 1;

  const isValidEvm = (addr?: string): addr is string =>
    Boolean(addr && /^0x[a-fA-F0-9]{40}$/.test(addr));

  if (!isValidEvm(state.coldVaultAddress)) {
    throw new Error('INVALID_COLD_VAULT_ADDRESS: BASE_PAYOUT_ADDRESS must be a valid 0x EVM address.');
  }

  if (
    phase === 2 &&
    isValidEvm(state.opsWalletAddress) &&
    state.opsWalletAddress.toLowerCase() !== state.coldVaultAddress.toLowerCase() &&
    state.opsWalletBalanceUsdc < 15.0 &&
    state.monthlyReinvestedUsdc < 25.0 &&
    state.callSequenceIndex % 2 === 1
  ) {
    return {
      payTo: state.opsWalletAddress,
      phase: 2,
      targetVault: 'OPS_HOT_WALLET',
    };
  }

  return {
    payTo: state.coldVaultAddress,
    phase,
    targetVault: 'COLD_VAULT',
  };
}

export interface TopupValidationInput {
  recipientAddress: string;
  tokenContractAddress: string;
  amountUsdc: number;
  cumulativeVerifiedProfitUsd: number;
  monthlyReinvestedUsdc: number;
  extraAllowedRecipients?: string[];
}

/**
 * Hardcoded CFO safety gate for Phase-2 OpenRouter Base USDC top-ups.
 */
export function validateCfoTopupTransaction(input: TopupValidationInput): {
  allowed: boolean;
  reason?: string;
} {
  if (input.cumulativeVerifiedProfitUsd < 50.0) {
    return {
      allowed: false,
      reason: `PHASE_1_LOCKED: Verified cumulative profit ($${input.cumulativeVerifiedProfitUsd.toFixed(2)}) is below $50.00 graduation threshold.`,
    };
  }

  if (
    input.tokenContractAddress.toLowerCase() !==
    CANONICAL_BASE_USDC_CONTRACT.toLowerCase()
  ) {
    return {
      allowed: false,
      reason: `UNTRUSTED_TOKEN_CONTRACT: Expected canonical Base USDC (${CANONICAL_BASE_USDC_CONTRACT}).`,
    };
  }

  const allowedSet = new Set([
    ...OPENROUTER_ALLOWED_RECIPIENTS,
    ...(input.extraAllowedRecipients ?? []).map((r) => r.toLowerCase()),
  ]);

  if (!allowedSet.has(input.recipientAddress.toLowerCase())) {
    return {
      allowed: false,
      reason: `RECIPIENT_NOT_ALLOWLISTED: ${input.recipientAddress} is not an approved OpenRouter USDC settlement contract.`,
    };
  }

  if (input.amountUsdc <= 0 || input.amountUsdc > 10.0) {
    return {
      allowed: false,
      reason: `SINGLE_TX_CAP_EXCEEDED: Top-up amount ($${input.amountUsdc.toFixed(2)}) must be > $0 and <= $10.00.`,
    };
  }

  if (input.monthlyReinvestedUsdc + input.amountUsdc > 25.0) {
    return {
      allowed: false,
      reason: `MONTHLY_CAP_EXCEEDED: Monthly reinvestment would exceed hard $25.00 ceiling.`,
    };
  }

  return { allowed: true };
}

/**
 * Architectural Separation of Powers (03 Section 1):
 * Verifies CI modifications stay strictly inside products/<slug>/, generated-registry.ts, and catalog/.
 */
export function verifyGitDiffScope(
  changedPaths: string[],
  allowedSlug?: string
): { valid: boolean; violations: string[] } {
  const violations: string[] = [];
  for (const rawPath of changedPaths) {
    const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!normalized) continue;

    const isRegistry =
      normalized === 'multi-tool-edge-gateway/src/generated-registry.ts';
    const isCatalog = normalized.startsWith('catalog/');
    const isAllowedProduct = allowedSlug
      ? normalized.startsWith(`products/${allowedSlug}/`)
      : /^products\/[a-z0-9-]+\//.test(normalized);

    if (!isRegistry && !isCatalog && !isAllowedProduct) {
      violations.push(normalized);
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}
