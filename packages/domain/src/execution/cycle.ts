import Decimal from 'decimal.js';
import { nextTradingDay, nyDate, regularSession } from '../market/calendar';
import type { Truth } from '../strategy/evaluate';
import type { RiskSizing } from '../strategy/risk-exits';
import type { PhaseEvent, PhaseName, PlannedOrder, StrategyDefinition } from '../strategy/schema';
import { extendedHoursEligible } from '../strategy/extended-hours';
import { relativeDelaySeconds } from '../strategy/timing';
import { timeStopReached } from '../strategy/schedule';
import type { Slot as StrategySlot } from '../strategy/selection';
import type { OrderState } from './order-state';
import type { Direction } from './sizing';
import { exitFiresDirectly, initialTriggerState, stepTrigger, type TriggerState } from './trigger';

/**
 * The Entry-first, Exit-second cycle (Design v1.0 §6.7–6.9) as a pure planner.
 * The paper runtime rebuilds a cycle's state from its durable records on every
 * pass and asks `planCycle` what to do next, so a restarted worker makes the
 * same decisions and never places a leg twice. It follows the same rules as
 * the back-test engine: timing, multi-leg policies and timeouts, the Entry
 * milestone, and re-arming Exit while something is still held.
 */

export type LegPhase = PhaseName | 'flatten';
export type CycleStatus = 'entry_working' | 'open' | 'exit_working' | 'closed' | 'aborted';

/** One placed order of a cycle, as recorded. */
export interface LegRecord {
  legId: string;
  phase: LegPhase;
  /** Entry batch (pyramiding) or Exit round; 1 for the first. */
  attempt: number;
  intentId: string;
  instrumentId: string;
  direction: Direction;
  state: OrderState;
  quantity: Decimal;
  filled: Decimal;
  /** Epoch ms when the order became eligible and was placed. */
  placedAt: number;
  /** When it could first trade: placement, or the next open if the market was closed. */
  activeFrom: number;
  /**
   * When the leg timeout's clock starts (N475): the broker's acceptance, or the
   * send when no acceptance is known yet. `null`: not sent yet, so no leg
   * timeout runs (an unsent order ends at the close of its session instead).
   * Left out, the clock falls back to `activeFrom`.
   */
  timeoutFrom?: number | null | undefined;
  /** `market` orders get the longer market timeout (N475); anything else the strategy's. */
  orderType?: string | undefined;
  firstFillAt?: number | undefined;
  filledAt?: number | undefined;
  cancelRequested: boolean;
}

/** What the runtime stores for a cycle between passes. */
export interface CycleState {
  status: CycleStatus;
  entryTriggeredAt?: number | undefined;
  /** Trigger time of the current Exit round. */
  exitTriggeredAt?: number | undefined;
  positionOpenedAt?: number | undefined;
  entryBatches: number;
  exitRound: number;
  /** Keys of legs that will never be placed (see `legKey`). */
  skipped: string[];
  flattened: boolean;
  exitTrigger: TriggerState;
  /** The universe member or leg this cycle holds (v1.2 Selection groups and per-leg conditions). */
  slot?: StrategySlot | undefined;
  /** Why the current Exit round started, when not the Exit condition (v1.2). */
  exitReason?:
    | 'rebalance'
    | 'time_stop'
    | 'atr_stop'
    | 'expected_move'
    | 'trailing_stop'
    | 'session_end'
    | 'strategy_trailing_stop'
    | 'option_target'
    | 'option_dte'
    | 'closed_before_expiry'
    | 'expired_worthless'
    | 'assigned'
    | 'dividend_risk'
    | undefined;
  /** The entry group that opened it (v1.2 item 8); absent for the strategy's own Entry. */
  group?: string | undefined;
  /** ATR stop (v1.2 item 9): the ATR when Entry was decided, fixing the stop level. */
  atrAtEntry?: string | undefined;
  /** Expected-move exit (ADR 0053): the options expected move when Entry was decided. */
  moveAtEntry?: string | undefined;
  /** Trailing stop (ADR 0059): the best daily close since Entry filled, from the entry price. */
  trailPeak?: string | undefined;
  /** Off best close since entry (N217): each holding's best close and the close last checked. */
  peaks?: Record<string, { peak: string; close: string; at?: number }> | undefined;
  /** Trading days since Entry first filled, as of the last Check Exit (N221). */
  daysHeld?: number | undefined;
  /** ATR(period) and expected moves when Entry was decided, by instrument (N221). */
  atrsAtEntry?: Record<string, Record<string, string>> | undefined;
  movesAtEntry?: Record<string, Record<string, string>> | undefined;
  /**
   * Risk-based sizing per Entry leg id (v1.2 item 9): how the quantity was
   * worked out, or why nothing was placed (`no_atr`, `zero_quantity`).
   */
  sizing?: Record<string, Partial<RiskSizing> & { skipped?: string }> | undefined;
  /**
   * N577: legs waiting for a price, by leg key: when the session first found
   * none (epoch ms). A leg waits instead of being skipped, and is refused with
   * a record once it has waited `NO_PRICE_WAIT_MS` in the session.
   */
  noPriceSince?: Record<string, number> | undefined;
  /**
   * N764 (O-042): a Selection pick met but not funded: buying power or the
   * strategy's exposure room ran out at the higher-ranked picks. No order was
   * placed; `needed` is what its Entry would have cost and `left` what remained.
   */
  notFunded?: { at: number; when: 'close' | 'open'; needed: string; left: string } | undefined;
}

