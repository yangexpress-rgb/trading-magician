import type { ActiveCycle } from '@tm/db';
import { openIncident, openIncidentOf, orderEndReason, resolveIncident } from '@tm/db';
import {
  CLOSE_TRIES_PER_SESSION,
  closeBlockedWords,
  closeTriesSpent,
  isTerminalOrderState,
  nyDate,
  unfilledCloseTries,
} from '@tm/domain';
import type { OptionPassContext } from './orders';

/**
 * N667 (ADR 0184): whether a close of these contracts may be tried again this
 * session. Each close that ended with nothing filled today is a try; after
 * CLOSE_TRIES_PER_SESSION the close stops until the next session, and one
 * incident names what ended the last try (the order record's reason, e.g. the
 * re-price gate). An expiry-day close is never stopped. When a close goes
 * ahead again, an open incident of the run closes itself.
 */
export async function closeMayTry(
  ctx: OptionPassContext,
  input: {
    cycle: ActiveCycle;
    instrumentIds: readonly string[];
    /** The contract or set in words, for the incident. */
    what: string;
    closeReason: string;
    expiryDay: boolean;
  },
): Promise<boolean> {
  const { work, now, tx } = ctx;
  const c = input.cycle;
  const tries = Math.max(
    0,
    ...input.instrumentIds.map((id) => unfilledCloseTries(c.legs, id, now)),
  );
  const open = await openIncidentOf(tx, 'close_blocked', { runtimeId: work.id });
  if (input.expiryDay || !closeTriesSpent(tries)) {
    if (open)
      await resolveIncident(tx, {
        userId: work.userId,
        incidentId: open,
        by: 'system',
        event: 'auto_closed',
        note: input.expiryDay
          ? 'Expiry day: the close is tried until it fills'
          : 'A new session: the exit was judged again and the close is tried again',
      });
    return true;
  }
  if (open) return false;
  const today = nyDate(now);
  const last = c.legs
    .filter(
      (l) =>
        l.phase === 'flatten' &&
        input.instrumentIds.includes(l.instrumentId) &&
        isTerminalOrderState(l.state) &&
        nyDate(new Date(l.placedAt)) === today,
    )
    .sort((a, b) => b.placedAt - a.placedAt)[0];
  const lastReason = last ? await orderEndReason(tx, last.intentId) : null;
  const summary = `${work.strategyName}: ${closeBlockedWords({
    what: input.what,
    closeReason: input.closeReason,
    tries,
    lastReason,
  })}`;
  await openIncident(tx, {
    userId: work.userId,
    kind: 'close_blocked',
    runtimeId: work.id,
    accountId: work.accountId,
    summary,
    details: { tries, limit: CLOSE_TRIES_PER_SESSION, lastReason, cycleId: c.id },
    readings: { tries, limit: CLOSE_TRIES_PER_SESSION, lastReason, contracts: input.what },
    link: `/execution/strategy/${work.strategyId}`,
  });
  ctx.logger.warn(
    { runtimeId: work.id, cycleId: c.id, tries, lastReason },
    'option close stopped for the session',
  );
  return false;
}
