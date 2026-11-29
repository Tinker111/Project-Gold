import { Actor } from 'apify';
import { executeCore } from '@gold/rdap-ssl-security-auditor/execute';
import {
  AuditorInput,
  AuditorOutputItem,
  InputSchema,
  OutputItemSchema,
} from '@gold/rdap-ssl-security-auditor/schema';

export const FREE_ITEMS_PER_RUN = 2;

export interface ActorBillingAdapter {
  init(): Promise<void>;
  getInput(): Promise<unknown>;
  pushData(item: AuditorOutputItem): Promise<void>;
  charge(options: {
    eventName: string;
    count: number;
  }): Promise<{ eventChargeLimitReached?: boolean } | undefined>;
  setStatusMessage(message: string): Promise<unknown>;
  fail(message: string): Promise<unknown>;
  exit(): Promise<unknown>;
}

/**
 * Rating-safe Pay-Per-Event execution wrapper (02-Dual-Channel-Monetization.md Section 3.2):
 * - Delivers first 2 valid records FREE on every run
 * - Respects buyer's maxTotalChargeUsd (eventChargeLimitReached)
 * - Never calls charge() on schema or upstream failure
 */
export async function runRatingSafeActor(
  sdk: ActorBillingAdapter = Actor as unknown as ActorBillingAdapter,
  executor: (input: AuditorInput) => Promise<AuditorOutputItem[]> = executeCore
): Promise<{ deliveredCount: number; billedCount: number; failed: boolean }> {
  await sdk.init();
  let deliveredCount = 0;
  let billedCount = 0;
  let failed = false;

  try {
    const rawInput = await sdk.getInput();
    const input = InputSchema.parse(rawInput ?? {});
    const items = await executor(input);

    for (let i = 0; i < items.length; i++) {
      const validated = OutputItemSchema.parse(items[i]);
      await sdk.pushData(validated);
      deliveredCount++;

      if (i >= FREE_ITEMS_PER_RUN) {
        const chargeResult = await sdk.charge({
          eventName: 'result-delivered',
          count: 1,
        });
        billedCount++;
        if (chargeResult?.eventChargeLimitReached) {
          break;
        }
      }
    }

    await sdk.setStatusMessage(
      `Delivered ${deliveredCount} validated records (${billedCount} billed).`
    );
  } catch (err) {
    failed = true;
    await sdk.fail(
      `Execution failed without billing result events: ${(err as Error).message}`
    );
  } finally {
    await sdk.exit();
  }

  return { deliveredCount, billedCount, failed };
}

if (process.env.VITEST !== 'true') {
  void runRatingSafeActor();
}