export const legKey = (phase: LegPhase, legId: string, attempt: number) =>
  `${phase}:${legId}:${attempt}`;

export function newCycleState(entryTriggeredAt: number | undefined): CycleState {
  return {
    status: 'entry_working',
    entryTriggeredAt,
    entryBatches: 1,
    exitRound: 1,
    skipped: [],
    flattened: false,
    exitTrigger: initialTriggerState(false),
  };
}

export type LegReference =
  | { kind: 'trigger'; phase: PhaseName }
  | { kind: 'event'; event: PhaseEvent; legKey?: string | undefined }
  | { kind: 'leg'; legKey: string; event: 'submitted' | 'filled' }
  | { kind: 'time' };

export interface PlannedLeg {
  key: string;
  legId: string;
  phase: PhaseName;
  attempt: number;
  /** When the leg became due, epoch ms. */
  dueAt: number;
  /** The durable event the due time came from (§6.8). */
  reference: LegReference;
}

export interface CycleInput {
  definition: StrategyDefinition;
  cycle: CycleState;
  legs: readonly LegRecord[];
  /** Signed quantity held per instrument from this cycle's fills. */
  positions: ReadonlyMap<string, Decimal>;
  now: number;
  /** Truth of the Exit condition on data that is new since the last pass. */
  exitTruth?: { truth: Truth } | undefined;
  /** Whether Check Exit is due on this pass (ADR 0073); the time stop waits for it. Default true. */
  exitDue?: boolean | undefined;
  /** Exit now because a rebalance no longer selects this slot (v1.2 items 1, 2). */
  forceExit?:
    | 'rebalance'
    | 'atr_stop'
    | 'expected_move'
    | 'trailing_stop'
    | 'option_target'
    | 'option_dte'
    | undefined;
  /**
   * Flatten at session end (N256): this is the session's final pass, so
   * whatever the cycle holds closes now with market orders, unconditionally.
   */
  sessionEnd?: boolean | undefined;
  /**
   * The strategy trailing stop fired (N290, ADR 0099): close whatever the
   * cycle holds now, the same way as at session end.
   */
  strategyStop?: boolean | undefined;
  /**
   * Expiry day (options brief v0.2 §8.3, ADR 0123): a contract the cycle holds
   * expires today and it is past 15:00 New York time, so what the cycle holds
   * closes now, the same way as at session end.
   */
  expiryClose?: boolean | undefined;
  /**
   * Phase O2 (§8.3): a short leg of the cycle's combo was assigned, so what
   * the cycle holds (the rest of the combo and the delivered shares) closes
   * in the regular session, the same way as at session end.
   */
  assigned?: boolean | undefined;
  /**
   * Phase O2 (§7.5): a short call of the cycle's combo is likely to be
   * exercised early for tomorrow's dividend, so the combo closes now.
   */
  dividendClose?: boolean | undefined;
  /**
   * Phase O3: the cycle is rolling its options (closing them and opening later
   * ones from the Entry's rules), so it stays open while it holds nothing.
   * Absent for every other cycle, which closes exactly as before.
   */
  rolling?: boolean | undefined;
}

