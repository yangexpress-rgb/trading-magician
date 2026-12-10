import { eq, openIncident, schema, setCycleNote, type RuntimeWork, type Transaction } from '@tm/db';

/**
 * Orders the broker refuses at send (N684, ADR 0188).
 *
 * Several runs share one broker account by design. Alpaca refuses a new order
 * while an opposite-side order in the same symbol is still working on the
 * account ("potential wash trade detected. use complex orders", HTTP 403) when
 * either is a market or stop order, whichever run placed it. That is Alpaca's
 * own protection, not the app's: the app waits and sends again instead of
 * failing at once, for at most WASH_WAIT_MS after the first refusal.
 *
 * An Entry that still ends refused at send is never silent: its cycle carries
 * a "Decided, not taken" note and the run gets an `entry_not_taken` incident
 * naming the broker's reason.
 */

/** How long an order the broker refused as a potential wash trade keeps being sent again. */
export const WASH_WAIT_MS = 15 * 60_000;

/** Whether the broker's refusal is Alpaca's wash-trade protection. */
export function isWashRefusal(message: string): boolean {
  return /wash trade/i.test(message);
}

/** The order's reason once the wait is over, in words. */
export function washGaveUpReason(message: string, minutes = WASH_WAIT_MS / 60_000): string {
  return `The broker kept refusing it for ${minutes} minutes while an opposite order in this symbol was working on the account (${message})`;
}

const SIDE_WORDS: Record<string, string> = {
  buy: 'buy',
  sell: 'sell',
  sell_short: 'sell short',
  close: 'close',
};

/**
 * N684: an Entry the broker refused at send. Notes its cycle "Decided, not
 * taken" with the reason and opens one incident for it (one per order). An
 * order of another phase is left to its own handling. Returns whether it was an
 * Entry (so the caller can leave the order's own notice out).
 */
export async function noteEntryNotTaken(
  tx: Transaction,
  work: Pick<RuntimeWork, 'id' | 'userId' | 'strategyId' | 'strategyName' | 'accountId'>,
  intentId: string,
  reason: string,
): Promise<boolean> {
  const [intent] = await tx
    .select({
      phase: schema.orderIntents.phase,
      source: schema.orderIntents.source,
      cycleId: schema.orderIntents.cycleId,
      side: schema.orderIntents.side,
      quantity: schema.orderIntents.quantity,
      legLabel: schema.orderIntents.legLabel,
      symbol: schema.instruments.symbol,
      createdAt: schema.orderIntents.createdAt,
    })
    .from(schema.orderIntents)
    .leftJoin(schema.instruments, eq(schema.instruments.id, schema.orderIntents.instrumentId))
    .where(eq(schema.orderIntents.id, intentId));
  if (!intent || intent.phase !== 'entry' || intent.source !== 'strategy') return false;
  const symbol = intent.symbol ?? 'the instrument';
  const what = `${SIDE_WORDS[intent.side] ?? intent.side} ${intent.quantity} ${symbol}`;
  const why = reason.replace(/\.$/, '');
  const note = `Decided, not taken: the ${what} was refused when sent. ${why}. The run decides again at its next Entry check.`;
  if (intent.cycleId) await setCycleNote(tx, intent.cycleId, note);
  await openIncident(tx, {
    userId: work.userId,
    kind: 'entry_not_taken',
    runtimeId: work.id,
    accountId: work.accountId,
    subjectId: intentId,
    summary: `${work.strategyName}: decided to ${what}, not taken. ${why}. The run decides again at its next Entry check.`,
    details: {
      intentId,
      cycleId: intent.cycleId,
      symbol,
      side: intent.side,
      quantity: intent.quantity,
      legLabel: intent.legLabel,
      decidedAt: intent.createdAt.toISOString(),
      reason,
    },
    readings: { symbol, order: what, reason },
    link: `/execution/strategy/${work.strategyId}`,
  });
  return true;
}
