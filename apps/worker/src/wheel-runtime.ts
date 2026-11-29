import {
  insertCycle,
  recordAudit,
  syncWheelSales,
  type WheelConfirmation,
  type ActiveCycle,
  type RuntimeState,
  type RuntimeWork,
  type Transaction,
} from '@tm/db';
import {
  expiryStage,
  legKey,
  newCycleState,
  nyDate,
  planWheel,
  regularSessionOpenAt,
  safetyCloseReason,
  wheelCash,
  wheelDecisionDue,
  wheelFactsLine,
  wheelLegs,
  blockRollDays,
  isWheelShaped,
  wheelRollDue,
  wheelStrikeFloor,
  type CyclePlan,
  type PlannedLeg,
  type PlannedOrder,
  type Quote,
  type RiskCheckInput,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import type { EquityLimits } from './equity-limits';
import {
  optionsState,
  placeOptionFlatten,
  placeOptionLeg,
  resolveSpec,
  type OptionPassContext,
} from './options-trading/orders';

/**
 * A Wheel run on paper (Wheel brief v0.5 §§5–6, ADR 0126; N404 to N406). The
 * run has one cycle for its whole life (G1), opened on its first pass, so
 * every fill of the run, assignments included, is that cycle's and its
 * positions are the run's book. Once a scheduled trading day (G2), with no
 * order of the run still working and no assignment awaiting the broker's
 * record (F7), it:
 *
 * 1. rolls a short contract only if the person set a roll and it is out of the
 *    money with that many days left (C2, O270): bought back now, sold again by
 *    the planner once it has closed;
 * 2. reads the book: shares, calls and puts open, cash net of open puts' and
 *    working orders' collateral (G3, O272);
 * 3. picks the put the put spec selects, and sizes puts and calls with the
 *    planner (§5); the call's strike never goes below the shares' average cost
 *    while the cost floor is on (§9.1, G8);
 * 4. sells them, each through the options path any options leg uses (quote
 *    gate, limit at the mid, one re-price, risk and account checks).
 *
 * What the rules runtime does around expiry doesn't apply: a Wheel's short
 * legs are held through expiry (C1, O271), it has no dividend watch (G6,
 * O277), and an assigned put's shares stay held (§6). Out-of-the-money shorts
 * that expire are settled at 0 by `settleExpiredOptions`; assignments are
 * inferred by `settleAssignedOptions` before this pass.
 */

const ZERO = new Decimal(0);

export interface WheelPassInput {
  tx: Transaction;
  work: RuntimeWork;
  /** This pass's copy of the run's state; saved by the caller. */
  state: RuntimeState;
  /** The options path; undefined while options trading is off (nothing is sold then). */
  octx: OptionPassContext | undefined;
  quoteFor: (instrumentId: string) => Promise<Quote | undefined>;
  now: Date;
  logger: Pick<Logger, 'info' | 'warn'>;
  limits: EquityLimits;
  /** Paused, halted or stopped: no new sale. */
  halted: boolean;
  account: () => Promise<RiskCheckInput['account']>;
  pendingGross: Decimal;
}

/** What the book holds of the Wheel's underlying and its contracts. */
export function wheelBook(work: RuntimeWork, underlyingId: string) {
  const shares = work.book.positions.get(underlyingId) ?? ZERO;
  const shareCost = work.book.costs?.get(underlyingId) ?? ZERO;
  let shortCalls = 0;
  let shortPuts = 0;
  const pledged: { strike: string; contracts: Decimal; multiplier: string }[] = [];
  const contracts: { id: string; quantity: Decimal }[] = [];
  for (const [id, q] of work.book.positions) {
    const ref = work.instruments.get(id);
    if (q.isZero() || ref?.option?.underlyingId !== underlyingId) continue;
    contracts.push({ id, quantity: q });
    if (q.gte(0)) continue;
    if (ref.option.right === 'call') shortCalls += q.abs().toNumber();
    else {
      shortPuts += q.abs().toNumber();
      pledged.push({
        strike: ref.option.strike,
        contracts: q.abs(),
        multiplier: ref.multiplier ?? '100',
      });
    }
  }
  return { shares, shareCost, shortCalls, shortPuts, pledged, contracts };
}

/** Cash the run's working orders hold: a sold put its strike, a buy its price (G3). */
function workingCash(work: RuntimeWork): Decimal {
  let cash = ZERO;
  for (const o of work.working) {
    const left = new Decimal(o.intent.quantity).minus(o.filledQuantity);
    if (left.lte(0)) continue;
    const ref = work.instruments.get(o.intent.instrumentId);
    const m = new Decimal(ref?.multiplier ?? 1);
    if (o.intent.side === 'sell_short' && ref?.option?.right === 'put')
      cash = cash.plus(left.times(ref.option.strike).times(m));
    else if (o.intent.direction === 'buy')
      cash = cash.plus(left.times(o.intent.limitPrice ?? o.intent.referencePrice).times(m));
  }
  return cash;
}

/** The run's one cycle (G1): the open one, or a new one on the first pass. */
async function wheelCycle(input: WheelPassInput): Promise<ActiveCycle | undefined> {
  const { tx, work, now } = input;
  const open = work.cycles.find((c) => c.cycle.status !== 'closed' && c.cycle.status !== 'aborted');
  if (open) return open;
  if (input.halted) return undefined;
  const cycle = { ...newCycleState(now.getTime()), status: 'open' as const };
  const id = await insertCycle(tx, {
    userId: work.userId,
    runtimeId: work.id,
    seq: work.nextSeq,
    cycle,
    at: now,
  });
  const c: ActiveCycle = {
    id,
    seq: work.nextSeq,
    cycle,
    legs: [],
    positions: new Map(),
    cash: ZERO,
    entries: new Map(),
    entryTriggerEventId: null,
    exitTriggerEventId: null,
  };
  work.nextSeq += 1;
  work.cycles.push(c);
  return c;
}

/**
 * Whether an assignment the app inferred still waits for the broker's record
 * (F7). One marked superseded (O275) paused the run; once a person resumes it,
 * it no longer holds the wheel.
 */
const awaitingConfirmation = (work: RuntimeWork) =>
  Object.values(work.state.options?.assigned ?? {}).some((a) => !a.confirmedAt && !a.superseded);

/** What the broker's record says of each of the cycle's assignments, by contract (O275). */
function confirmations(work: RuntimeWork, cycleId: string): Map<string, WheelConfirmation> {
  const out = new Map<string, WheelConfirmation>();
  for (const [key, a] of Object.entries(work.state.options?.assigned ?? {})) {
    if (!key.startsWith(`${cycleId}|`)) continue;
    out.set(a.symbol, a.superseded ? 'superseded' : a.confirmedAt ? 'confirmed' : 'awaiting');
  }
  return out;
}

export async function planWheelPass(input: WheelPassInput): Promise<void> {
  const { work, now, state, octx, tx } = input;
  const def = work.definition;
  // P1 (ADR 0127): a process in the Wheel's shape runs on the Wheel's planner.
  const proc = def.process;
  const { put, call } = wheelLegs(def);
  if (!proc || !put || !call || !octx || !isWheelShaped(def)) return;
  const putBlock = proc.blocks.find((b) => b.id === put.id);
  const callBlock = proc.blocks.find((b) => b.id === call.id);
  const wheel = { units: proc.units, costFloor: callBlock?.costFloor === true };
  const c = await wheelCycle(input);
  if (!c) return;
  // The sales and their attribution follow the fills, every pass (N407, N408).
  await syncWheelSales(tx, {
    userId: work.userId,
    runtimeId: work.id,
    cycleId: c.id,
    confirmations: confirmations(work, c.id),
    link: `/strategy-lab/${work.strategyId}`,
    strategyLabel: work.strategyName,
  });
  const underlyingId = put.instrumentId;
  const underlying = work.instruments.get(underlyingId);
  const book = wheelBook(work, underlyingId);

  // The underlying's price late on expiry day says whether a short left to
  // expire was out of the money, so it settles at 0 (§8.3, N405).
  for (const { id } of book.contracts) {
    const ref = work.instruments.get(id);
    if (!ref?.option) continue;
    const stage = expiryStage(ref.option.expiry, now);
    if (stage !== 'close' && stage !== 'touch') continue;
    const u = await input.quoteFor(underlyingId);
    const st = optionsState(work);
    if (u) st.expiryMarks = { ...st.expiryMarks, [id]: u.last.toString() };
  }

  const t = now.getTime();
  const wstate = { ...state.wheel };
  const day = wheelDecisionDue(def.entry.schedule, t, wstate.decidedOn);
  if (!day || !underlying || !regularSessionOpenAt(t)) return;
  // No decision while anything is mid-transition (§5), the strategy can't take
  // new positions, or an assignment waits for the broker's record (F7).
  if (input.halted || input.limits.dailyLossHit || input.limits.drawdownHit) return;
  if (!input.limits.complete) return;
  if (work.working.length > 0) return;
  if (awaitingConfirmation(work)) return;

  // 1. Rolls (N405): only out of the money, only when the contract's block sets one.
  const price = (await input.quoteFor(underlyingId))?.last;
  if (!price) return;
  let rolling = false;
  for (const { id, quantity } of book.contracts) {
    const ref = work.instruments.get(id);
    if (!ref?.option || quantity.gte(0)) continue;
    const days = blockRollDays(ref.option.right === 'put' ? putBlock : callBlock);
    if (
      days === undefined ||
      !wheelRollDue({ days, contract: ref.option, underlyingPrice: price, today: day })
    )
      continue;
    await placeOptionFlatten(octx, {
      cycle: c,
      instrumentId: id,
      quantity,
      closeReason: safetyCloseReason({ kind: 'rolled', days }),
    });
    rolling = true;
  }
  // The planner sells again once the buy-back has filled, later today.
  if (rolling) return;

  // 2–3. The book, the put's strike, the plan.
  const cash = wheelCash({
    startingCapital: work.startingCapital,
    bookCash: work.book.cash,
    openShortPuts: book.pledged,
    workingCash: workingCash(work),
  });
  const ref = { id: underlyingId, symbol: underlying.symbol };
  const putSpec = put.option;
  const callSpec = call.option;
  if (!putSpec || !callSpec) return;
  const capacity = Math.max(
    0,
    wheel.units - Math.max(0, book.shares.div(100).floor().toNumber()) - book.shortPuts,
  );
  const putPick = capacity > 0 ? await resolveSpec(octx, putSpec, ref, price) : undefined;
  const plan = planWheel({
    units: wheel.units,
    sharesHeld: book.shares,
    shortCallsOpen: book.shortCalls,
    shortPutsOpen: book.shortPuts,
    cashAvailable: cash,
    putStrike: putPick?.ok ? putPick.contract.strike : undefined,
  });
  const why = [...plan.why];
  if (putPick && !putPick.ok) why.push(putPick.message);
  const floor = wheelStrikeFloor({
    costFloor: wheel.costFloor,
    sharesHeld: book.shares,
    shareCost: book.shareCost,
  });
  const callPick =
    plan.calls > 0 ? await resolveSpec(octx, callSpec, ref, price, undefined, floor) : undefined;
  if (callPick && !callPick.ok) why.push(callPick.message);
  if (callPick?.ok && callPick.ruleStrike)
    why.push(
      `Call strike raised from ${callPick.ruleStrike} to ${callPick.contract.strike}: the cost floor keeps it at or above the shares' average cost of ${floor?.toFixed(2)}`,
    );

  // 4. The sales: calls on the lots held, puts for the units cash covers.
  const planned = {
    cycle: c.cycle,
    submit: [],
    scheduled: [],
    cancel: [],
    flatten: false,
    notes: [],
    events: {},
  } satisfies CyclePlan;
  let sales = wstate.sales ?? 0;
  let placed = 0;
  let pendingGross = input.pendingGross;
  const sell = async (order: PlannedOrder, count: number, pick: typeof putPick) => {
    if (count <= 0 || !pick?.ok) return;
    sales += 1;
    const leg: PlannedLeg = {
      key: legKey('entry', order.id, sales),
      legId: order.id,
      phase: 'entry',
      attempt: sales,
      dueAt: t,
      reference: { kind: 'trigger', phase: 'entry' },
    };
    await placeOptionLeg(octx, {
      cycle: c,
      plan: planned,
      leg,
      order: { ...order, quantity: { type: 'units', value: String(count), rounding: 'down' } },
      definition: def,
      underlying: await input.quoteFor(underlyingId),
      equity: input.limits.equity,
      gross: input.limits.gross.plus(pendingGross),
      dailyLossHit: input.limits.dailyLossHit,
      drawdownHit: input.limits.drawdownHit,
      activeOrders: work.working.length + placed,
      account: input.account,
      onOpeningRecorded: (notional) => {
        pendingGross = pendingGross.plus(notional);
      },
      triggerEventId: undefined,
      resolved: pick,
    });
    placed += 1;
  };
  await sell(call, plan.calls, callPick);
  await sell(put, plan.puts, putPick);

  const facts = wheelFactsLine({
    symbol: underlying.symbol,
    sharesHeld: book.shares,
    shortCallsOpen: book.shortCalls,
    shortPutsOpen: book.shortPuts,
    cashAvailable: cash,
  });
  state.wheel = {
    ...wstate,
    decidedOn: day,
    sales,
    last: { day, at: now.toISOString(), facts, calls: plan.calls, puts: plan.puts, why },
  };
  await recordAudit(tx, {
    userId: work.userId,
    actorType: 'system',
    action: 'runtime.wheel_decision',
    resourceType: 'strategy_runtime',
    resourceId: work.id,
    context: {
      day,
      facts,
      lotsHeld: plan.lotsHeld,
      calls: plan.calls,
      putCapacity: plan.putCapacity,
      puts: plan.puts,
      cashAvailable: cash.toFixed(2),
      why,
    },
  });
  input.logger.info(
    { runtimeId: work.id, day, calls: plan.calls, puts: plan.puts, facts, at: nyDate(now) },
    'wheel decided',
  );
}
