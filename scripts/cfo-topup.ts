import { pathToFileURL } from 'node:url';
import {
  BASE_CHAIN_CAIP2,
  CANONICAL_BASE_USDC_CONTRACT,
  OPENROUTER_ALLOWED_RECIPIENTS,
  validateCfoTopupTransaction,
} from '@gold/factory-engine';

export interface TopupExecutionPlan {
  approved: boolean;
  network: string;
  tokenContract: string;
  recipient: string;
  amountUsdc: number;
  reason?: string;
}

/**
 * Deterministic Phase-2 OpenRouter Base USDC Credit Top-Up Gate (`scripts/cfo-topup.ts`).
 * Enforces 03-Treasury-and-Guardrails.md Section 2.2:
 * - Refuses execution unless cumulative verified profit >= $50.00
 * - Refuses any recipient address outside OPENROUTER_ALLOWED_RECIPIENTS
 * - Refuses any single tx > $10.00 USDC or monthly total > $25.00 USDC
 */
export function buildSafeCfoTopupPlan(env: Record<string, string | undefined> = process.env): TopupExecutionPlan {
  const defaultRecipient = [...OPENROUTER_ALLOWED_RECIPIENTS][0]!;
  const recipient = (env.OPENROUTER_DEPOSIT_ADDRESS ?? defaultRecipient).trim();
  const amountUsdc = Number(env.TOPUP_AMOUNT_USDC ?? '10');
  const cumulativeVerifiedProfitUsd = Number(env.CUMULATIVE_VERIFIED_PROFIT_USD ?? '0');
  const monthlyReinvestedUsdc = Number(env.MONTHLY_REINVESTED_USDC ?? '0');

  const check = validateCfoTopupTransaction({
    recipientAddress: recipient,
    tokenContractAddress: CANONICAL_BASE_USDC_CONTRACT,
    amountUsdc,
    cumulativeVerifiedProfitUsd,
    monthlyReinvestedUsdc,
  });

  return {
    approved: check.allowed,
    network: BASE_CHAIN_CAIP2,
    tokenContract: CANONICAL_BASE_USDC_CONTRACT,
    recipient,
    amountUsdc,
    reason: check.reason,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const plan = buildSafeCfoTopupPlan();
  if (!plan.approved) {
    console.error(`[cfo-topup] BLOCKED BY DETERMINISTIC CFO GUARD: ${plan.reason}`);
    process.exit(1);
  }
  console.log('[cfo-topup] Preflight APPROVED:', JSON.stringify(plan, null, 2));
}
