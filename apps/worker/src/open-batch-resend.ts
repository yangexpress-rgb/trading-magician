import {
  and,
  eq,
  isNull,
  NO_RESEND_KIND,
  LATE_FILL_KIND,
  openIncident,
  recordIncidentEvent,
  recordOrderNote,
  requestCancel,
  resolveIncident,
  RESEND_DONE_KIND,
  RESEND_KIND,
  RESEND_OF_KIND,
  schema,
  unbookedNetMembers,
  type ActiveCycle,
  type BatchResendFacts,
  type RuntimeWork,
  type Transaction,
  notify,
} from '@tm/db';
import {
  BrokerRejectedError,
  BrokerUnavailableError,
  batchResendDecision,
  legKey,
  nyDate,
  openBatchTimes,
  regularSession,
  RESEND_NETTED_BY_MIN,
  type BrokerAdapter,
  type BrokerOrderSnapshot,
  type CyclePlan,
  type LegRecord,
  type PlannedLeg,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';

/**
 * The resend of a batch order the open left short (N733, ADR 0203; Yong's P1
 * decisions of Dec 15 2026).
 *
 * Alpaca paper ends a market-on-open order about 30 seconds after the open
 * with whatever it filled by then. When a run's order held for the account's
 * open batch ends expired or canceled at the broker short of its quantity,
 * what it left is sent once more, as a market day order through the normal
 * order path, for the same run and cycle:
 * - one-way orders (sent on their own) as soon as the broker reports the end;
 *   not known by 9:45 AM ET, nothing is resent;
 * - netted orders once their batch is booked, each run its own remainder as
 *   the booking allocated it; not booked by 10:00 AM ET, nothing is resent.
 * The resend is sized from the broker's own filled count and never exceeds
 * what the broker confirms unfilled. One resend per order: a refusal as a
 * potential wash trade is not the try (the order waits 15 minutes as any
 * other); if the resend ends short or fails, the run's incident says so and
 * nothing more is sent. Every miss opens an `open_batch_miss` incident that
 * tells the owning run, resolved when the resend fills.
 */

type Log = {
  info: (o: object, msg: string) => void;
  warn: (o: object, msg: string) => void;
};

type Run = Pick<RuntimeWork, 'id' | 'userId' | 'strategyId' | 'strategyName' | 'accountId'>;

const TERMINAL = ['filled', 'canceled', 'expired', 'rejected', 'failed'];
const SIDE_WORDS: Record<string, string> = { buy: 'buy', sell: 'sell' };

/** Order ids whose resend facts are worth reading this pass: the cycles' recent legs. */
export function resendCandidates(cycles: readonly ActiveCycle[], now: number): string[] {
  const since = now - 5 * 24 * 3600_000;
  const out: string[] = [];
  for (const c of cycles)
    for (const l of c.legs)
      if ((l.phase === 'entry' || l.phase === 'exit') && l.placedAt >= since) out.push(l.intentId);
  return out;
}

/** The session the resend works in today: open and close, when the market is open. */
export function resendSession(now: number) {
  const date = nyDate(new Date(now));
  const times = openBatchTimes(date);
  const session = regularSession(date);
  if (!times || !session) return undefined;
  const close = Date.parse(session.close);
  if (now < times.open || now >= close) return undefined;
  return { date, open: times.open, close };
}

async function snapshot(
  broker: BrokerAdapter,
  accountId: string,
  brokerOrderId: string | null,
): Promise<{ status: string; terminal: boolean; quantity: Decimal; filled: Decimal } | undefined> {
  if (!brokerOrderId || !broker.orderSnapshot) return undefined;
  let s: BrokerOrderSnapshot;
  try {
    s = await broker.orderSnapshot(accountId, brokerOrderId);
  } catch (e) {
    if (e instanceof BrokerUnavailableError || e instanceof BrokerRejectedError) return undefined;
    throw e;
  }
  return {
    status: s.status,
    terminal: s.terminal,
    quantity: new Decimal(s.quantity),
    filled: new Decimal(s.filledQuantity),
  };
}

async function orderWords(tx: Transaction, intentId: string) {
  const [row] = await tx
    .select({
      side: schema.orderIntents.side,
      direction: schema.orderIntents.direction,
      quantity: schema.orderIntents.quantity,
      phase: schema.orderIntents.phase,
      cycleId: schema.orderIntents.cycleId,
      symbol: schema.instruments.symbol,
    })
    .from(schema.orderIntents)
    .leftJoin(schema.instruments, eq(schema.instruments.id, schema.orderIntents.instrumentId))
    .where(eq(schema.orderIntents.id, intentId));
  const symbol = row?.symbol ?? 'the instrument';
  const side = SIDE_WORDS[row?.direction ?? ''] ?? row?.direction ?? 'order';
  return { symbol, side, quantity: row?.quantity ?? '?', phase: row?.phase, cycleId: row?.cycleId };
}

/** The run's `open_batch_miss` incident for an order, if open. */
async function missIncident(tx: Transaction, run: Run, originalIntentId: string) {
  const [row] = await tx
    .select({ id: schema.executionIncidents.id })
    .from(schema.executionIncidents)
    .where(
      and(
        eq(schema.executionIncidents.kind, 'open_batch_miss'),
        eq(schema.executionIncidents.runtimeId, run.id),
        eq(schema.executionIncidents.subjectId, originalIntentId),
        isNull(schema.executionIncidents.resolvedAt),
      ),
    );
  return row?.id;
}

/**
 * Opens the run's incident for an order the open left short (decision 6:
 * every miss tells its owning run, whether or not the resend recovers it).
 */
export async function openMissIncident(
  tx: Transaction,
  run: Run,
  input: {
    originalIntentId: string;
    how: 'one_way' | 'netted';
    filled: string;
    ended: string;
    outcome: string;
    resendIntentId?: string | undefined;
    reason?: string | undefined;
    batchOrderId?: string | undefined;
  },
): Promise<void> {
  const w = await orderWords(tx, input.originalIntentId);
  const what = `${w.side} ${w.quantity} ${w.symbol}`;
  const via =
    input.how === 'netted' ? "the account's net order at the open" : 'its market-on-open order';
  const summary = `${run.strategyName}: the ${what} at the open filled ${input.filled} of ${w.quantity} (${via} ended ${input.ended} at the broker). ${input.outcome}`;
  await openIncident(tx, {
    userId: run.userId,
    kind: 'open_batch_miss',
    runtimeId: run.id,
    accountId: run.accountId,
    subjectId: input.originalIntentId,
    summary,
    details: {
      intentId: input.originalIntentId,
      cycleId: w.cycleId,
      phase: w.phase,
      symbol: w.symbol,
      side: w.side,
      quantity: w.quantity,
      filled: input.filled,
      ended: input.ended,
      how: input.how,
      ...(input.resendIntentId ? { resendIntentId: input.resendIntentId } : {}),
      ...(input.batchOrderId ? { batchOrderId: input.batchOrderId } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    },
    readings: {
      symbol: w.symbol,
      order: what,
      filled: input.filled,
      ended: input.ended,
      ...(input.resendIntentId ? { resend: input.resendIntentId } : {}),
    },
    link: `/execution/strategy/${run.strategyId}`,
  });
}

/**
 * The 10:00 AM ET bound for netted orders (decision 2): a batch not booked by
 * then is never resent. Each net-side run's order gets the line and its run
 * an incident, once.
 */
export async function flagUnbookedBatches(
  tx: Transaction,
  accountId: string,
  now: number,
  runOf: (intentId: string) => Promise<Run | undefined>,
): Promise<void> {
  const session = resendSession(now);
  if (!session || now < session.open + RESEND_NETTED_BY_MIN * 60_000) return;
  for (const m of await unbookedNetMembers(tx, accountId, session.date)) {
    const reason = 'The batch was not booked by 10:00 AM ET';
    await recordOrderNote(tx, m.intentId, {
      kind: NO_RESEND_KIND,
      code: 'not_booked_by_1000',
      reason,
      batchOrderId: m.batchOrderId,
    });
    const run = await runOf(m.intentId);
    if (run)
      await openMissIncident(tx, run, {
        originalIntentId: m.intentId,
        how: 'netted',
        filled: '0',
        ended: m.state === 'sent' ? 'still working' : 'unbooked',
        outcome: `${reason}, so nothing is resent. Check the order and the account.`,
        reason,
        batchOrderId: m.batchOrderId,
      });
  }
}

export interface ResendStepInput {
  tx: Transaction;
  run: Run;
  broker: BrokerAdapter;
  now: number;
  logger: Log;
  cycle: ActiveCycle;
  plan: CyclePlan;
  definition: StrategyDefinition;
  facts: ReadonlyMap<string, BatchResendFacts>;
  /** Whether new orders may go this pass (not halted, not paused). */
  canPlace: boolean;
  /**
   * Places one leg through the normal path with its quantity set, and returns
   * the order recorded for it, if any.
   */
  place: (leg: PlannedLeg, quantity: Decimal) => Promise<string | undefined>;
}

/**
 * One cycle's resends this pass: tells resends' outcomes, guards against a
 * late fill on a short order already resent, and resends what is due.
 */
export async function stepBatchResends(i: ResendStepInput): Promise<void> {
  const session = resendSession(i.now);
  if (!session) return;
  const c = i.cycle;
  for (const leg of c.legs) {
    if (leg.phase !== 'entry' && leg.phase !== 'exit') continue;
    const f = i.facts.get(leg.intentId);
    if (!f) continue;
    const resendOf = f.notes.get(RESEND_OF_KIND);
    if (resendOf) {
      await followUp(i, leg, f, String(resendOf.originalIntentId));
      continue;
    }
    if (f.session !== session.date) continue;
    // One-way orders count only when sent on their own as market-on-open.
    if (!f.member && !f.notes.has('open_batch_at_open')) continue;
    const resent = f.notes.get(RESEND_KIND);
    if (resent) {
      await lateFillGuard(i, leg, f, resent);
      continue;
    }
    if (f.notes.has(NO_RESEND_KIND) || f.cancelRequested) continue;
    await decide(i, leg, f, session);
  }
}

async function decide(
  i: ResendStepInput,
  leg: LegRecord,
  f: BatchResendFacts,
  session: { open: number; close: number },
) {
  const { tx, run } = i;
  const appTerminal = TERMINAL.includes(leg.state);
  const m = f.member;
  const decision = batchResendDecision({
    now: i.now,
    open: session.open,
    close: session.close,
    ordered: leg.quantity,
    appFilled: leg.filled,
    appTerminal,
    ...(m
      ? {
          netted: {
            booked: m.batchState === 'booked',
            sent: m.batchBrokerOrderId !== null,
            netQuantity: new Decimal(m.batchQuantity),
            recordedFilled: new Decimal(m.batchFilled),
            broker:
              m.batchState === 'booked' && appTerminal && leg.filled.lt(leg.quantity)
                ? await snapshot(i.broker, run.accountId, m.batchBrokerOrderId)
                : undefined,
          },
        }
      : {
          broker:
            appTerminal && leg.filled.lt(leg.quantity)
              ? await snapshot(i.broker, run.accountId, f.brokerOrderId)
              : undefined,
        }),
  });
  if (decision.kind === 'none' || decision.kind === 'wait') return;
  const how = m ? ('netted' as const) : ('one_way' as const);
  const ended = m ? (m.batchBrokerState ?? 'unbooked') : leg.state;
  if (decision.kind === 'no_resend') {
    await recordOrderNote(tx, leg.intentId, {
      kind: NO_RESEND_KIND,
      code: decision.code,
      reason: decision.reason,
      ...(m ? { batchOrderId: m.batchOrderId } : {}),
    });
    await openMissIncident(tx, run, {
      originalIntentId: leg.intentId,
      how,
      filled: leg.filled.toString(),
      ended: appTerminal ? ended : 'still working',
      outcome: `${decision.reason}, so nothing is resent. Check the order and the account.`,
      reason: decision.reason,
      batchOrderId: m?.batchOrderId,
    });
    i.logger.warn(
      { runtimeId: run.id, intentId: leg.intentId, code: decision.code },
      'open batch order left short; not resent',
    );
    return;
  }
  if (!i.canPlace) return;
  const placed = await placeResend(i, leg, decision.quantity);
  if (placed === 'wait') return;
  if (placed === 'moved_on') {
    const reason = 'The cycle had moved on before the resend could go';
    await recordOrderNote(tx, leg.intentId, {
      kind: NO_RESEND_KIND,
      code: 'cycle_moved_on',
      reason,
    });
    await openMissIncident(tx, run, {
      originalIntentId: leg.intentId,
      how,
      filled: leg.filled.toString(),
      ended,
      outcome: `${reason}, so nothing is resent.`,
      reason,
      batchOrderId: m?.batchOrderId,
    });
    return;
  }
  await recordOrderNote(tx, leg.intentId, {
    kind: RESEND_KIND,
    resendIntentId: placed,
    quantity: decision.quantity.toString(),
    brokerFilled: decision.brokerFilled.toString(),
    ordered: leg.quantity.toString(),
    how,
    ...(m ? { batchOrderId: m.batchOrderId } : {}),
  });
  await recordOrderNote(tx, placed, {
    kind: RESEND_OF_KIND,
    originalIntentId: leg.intentId,
    filled: leg.filled.toString(),
    ordered: leg.quantity.toString(),
    ended,
    how,
    ...(m ? { batchOrderId: m.batchOrderId } : {}),
  });
  await openMissIncident(tx, run, {
    originalIntentId: leg.intentId,
    how,
    filled: leg.filled.toString(),
    ended,
    outcome: `The ${decision.quantity.toString()} left was sent again as a market day order; nothing more is sent if it also falls short.`,
    resendIntentId: placed,
    batchOrderId: m?.batchOrderId,
  });
  i.logger.info(
    {
      event: 'open_batch.resend',
      runtimeId: run.id,
      intentId: leg.intentId,
      resendIntentId: placed,
      quantity: decision.quantity.toString(),
      how,
    },
    'open batch order left short; remainder resent',
  );
}

/**
 * Places the resend in the cycle: an Exit as the next Exit round (the planner
 * has just re-armed Exit for what is still held), an Entry as the next Entry
 * batch. Other legs of that round or batch are left out. Returns the order
 * recorded, `wait` when nothing could be recorded this pass, or `moved_on`
 * when the cycle no longer has a place for it.
 */
async function placeResend(
  i: ResendStepInput,
  leg: LegRecord,
  quantity: Decimal,
): Promise<string | 'wait' | 'moved_on'> {
  const { plan, definition: def, now } = i;
  const cycle = plan.cycle;
  if (plan.flatten || cycle.flattened) return 'moved_on';
  const saved = {
    status: cycle.status,
    exitTriggeredAt: cycle.exitTriggeredAt,
    exitRound: cycle.exitRound,
    entryBatches: cycle.entryBatches,
    skipped: [...cycle.skipped],
    notes: [...plan.notes],
  };
  let attempt: number;
  if (leg.phase === 'exit') {
    // Still working other legs of this round: wait for them.
    if (cycle.status === 'exit_working' && cycle.exitRound === leg.attempt) return 'wait';
    const round = cycle.exitRound;
    const taken = i.cycle.legs.some((l) => l.phase === 'exit' && l.attempt === round);
    if (cycle.status !== 'open' || round !== leg.attempt + 1 || taken) return 'moved_on';
    attempt = round;
    cycle.status = 'exit_working';
    cycle.exitTriggeredAt = now;
    for (const o of def.exit.orders)
      if (o.id !== leg.legId) cycle.skipped.push(legKey('exit', o.id, attempt));
  } else {
    const aborted = cycle.status === 'aborted' && plan.notes.includes('aborted');
    if (leg.attempt !== cycle.entryBatches) return 'moved_on';
    if (cycle.status === 'closed' || (cycle.status === 'aborted' && !aborted)) return 'moved_on';
    if (aborted) {
      cycle.status = 'entry_working';
      plan.notes = plan.notes.filter((n) => n !== 'aborted');
    }
    cycle.entryBatches += 1;
    attempt = cycle.entryBatches;
    for (const o of def.entry.orders)
      if (o.id !== leg.legId) cycle.skipped.push(legKey('entry', o.id, attempt));
  }
  const phase = leg.phase === 'entry' ? 'entry' : 'exit';
  const planned: PlannedLeg = {
    key: legKey(phase, leg.legId, attempt),
    legId: leg.legId,
    phase,
    attempt,
    dueAt: now,
    reference: { kind: 'trigger', phase },
  };
  const intentId = await i.place(planned, quantity);
  if (!intentId) {
    cycle.status = saved.status;
    cycle.exitTriggeredAt = saved.exitTriggeredAt;
    cycle.exitRound = saved.exitRound;
    cycle.entryBatches = saved.entryBatches;
    cycle.skipped = saved.skipped;
    plan.notes = saved.notes;
    return 'wait';
  }
  return intentId;
}

/**
 * The late-fill race (brief): a short order already resent that the broker
 * then reports more filled on. The resend is canceled if still working, and
 * the run's incident says so; both are never booked silently.
 */
async function lateFillGuard(
  i: ResendStepInput,
  leg: LegRecord,
  f: BatchResendFacts,
  resent: Record<string, unknown>,
) {
  if (f.notes.has(LATE_FILL_KIND)) return;
  const before = new Decimal(String(resent.brokerFilled ?? '0'));
  if (f.member || !leg.filled.gt(before)) return;
  const { tx } = i;
  const resendId = String(resent.resendIntentId);
  const reason = `The original order reported ${leg.filled.minus(before).toString()} more filled after it was resent`;
  const target = await requestCancel(tx, resendId, 'app', reason);
  if (target) {
    try {
      await i.broker.cancelOrder(target.accountId, target.brokerOrderId);
    } catch (e) {
      if (!(e instanceof BrokerUnavailableError)) throw e;
    }
  }
  await recordOrderNote(tx, leg.intentId, {
    kind: LATE_FILL_KIND,
    filled: leg.filled.toString(),
    before: before.toString(),
    resendIntentId: resendId,
  });
  await tellIncident(
    i,
    leg.intentId,
    `${reason}; the resend was canceled where still working. Check the position.`,
    'note',
  );
}

/** Tells a resend's outcome once: filled resolves the incident; short or failed says nothing more goes. */
async function followUp(
  i: ResendStepInput,
  leg: LegRecord,
  f: BatchResendFacts,
  originalIntentId: string,
) {
  if (f.notes.has(RESEND_DONE_KIND) || !TERMINAL.includes(leg.state)) return;
  const { tx, run } = i;
  const filled = leg.state === 'filled' || leg.filled.gte(leg.quantity);
  await recordOrderNote(tx, leg.intentId, {
    kind: RESEND_DONE_KIND,
    outcome: filled ? 'filled' : leg.state,
    filled: leg.filled.toString(),
    quantity: leg.quantity.toString(),
  });
  const incidentId = await missIncident(tx, run, originalIntentId);
  if (filled) {
    if (incidentId)
      await resolveIncident(tx, {
        userId: run.userId,
        incidentId,
        by: 'system',
        event: 'auto_closed',
        note: `The resend filled ${leg.filled.toString()}.`,
      });
    return;
  }
  await tellIncident(
    i,
    originalIntentId,
    `The resend ended ${leg.state} with ${leg.filled.toString()} of ${leg.quantity.toString()} filled. Nothing more is sent.`,
    'gave_up',
    incidentId,
  );
}

async function tellIncident(
  i: ResendStepInput,
  originalIntentId: string,
  note: string,
  kind: 'note' | 'gave_up',
  known?: string | undefined,
) {
  const { tx, run } = i;
  const incidentId = known ?? (await missIncident(tx, run, originalIntentId));
  const w = await orderWords(tx, originalIntentId);
  if (incidentId)
    await recordIncidentEvent(tx, {
      userId: run.userId,
      incidentId,
      kind,
      actor: 'system',
      note,
    });
  await notify(tx, {
    userId: run.userId,
    kind: 'order_canceled',
    title: `${run.strategyName}: ${w.side} ${w.symbol} at the open not completed`,
    body: note,
    link: `/execution/strategy/${run.strategyId}`,
    resourceType: incidentId ? 'execution_incident' : 'order_intent',
    resourceId: incidentId ?? originalIntentId,
    dedupeKey: `open_batch_resend:${originalIntentId}:${kind}`,
  });
}