export interface CyclePlan {
  cycle: CycleState;
  /** Legs to size, risk-check and place now. */
  submit: PlannedLeg[];
  /** Legs that will become due later, with their due time. */
  scheduled: PlannedLeg[];
  cancel: {
    intentId: string;
    reason:
      | 'leg_timeout'
      | 'not_sent'
      | 'leg_failed'
      | 'session_end'
      | 'strategy_trailing_stop'
      | 'closed_before_expiry'
      | 'assigned'
      | 'dividend_risk';
  }[];
  /** Create closing orders for whatever the cycle still holds. */
  flatten: boolean;
  /** Notable things for the timeline and notifications. */
  notes: CycleNote[];
  /** Phase event times known so far. */
  events: Partial<Record<PhaseEvent, number>>;
}

export type CycleNote =
  | 'entry_triggered_exit'
  | 'position_opened'
  | 'entry_incomplete'
  | 'exit_triggered'
  | 'exit_incomplete'
  | 'leg_failed'
  | 'flattening'
  | 'session_end'
  | 'strategy_trailing_stop'
  | 'closed_before_expiry'
  | 'assigned'
  | 'dividend_risk'
  | 'closed'
  | 'aborted';

type LegStatus = 'waiting' | 'working' | 'filled' | 'partial' | 'failed' | 'canceled' | 'skipped';
const DONE: readonly LegStatus[] = ['filled', 'partial', 'failed', 'canceled', 'skipped'];

function statusOf(r: LegRecord | undefined, skipped: boolean): LegStatus {
  if (!r) return skipped ? 'skipped' : 'waiting';
  switch (r.state) {
    case 'filled':
      return 'filled';
    case 'canceled':
    case 'expired':
      return r.filled.gt(0) ? 'partial' : 'canceled';
    case 'rejected':
    case 'failed':
      return r.filled.gt(0) ? 'partial' : 'failed';
    default:
      return 'working';
  }
}

