/**
 * Credits for a call priced per call (a Kortix Toolbox catalog call): hold the
 * most it may cost before it runs, settle on its real cost after.
 */
import { HTTPException } from 'hono/http-exception';
import { logger } from '../../lib/logger';
import { settleAndCheckAutoTopup } from '../../billing/services/wallet-debits';
import { deductToolAmount } from './billing';
import { refundReservation } from './reservation';

export interface ToolAmountReservation {
  accountId: string;
  billingToolName: string;
  cost: number;
}

/**
 * Reserve an exact amount (USD) before the call runs: 402 when the account
 * cannot cover it. Settle afterwards with {@link settleToolAmount}.
 */
export async function reserveToolAmount(accountId: string, cost: number, description: string): Promise<ToolAmountReservation | null> {
  if (cost <= 0) return null;
  const result = await deductToolAmount(accountId, cost, description);
  if (!result.success) {
    throw new HTTPException(result.retryable ? 503 : 402, { message: result.error || 'Insufficient credits' });
  }
  return result.cost > 0 ? { accountId, billingToolName: 'toolbox_catalog', cost: result.cost } : null;
}

/**
 * Settle a reservation on the real cost: refund what was held beyond it, or
 * settle the rest when the call cost more. The call already ran, so the rest
 * is usage like any metered charge: recorded even when it takes the wallet
 * below zero, which then refuses the next paid call.
 */
export async function settleToolAmount(reservation: ToolAmountReservation | null, actual: number, description: string): Promise<void> {
  if (!reservation) return;
  if (actual < reservation.cost) {
    await refundReservation({ ...reservation, cost: reservation.cost - actual }, 'tool_reservation_refund', `${description} (refund above the real cost)`);
  } else if (actual > reservation.cost) {
    const extra = actual - reservation.cost;
    try {
      await settleAndCheckAutoTopup({ accountId: reservation.accountId, amount: extra, description: `${description} (above the hold)`, kind: 'usage', key: null });
    } catch (error) {
      logger.error('[TOOLBOX] could not settle the cost above the hold', {
        accountId: reservation.accountId,
        extra,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