/** Legs of a phase in submission order (§6.7). */
export function legOrderFor(def: StrategyDefinition, phase: PhaseName): PlannedOrder[] {
  const orders = def[phase].orders;
  if (def.execution.multiLegPolicy === 'concurrent' || !def.execution.legOrder) return orders;
  const rank = new Map(def.execution.legOrder.map((id, i) => [id, i]));
  return [...orders].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

/**
 * Whether a leg is sent as an extended-hours order (§6.8). The strategy's
 * market-hours policy is the one switch (ADR 0049): under "extended hours if
 * supported", a leg placed outside the regular session is, when its account
 * trades extended hours and the order is one brokers take there: a day limit
 * order. Anything else waits for the regular session, as under "queue".
 */
export function sendsExtendedHours(
  order: Pick<PlannedOrder, 'orderType' | 'timeInForce'>,
  policy: StrategyDefinition['execution']['marketHoursPolicy'],
  regularSessionOpen: boolean,
  accountExtendedHours: boolean,
): boolean {
  return (
    policy === 'extended_if_supported' &&
    !regularSessionOpen &&
    extendedHoursEligible(order, accountExtendedHours)
  );
}

/** Whether the regular NYSE session is open at `t`. */
export function regularSessionOpenAt(t: number): boolean {
  const session = regularSession(nyDate(new Date(t)));
  return !!session && t >= Date.parse(session.open) && t < Date.parse(session.close);
}

/** N475: why an order queued for a session that ended without it being sent was canceled. */
export const NOT_SENT_REASON = 'Not sent before the close';

/** N475: a market order's leg timeout is at least this long, from acceptance. */
export const MARKET_LEG_TIMEOUT_SEC = 180;

/**
 * N475: how long an order may work before the leg timeout cancels it. Limit
 * (and other) orders keep the strategy's `legTimeoutSec`; market orders get at
 * least 180 s, since Alpaca paper took up to 108 s to fill them at the Dec 1 open.
 */
export function legTimeoutMs(orderType: string | undefined, legTimeoutSec: number): number {
  const sec =
    orderType === 'market' ? Math.max(legTimeoutSec, MARKET_LEG_TIMEOUT_SEC) : legTimeoutSec;
  return sec * 1000;
}

/**
 * N475: when an order's leg-timeout clock starts: the broker's acceptance time,
 * else the time it was sent, else undefined (never sent: no clock). Never the
 * open or the decision time of an order queued while the market was closed.
 */
export function legTimeoutStart(o: {
  acknowledgedAt?: Date | number | null | undefined;
  submittedAt?: Date | number | null | undefined;
}): number | undefined {
  const t = (v: Date | number | null | undefined) =>
    v === null || v === undefined ? undefined : typeof v === 'number' ? v : v.getTime();
  return t(o.acknowledgedAt) ?? t(o.submittedAt);
}

/**
 * N475: an order still not sent when the regular session it was waiting for
 * closes is canceled before submit (a day order that never went out).
 */
export function unsentExpired(activeFrom: number, now: number): boolean {
  const session = regularSession(nyDate(new Date(activeFrom)));
  return !!session && now >= Date.parse(session.close);
}

/** N647: why a state machine's market order still working after its session was canceled. */
export const NOT_FILLED_BY_CLOSE_REASON = 'Not filled by the close';

/**
 * N647: how long after the close a state machine's market order may still show
 * as working before the app cancels it. Alpaca expires a day order at the close
 * itself; this only frees a transition whose broker never reported the expiry.
 */
export const MARKET_CLOSE_GRACE_SEC = 15 * 60;

/**
 * N647: whether a market order sent at `sentAt` has outlived the regular
 * session it was sent into (or, sent while closed, the next one), plus the
 * grace. A state machine's market order is never timed out during the session.
 */
export function marketSessionOver(sentAt: number, now: number): boolean {
  const active = activeFromFor(sentAt, 'queue');
  if (active === undefined) return false;
  const session = regularSession(nyDate(new Date(active)));
  return !!session && now >= Date.parse(session.close) + MARKET_CLOSE_GRACE_SEC * 1000;
}

/** When an order placed at `t` can first trade, under the market-hours policy. */
export function activeFromFor(
  t: number,
  policy: StrategyDefinition['execution']['marketHoursPolicy'],
): number | undefined {
  const day = nyDate(new Date(t));
  const session = regularSession(day);
  if (session && t >= Date.parse(session.open) && t < Date.parse(session.close)) return t;
  if (policy === 'cancel') return undefined;
  const next =
    session && t < Date.parse(session.open) ? session : regularSession(nextTradingDay(day));
  return next ? Date.parse(next.open) : undefined;
}

interface Slot {
  order: PlannedOrder;
  phase: PhaseName;
  attempt: number;
  key: string;
  record: LegRecord | undefined;
  status: LegStatus;
}

export function planCycle(input: CycleInput): CyclePlan {
  const { definition: def, legs, positions, now } = input;
  const ex = def.execution;
  const cycle: CycleState = structuredClone(input.cycle);
  const plan: CyclePlan = {
    cycle,
    submit: [],
    scheduled: [],
    cancel: [],
    flatten: false,
    notes: [],
    events: {},
  };
  const byKey = new Map(legs.map((l) => [legKey(l.phase, l.legId, l.attempt), l]));
  const skipped = new Set(cycle.skipped);
  const slot = (order: PlannedOrder, phase: PhaseName, attempt: number): Slot => {
    const key = legKey(phase, order.id, attempt);
    const record = byKey.get(key);
    return { order, phase, attempt, key, record, status: statusOf(record, skipped.has(key)) };
  };
  const entrySlots = (): Slot[] => {
    const out: Slot[] = [];
    for (let b = 1; b <= cycle.entryBatches; b++)
      for (const o of legOrderFor(def, 'entry')) out.push(slot(o, 'entry', b));
    return out;
  };
  const exitSlots = (): Slot[] =>
    legOrderFor(def, 'exit').map((o) => slot(o, 'exit', cycle.exitRound));
  const flattenLegs = legs.filter((l) => l.phase === 'flatten');
  const flattenDone = flattenLegs.every((l) => DONE.includes(statusOf(l, false)));
  const flat = () => [...positions.values()].every((q) => q.isZero());

  // Phase events from the records (§6.8 reference events).
  const entryRecords = legs.filter((l) => l.phase === 'entry');
  const min = (xs: (number | undefined)[]) => {
    const v = xs.filter((x): x is number => x !== undefined);
    return v.length ? Math.min(...v) : undefined;
  };
  const events = plan.events;
  if (cycle.entryTriggeredAt !== undefined) events.entry_trigger = cycle.entryTriggeredAt;
  const submitted = min(entryRecords.map((l) => l.placedAt));
  if (submitted !== undefined) events.entry_submitted = submitted;
  const partial = min(entryRecords.map((l) => l.firstFillAt));
  if (partial !== undefined) events.entry_partial_fill = partial;
  const allEntry = entrySlots();
  if (allEntry.length > 0 && allEntry.every((s) => s.status === 'filled')) {
    events.entry_full_fill = Math.max(...allEntry.map((s) => s.record?.filledAt ?? now));
  }
  if (cycle.positionOpenedAt !== undefined) events.position_opened = cycle.positionOpenedAt;

  const legEvent = (legId: string, event: 'submitted' | 'filled'): [number, string] | undefined => {
    // The latest placement of that leg in this cycle.
    const recs = legs
      .filter((l) => l.legId === legId && l.phase !== 'flatten')
      .sort((a, b) => b.attempt - a.attempt || (a.phase === 'exit' ? -1 : 1));
    const r = recs[0];
    if (!r) return undefined;
    const t = event === 'submitted' ? r.placedAt : r.filledAt;
    return t === undefined ? undefined : [t, legKey(r.phase, r.legId, r.attempt)];
  };

  /** Due time of a waiting leg, if its timing can be resolved yet. */
  const dueOf = (
    s: Slot,
    triggeredAt: number | undefined,
  ): { at: number; reference: LegReference } | undefined => {
    const t = s.order.timing;
    const needsTrigger = t.mode === 'immediate' || !def.execution.timingOnly;
    if (needsTrigger && triggeredAt === undefined) return undefined;
    if (t.mode === 'immediate')
      return { at: triggeredAt ?? now, reference: { kind: 'trigger', phase: s.phase } };
    if (t.mode === 'exact') return { at: Date.parse(t.at), reference: { kind: 'time' } };
    const delay = relativeDelaySeconds(t) * 1000;
    if (t.reference.kind === 'phase') {
      const at = events[t.reference.event];
      return at === undefined
        ? undefined
        : { at: at + delay, reference: { kind: 'event', event: t.reference.event } };
    }
    const found = legEvent(t.reference.legId, t.reference.event);
    return found
      ? {
          at: found[0] + delay,
          reference: { kind: 'leg', legKey: found[1], event: t.reference.event },
        }
      : undefined;
  };

  const multiLeg = (phase: PhaseName) => def[phase].orders.length > 1;

  /** A leg ended without filling completely: apply the multi-leg policy (§6.7). */
  const onLegProblem = (slots: Slot[], failed: Slot) => {
    if (!multiLeg(failed.phase)) return;
    if (!plan.notes.includes('leg_failed')) plan.notes.push('leg_failed');
    if (ex.onLegFailure === 'leave_and_alert') return;
    for (const other of slots) {
      if (other === failed) continue;
      if (other.status === 'waiting') {
        skipped.add(other.key);
        other.status = 'skipped';
      }
      if (other.status === 'working' && other.record && !other.record.cancelRequested) {
        if (!plan.cancel.some((c) => c.intentId === other.record?.intentId))
          plan.cancel.push({ intentId: other.record.intentId, reason: 'leg_failed' });
      }
    }
    if (ex.onLegFailure === 'flatten_filled' && !cycle.flattened) {
      cycle.flattened = true;
      plan.flatten = true;
      plan.notes.push('flattening');
    }
  };

  const handleProblems = (slots: Slot[]) => {
    for (const s of slots) {
      if (s.status === 'partial' || s.status === 'failed' || s.status === 'canceled')
        onLegProblem(slots, s);
    }
  };

  // 1. Leg timeouts on multi-leg phases (§6.7, decision of 2026-10-04: 60 s then cancel),
  //    timed from the broker's acceptance, 180 s for market orders (N475).
  for (const s of [...allEntry, ...exitSlots()]) {
    const r = s.record;
    if (s.status !== 'working' || !r || r.cancelRequested || !multiLeg(s.phase)) continue;
    if (r.timeoutFrom === null) {
      if (unsentExpired(r.activeFrom, now))
        plan.cancel.push({ intentId: r.intentId, reason: 'not_sent' });
      continue;
    }
    const from = r.timeoutFrom ?? r.activeFrom;
    if (now - from > legTimeoutMs(r.orderType, ex.legTimeoutSec))
      plan.cancel.push({ intentId: r.intentId, reason: 'leg_timeout' });
  }

  // 2. Failed legs, then due legs.
  const schedule = (slots: Slot[], triggeredAt: number | undefined) => {
    handleProblems(slots);
    let prev: Slot | undefined;
    for (const s of slots) {
      const blockedByPrev =
        prev !== undefined &&
        ((ex.multiLegPolicy === 'after_prior_fill' && prev.status !== 'filled') ||
          (ex.multiLegPolicy === 'sequential' && prev.status === 'waiting'));
      if (s.status === 'waiting' && !blockedByPrev) {
        const due = dueOf(s, triggeredAt);
        if (due) {
          const leg: PlannedLeg = {
            key: s.key,
            legId: s.order.id,
            phase: s.phase,
            attempt: s.attempt,
            dueAt: due.at,
            reference: due.reference,
          };
          if (due.at <= now) {
            plan.submit.push(leg);
            // Placed this pass, so later sequential legs are no longer blocked by it.
            s.status = 'working';
          } else plan.scheduled.push(leg);
        }
      }
      prev = s;
    }
  };

  if (cycle.status !== 'closed' && cycle.status !== 'aborted') {
    schedule(allEntry, cycle.entryTriggeredAt);
  }

  // 3. Settle Entry: the milestone opens the position (§6.9).
  const settleEntry = () => {
    const slots = entrySlots().map((s) => {
      const placed = plan.submit.find((p) => p.key === s.key);
      return placed ? { ...s, status: 'working' as LegStatus } : s;
    });
    const done = slots.every((s) => DONE.includes(s.status));
    const anyFill = slots.some((s) => (s.record?.filled ?? new Decimal(0)).gt(0));
    if (cycle.status === 'entry_working') {
      if (done && !anyFill && flattenLegs.length === 0) {
        cycle.status = 'aborted';
        plan.notes.push('aborted');
        return;
      }
      const milestone = ex.entryMilestone === 'partial_fill' ? anyFill : done && anyFill;
      if (milestone) {
        cycle.status = 'open';
        const lastFill = Math.max(
          0,
          ...slots.map((s) => s.record?.filledAt ?? s.record?.firstFillAt ?? 0),
        );
        cycle.positionOpenedAt = lastFill || now;
        events.position_opened = cycle.positionOpenedAt;
        plan.notes.push('position_opened');
        if (
          slots.some(
            (s) => s.status === 'partial' || s.status === 'failed' || s.status === 'canceled',
          )
        )
          plan.notes.push('entry_incomplete');
      }
    }
  };
  settleEntry();

  // 4. Exit: watch the condition once the position is open, then place Exit legs.
  // A slot's Exit has no trigger: it exits on any bar its condition is true (ADR 0049).
  if (cycle.status === 'open' && input.exitTruth) {
    const exitTrigger = def.exit.trigger;
    const fires = exitTrigger
      ? stepTrigger(cycle.exitTrigger, input.exitTruth.truth, now, exitTrigger)
      : exitFiresDirectly(input.exitTruth.truth);
    if (fires) {
      cycle.status = 'exit_working';
      cycle.exitTriggeredAt = now;
      plan.notes.push('exit_triggered');
    }
  }
  // A rebalance or the time stop exits too, by OR with the condition (v1.2).
  if (cycle.status === 'open') {
    const reason = input.forceExit
      ? input.forceExit
      : input.exitDue !== false && timeStopReached(def, events.entry_partial_fill, now)
        ? 'time_stop'
        : undefined;
    if (reason) {
      cycle.status = 'exit_working';
      cycle.exitTriggeredAt = now;
      cycle.exitReason = reason;
      plan.notes.push('exit_triggered');
    }
  }
  // Flatten at session end (N256), after Exit when: what is still held closes
  // with market orders; legs not yet sent never go, and working ones are canceled.
  // The strategy trailing stop (N290) closes everything the same way.
  const flattenReason = input.sessionEnd
    ? ('session_end' as const)
    : input.strategyStop
      ? ('strategy_trailing_stop' as const)
      : input.expiryClose
        ? ('closed_before_expiry' as const)
        : input.assigned
          ? ('assigned' as const)
          : input.dividendClose
            ? ('dividend_risk' as const)
            : undefined;
  if (
    flattenReason &&
    !cycle.flattened &&
    cycle.status !== 'closed' &&
    cycle.status !== 'aborted' &&
    !flat()
  ) {
    for (const s of [...allEntry, ...exitSlots()]) {
      if (s.status === 'waiting') {
        skipped.add(s.key);
        s.status = 'skipped';
      } else if (s.status === 'working' && s.record && !s.record.cancelRequested) {
        if (!plan.cancel.some((c) => c.intentId === s.record?.intentId))
          plan.cancel.push({ intentId: s.record.intentId, reason: flattenReason });
      }
    }
    plan.submit = plan.submit.filter((l) => !skipped.has(l.key));
    plan.scheduled = plan.scheduled.filter((l) => !skipped.has(l.key));
    cycle.flattened = true;
    cycle.status = 'exit_working';
    cycle.exitTriggeredAt ??= now;
    cycle.exitReason = flattenReason;
    plan.flatten = true;
    plan.notes.push(flattenReason);
  } else if (input.strategyStop && cycle.status === 'entry_working' && flat()) {
    // Nothing filled yet: the stop also keeps this cycle's Entry from opening a position.
    for (const s of allEntry) {
      if (s.status === 'waiting') {
        skipped.add(s.key);
        s.status = 'skipped';
      } else if (s.status === 'working' && s.record && !s.record.cancelRequested) {
        if (!plan.cancel.some((c) => c.intentId === s.record?.intentId))
          plan.cancel.push({ intentId: s.record.intentId, reason: 'strategy_trailing_stop' });
      }
    }
    plan.submit = plan.submit.filter((l) => !skipped.has(l.key));
    plan.scheduled = plan.scheduled.filter((l) => !skipped.has(l.key));
  }
  if (cycle.status === 'open' || cycle.status === 'exit_working') {
    const slots = exitSlots();
    schedule(slots, cycle.status === 'exit_working' ? cycle.exitTriggeredAt : undefined);
    // A timing-only Exit leg can go before the Exit condition does.
    if (
      cycle.status === 'open' &&
      slots.some((s) => s.status !== 'waiting' && s.status !== 'skipped')
    )
      cycle.status = 'exit_working';
  }

  // 5. Close, or re-arm Exit while something is still held.
  if (cycle.status === 'open' || cycle.status === 'exit_working') {
    const exits = exitSlots().map((s) =>
      plan.submit.some((p) => p.key === s.key) ? { ...s, status: 'working' as LegStatus } : s,
    );
    const exitDone = exits.length > 0 && exits.every((s) => DONE.includes(s.status));
    const entryDone = entrySlots().every(
      (s) => DONE.includes(s.status) && !plan.submit.some((p) => p.key === s.key),
    );
    if (
      flat() &&
      entryDone &&
      flattenDone &&
      !plan.flatten &&
      !input.rolling &&
      (exitDone || flattenLegs.length > 0)
    ) {
      cycle.status = 'closed';
      plan.notes.push('closed');
    } else if (cycle.status === 'exit_working' && exitDone && flattenDone && !plan.flatten) {
      cycle.status = 'open';
      cycle.exitRound += 1;
      cycle.exitTriggeredAt = undefined;
      cycle.exitTrigger = initialTriggerState(false);
      plan.notes.push('exit_incomplete');
    }
  }
  if (
    cycle.status === 'entry_working' &&
    flattenLegs.length > 0 &&
    flattenDone &&
    !plan.flatten &&
    flat()
  ) {
    cycle.status = 'closed';
    plan.notes.push('closed');
  }

  cycle.skipped = [...skipped];
  return plan;
}

// ---------------------------------------------------------------------------
// Entry: the one decision both engines make on each evaluation (§6.9, ADR 0049).
// ---------------------------------------------------------------------------

export interface RuntimeTriggerState {
  entryTrigger: TriggerState;
  /** Timing-only exact Entry legs already used to open a cycle. */
  exactUsed: string[];
}

export const newRuntimeTriggerState = (): RuntimeTriggerState => ({
  entryTrigger: initialTriggerState(),
  exactUsed: [],
});

export interface EntryInput {
  /** The strategy, or the entry group's definition. */
  definition: StrategyDefinition;
  state: RuntimeTriggerState;
  /** Active cycles of the whole strategy (every entry group), oldest first. */
  active: readonly { id: string; cycle: CycleState }[];
  now: number;
  /** Truth of the Entry condition on new data, if there is any. */
  entryTruth?: { truth: Truth } | undefined;
  /** New entries are halted (daily loss, drawdown, kill switch or pause). */
  halted: boolean;
  /** The strategy has several entry groups: one position at a time, never flipped (v1.2 item 8). */
  severalGroups?: boolean | undefined;
}

export type EntryDecision =
  | { kind: 'none' }
  | { kind: 'new_cycle'; triggered: boolean }
  | { kind: 'add_batch'; cycleId: string }
  /** A cycle a timed leg opened without the condition now has its Entry trigger too. */
  | { kind: 'trigger_cycle'; cycleId: string };

/**
 * Whether this evaluation starts a cycle, adds a pyramid batch, triggers a
 * cycle a timed leg opened, or does nothing. It is the single entry path of
 * a strategy without slots, in the back test and on paper alike: the Entry
 * trigger first, then a timing-only exact Entry leg that is due (§6.8), which
 * opens a cycle by itself when "Allow timed entries without conditions" is on.
 */
export function planEntry(input: EntryInput): {
  state: RuntimeTriggerState;
  decision: EntryDecision;
  /** Whether the Entry trigger fired on this evaluation (it may still do nothing). */
  fired: boolean;
} {
  const { definition: def, active, now } = input;
  const state = structuredClone(input.state);
  let decision: EntryDecision = { kind: 'none' };
  const fired = input.entryTruth
    ? stepTrigger(state.entryTrigger, input.entryTruth.truth, now, def.entry.trigger)
    : false;
  if (fired && !input.halted) {
    const mode = def.execution.reentry.mode;
    const current = active.at(-1);
    if (input.severalGroups) {
      if (active.length === 0) decision = { kind: 'new_cycle', triggered: true };
    } else if (
      current &&
      current.cycle.entryTriggeredAt === undefined &&
      current.cycle.status === 'entry_working'
    ) {
      decision = { kind: 'trigger_cycle', cycleId: current.id };
    } else if (active.length === 0 || mode === 'independent_cycles') {
      decision = { kind: 'new_cycle', triggered: true };
    } else if (
      mode === 'pyramid' &&
      current &&
      current.cycle.status === 'open' &&
      current.cycle.entryBatches < (def.execution.reentry.cap ?? 1)
    ) {
      decision = { kind: 'add_batch', cycleId: current.id };
    }
  }
  if (
    decision.kind === 'none' &&
    active.length === 0 &&
    !input.halted &&
    def.execution.timingOnly
  ) {
    const due = def.entry.orders.find(
      (o) =>
        o.timing.mode === 'exact' &&
        !state.exactUsed.includes(o.id) &&
        now >= Date.parse(o.timing.at),
    );
    if (due) {
      state.exactUsed.push(due.id);
      decision = { kind: 'new_cycle', triggered: false };
    }
  }
  return { state, decision, fired };
}
