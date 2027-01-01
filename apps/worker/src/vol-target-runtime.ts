import {
  loadData,
  MarketView,
  paperEvaluationInputs,
  planVolTargetSeries,
  seriesKey,
  type LoadedData,
} from '@tm/backtest';
import {
  accountExposureBook,
  idempotencyKey,
  insertCycle,
  noteStrategyLossStop,
  notify,
  recordOrderIntent,
  requestCancel,
  saveCycle,
  saveRuntimeState,
  type RuntimeWork,
  type Transaction,
  type VolTargetDecisionRecord,
  type VolTargetRunState,
} from '@tm/db';
import {
  checkPreTradeRisk,
  holdsForOpenCollar,
  machineRiskProfile,
  newCycleState,
  nyDate,
  planRebalance,
  regularSessionOpenAt,
  tradingDaysBetween,
  volTargetDecision,
  volTargetInstruments,
  volTargetOutsideBand,
  volTargetStatusLine,
  volTargetTargets,
  type BrokerAdapter,
  type HistoricalDataProvider,
  type LiveQuoteProvider,
  type Quote,
  type RebalancePlan,
  type SeriesResolver,
  type VolTargetDecision,
  type VolTargetDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { decisionCloseOf } from './decision-close';
import { equityLimits } from './equity-limits';
import { effectivePriceAgeSec } from './feed-watch';
import { machineLegTimeouts } from './machine-runtime';
import type { RuntimeCaches } from './runtime';

/**
 * A vol-target run on paper (N994, ADR 0256). Each pass:
 *
 * 1. decides every daily close not yet decided with `volTargetDecision`, the function the back
 *    test calls, and keeps the newest reading (the status line) and the newest decision close's
 *    blend;
 * 2. on the first pass after Start, rebalances to the newest decision close's blend; after that,
 *    on each new decision close outside the band;
 * 3. moves holdings there: sells first, at the next open; then buys, sized from the cash the
 *    sells left. The rebalance ends when its buys are done; drift left by whole shares or a
 *    refused leg waits for the next decision.
 *
 * It has no states, rows, replay or confirmation step: the state machine's transition records
 * are not written. Orders, cycles, risk checks and the send path are the shared ones.
 */

export interface VolTargetPassContext {
  work: RuntimeWork;
  quotes: LiveQuoteProvider;
  history: HistoricalDataProvider;
  now: Date;
  logger: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
  health: { feedLive?: boolean | undefined };
  caches?: RuntimeCaches | undefined;
  scope: string;
  submit: (
    tx: Transaction,
    intentId: string,
    request: Parameters<BrokerAdapter['submitOrder']>[0],
  ) => Promise<boolean>;
}

/** Closes the shared bar cache can catch up on; a longer gap reads the feed. */
const CACHE_CATCH_UP_DAYS = 2;
const ZERO = new Decimal(0);
const EMPTY_VIEW: SeriesResolver = { value: () => undefined, isStale: () => false };

export function decisionRecord(
  def: VolTargetDefinition,
  d: VolTargetDecision,
  symbol: (id: string) => string,
): VolTargetDecisionRecord {
  const w = d.weights;
  return {
    on: d.on,
    decisionDay: d.decisionDay,
    vol: d.vol ? d.vol.toDecimalPlaces(6).toString() : null,
    leverage: w ? w.leverage.toDecimalPlaces(6).toString() : null,
    base: w ? w.base.toDecimalPlaces(6).toString() : null,
    leveraged: w ? w.leveraged.toDecimalPlaces(6).toString() : null,
    cash: w ? w.cash.toDecimalPlaces(6).toString() : null,
    line: volTargetStatusLine(def, d, symbol),
  };
}

export async function planVolTargetPass(tx: Transaction, ctx: VolTargetPassContext): Promise<void> {
  const { work, now } = ctx;
  const def = work.volTarget as VolTargetDefinition;
  const state = structuredClone(work.state);
  const v: VolTargetRunState = state.volTarget ?? { nextSeq: 1 };
  state.volTarget = v;
  const t = now.getTime();
  const today = nyDate(now);
  const symbol = (id: string) => work.instruments.get(id)?.symbol ?? '?';

  // Bars: the volatility's closes and both instruments' daily bars.
  const catchUp =
    !v.lastDecidedOn || tradingDaysBetween(v.lastDecidedOn, today) > CACHE_CATCH_UP_DAYS;
  const plans = planVolTargetSeries(def, paperEvaluationInputs(today));
  const data: LoadedData =
    ctx.caches && !catchUp
      ? await ctx.caches.bars.load({
          scope: ctx.scope,
          owner: work.id,
          history: ctx.history,
          plans,
          instruments: work.instruments,
          now,
        })
      : await loadData(ctx.history, plans, work.instruments);

  // 1. Decide every close not yet decided.
  const ends = new Set<number>();
  for (const id of volTargetInstruments(def)) {
    const key = seriesKey({
      instrumentId: id,
      interval: '1d',
      adjustment: 'split_and_dividend',
      session: 'regular',
    });
    for (const b of data.series.get(key) ?? []) {
      const end = Date.parse(b.end);
      if (end <= t) ends.add(end);
    }
  }
  const timeline = [...ends].sort((a, b) => a - b);
  // N671: closes inside a person's pause are skipped, not decided late.
  if (state.skipThrough !== undefined) {
    const skip = state.skipThrough;
    const inPause = timeline.filter((end) => end <= skip).at(-1);
    if (inPause !== undefined) {
      const on = nyDate(new Date(inPause));
      if (!v.lastDecidedOn || on > v.lastDecidedOn) v.lastDecidedOn = on;
    }
    if ((timeline.at(-1) ?? 0) > skip) state.skipThrough = undefined;
  }
  state.dropDueLegs = undefined;
  const view = new MarketView(data.series);
  /** The newest decision close decided in this pass, with its reading. */
  let fresh: VolTargetDecision | undefined;
  let heldDecision: VolTargetDecision | undefined;
  for (const end of timeline) {
    const on = nyDate(new Date(end));
    view.advance(end);
    const d = volTargetDecision(def, view, on);
    // Replayed closes (before the last decided) only find the blend held since Start.
    if (d.decisionDay && d.weights) heldDecision = d;
    if (v.lastDecidedOn && on <= v.lastDecidedOn) continue;
    v.lastDecidedOn = on;
    v.latest = decisionRecord(def, d, symbol);
    if (d.decisionDay && d.weights) {
      fresh = d;
      v.held = decisionRecord(def, d, symbol);
    }
  }
  if (!v.held && heldDecision) v.held = decisionRecord(def, heldDecision, symbol);

  // Marks, equity and the halts: paper capital plus what the run's fills made.
  const quoteCache = new Map<string, Quote | undefined>();
  const quoteFor = async (id: string) => {
    if (!quoteCache.has(id)) {
      const ref = work.instruments.get(id);
      quoteCache.set(
        id,
        ref ? await ctx.quotes.latestQuote({ instrumentId: id, symbol: ref.symbol }) : undefined,
      );
    }
    return quoteCache.get(id);
  };
  const marks = new Map<string, Decimal | undefined>();
  for (const id of new Set([...work.book.positions.keys(), ...volTargetInstruments(def)]))
    marks.set(id, (await quoteFor(id))?.last);
  const limits = equityLimits({
    startingCapital: work.startingCapital,
    cash: work.book.cash,
    positions: work.book.positions,
    marks,
    today,
    day: state.day,
    peakEquity: state.peakEquity,
    dailyLossLimit: def.risk.dailyLossLimit,
    maxDrawdownPct: def.risk.maxDrawdownPct,
  });
  state.day = limits.day;
  state.peakEquity = limits.peakEquity;
  await noteStrategyLossStop(tx, {
    userId: work.userId,
    runtimeId: work.id,
    strategyId: work.strategyId,
    strategyName: work.strategyName,
    dailyLossHit: limits.dailyLossHit,
    drawdownHit: limits.drawdownHit,
  });
  const cash = new Decimal(work.startingCapital).plus(work.book.cash);
  const holdings = new Map([...work.book.positions].filter(([, q]) => !q.isZero()));
  const lot = (id: string) => new Decimal(work.instruments.get(id)?.lotSize ?? '1');
  const planTo = (targets: { instrumentId: string; weightPct: string }[]) =>
    planRebalance({ targets }, holdings, cash, (id) => marks.get(id), lot);
  const env: OrderEnv = {
    tx,
    ctx,
    def,
    canTrade: work.status === 'running' && !work.halted,
    equity: limits.equity,
    gross: limits.gross,
    dailyLossHit: limits.dailyLossHit,
    drawdownHit: limits.drawdownHit,
    quoteFor,
    view,
  };

  // 2. A new rebalance: at Start from the newest decision close, then at each new one.
  const start = !v.startedOn;
  const decision = start ? (fresh ?? heldDecision) : fresh;
  if (decision?.weights && env.canTrade) {
    const targets = volTargetTargets(def, decision.weights);
    const plan = planTo(targets);
    const line = volTargetStatusLine(def, decision, symbol);
    if (start) v.startedOn = decision.on;
    if (!plan) {
      v.lastOutcome = {
        on: decision.on,
        text: `${line}. No price for an instrument yet: waits for the next decision`,
      };
    } else if (plan.done) {
      v.lastOutcome = {
        on: decision.on,
        text: `${line}. Holdings are on target: nothing to trade`,
      };
    } else if (!start && !volTargetOutsideBand(def, plan.legs)) {
      v.lastOutcome = {
        on: decision.on,
        text: `${line}. Every weight is within the band: nothing to trade`,
      };
    } else {
      if (v.active) await endActive(env, v, 'Superseded by a newer decision');
      const seq = v.nextSeq++;
      const cycleId = await insertCycle(tx, {
        userId: work.userId,
        runtimeId: work.id,
        seq: work.nextSeq,
        cycle: newCycleState(now.getTime()),
        at: now,
      });
      v.active = {
        cycleId,
        seq,
        decidedOn: decision.on,
        sellsPlaced: false,
        buysPlaced: false,
        targets,
      };
      v.lastOutcome = { on: decision.on, text: `${line}. Rebalancing at the next open` };
      await notify(tx, {
        userId: work.userId,
        kind: 'triggered',
        title: `${work.strategyName}: ${start ? 'starting at' : 'rebalancing to'} ${line.split(': ').slice(1).join(': ')}`,
        body: `Decided at the close of ${decision.on}: ${line}. Sells go at the next open, then buys from the cash they leave.`,
        link: `/strategy-lab/${work.strategyId}`,
        resourceType: 'strategy_runtime',
        resourceId: work.id,
        dedupeKey: `voltarget_rebalance:${work.id}:${seq}`,
      });
    }
  }

  // 3. The rebalance in progress: sells, then buys, then done.
  if (v.active) await stepActive(env, v, planTo);
  await saveRuntimeState(tx, work.id, state, now);
}

interface OrderEnv {
  tx: Transaction;
  ctx: VolTargetPassContext;
  def: VolTargetDefinition;
  equity: Decimal;
  gross: Decimal;
  dailyLossHit: boolean;
  drawdownHit: boolean;
  quoteFor: (id: string) => Promise<Quote | undefined>;
  canTrade: boolean;
  view: SeriesResolver;
}

async function endActive(env: OrderEnv, v: VolTargetRunState, cancelReason?: string) {
  const a = v.active;
  if (!a) return;
  const { tx, ctx } = env;
  if (cancelReason)
    for (const o of ctx.work.working)
      if (o.intent.cycleId === a.cycleId && !o.cancelRequested)
        await requestCancel(tx, o.intent.id, 'app', cancelReason);
  const cycle = { ...newCycleState(undefined), status: 'closed' as const };
  await saveCycle(tx, a.cycleId, cycle, { closedAt: ctx.now });
  v.active = undefined;
}

async function stepActive(
  env: OrderEnv,
  v: VolTargetRunState,
  planTo: (targets: { instrumentId: string; weightPct: string }[]) => RebalancePlan | undefined,
) {
  const a = v.active;
  if (!a) return;
  const { ctx } = env;
  const working = ctx.work.working.filter((o) => o.intent.cycleId === a.cycleId);
  for (const c of machineLegTimeouts(working, env.def.execution, ctx.now)) {
    ctx.logger.info(
      {
        event: 'voltarget.order_cancel',
        runtimeId: ctx.work.id,
        intentId: c.intentId,
        reason: c.reason,
      },
      'vol-target order canceled by the app',
    );
    await requestCancel(env.tx, c.intentId, 'app', c.reason);
  }
  if (working.length > 0) return;
  const plan = planTo(a.targets);
  if (!plan) return;
  if (plan.done) {
    await endActive(env, v);
    return;
  }
  if (!env.canTrade) return;
  if (!a.sellsPlaced) {
    a.sellsPlaced = true;
    if ((await placeLegs(env, a, plan, 'sells')) > 0) return;
  }
  if (!a.buysPlaced) {
    a.buysPlaced = true;
    if ((await placeLegs(env, a, plan, 'buys')) > 0) return;
  }
  // Sells and buys are done: what is left off target waits for the next decision.
  await endActive(env, v);
}

/**
 * The sells or the buys of a rebalance, through the usual order path: a recorded intent with
 * its risk checks, then the broker. Buys are sized from the cash on hand, in whole lots.
 */
async function placeLegs(
  env: OrderEnv,
  a: NonNullable<VolTargetRunState['active']>,
  plan: RebalancePlan,
  which: 'sells' | 'buys',
): Promise<number> {
  const { tx, ctx, def } = env;
  const { work, now } = ctx;
  const risk = machineRiskProfile(def.risk, env.equity);
  let cash = new Decimal(work.startingCapital).plus(work.book.cash);
  let gross = env.gross;
  let placed = 0;
  let active = work.working.length;
  const legs = plan.legs.filter((l) =>
    which === 'sells' ? l.quantity.isNegative() : l.quantity.gt(0),
  );
  for (const leg of legs) {
    const quote = await env.quoteFor(leg.instrumentId);
    const ref = work.instruments.get(leg.instrumentId);
    if (!quote || !ref) continue;
    const sell = leg.quantity.isNegative();
    let quantity = leg.quantity.abs();
    if (!sell) {
      const size = new Decimal(ref.lotSize);
      const affordable = cash.div(quote.last.times(size)).floor().times(size);
      quantity = Decimal.min(quantity, affordable);
      if (!quantity.gt(0)) continue;
    }
    const held = work.book.positions.get(leg.instrumentId) ?? ZERO;
    const check = checkPreTradeRisk({
      risk,
      closing: sell,
      quantity,
      referencePrice: quote.last,
      activeOrders: active,
      grossExposure: gross,
      equity: env.equity,
      dailyLossHit: env.dailyLossHit,
      drawdownHit: env.drawdownHit,
      openPositions: [...work.book.positions.values()].filter((q) => !q.isZero()).length,
      instrumentHeld: !held.isZero(),
      account: sell ? undefined : await accountExposure(env),
      priceAgeSec: quote.marketOpen
        ? effectivePriceAgeSec(quote, now, ctx.health.feedLive ?? false)
        : undefined,
      staleDataSec: def.execution.staleDataSec,
    });
    const phase = sell ? 'exit' : 'entry';
    const legId = `${a.seq}:${leg.instrumentId}`;
    const key = idempotencyKey({
      runtimeId: work.id,
      cycleId: a.cycleId,
      phase,
      legId,
      attempt: 1,
    });
    const side = sell ? 'sell' : 'buy';
    const decided = await decisionCloseOf(ctx, env.view ?? EMPTY_VIEW, leg.instrumentId);
    const recorded = await recordOrderIntent(tx, work.userId, {
      runtimeId: work.id,
      strategyId: work.strategyId,
      versionId: work.versionId,
      cycleId: a.cycleId,
      phase,
      plannedOrderId: legId,
      attempt: 1,
      legLabel: `Vol-target rebalance (${a.decidedOn}): ${side} ${ref.symbol}`,
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: now.toISOString(),
      accountId: work.accountId,
      instrumentId: leg.instrumentId,
      side,
      direction: side,
      quantity: quantity.toString(),
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: (decided?.price ?? quote.last).toString(),
      pricedByFeedId: quote.feedId,
      ...(decided
        ? {
            referenceDetail: {
              basis: 'session_close' as const,
              session: decided.session,
              lastTrade: { price: quote.last.toString(), at: quote.at },
            },
          }
        : {}),
      risk: check,
      idempotencyKey: key,
      source: 'strategy',
    });
    if (!recorded.created || recorded.state !== 'ready') continue;
    placed++;
    active++;
    const value = quantity.times(quote.last);
    if (sell) gross = gross.minus(value);
    else {
      cash = cash.minus(value);
      gross = gross.plus(value);
    }
    // Decided while the market is closed: held until the open, then released within the collar.
    if (
      holdsForOpenCollar({ side, orderType: 'market', extendedHours: false }, risk) &&
      !regularSessionOpenAt(now.getTime())
    )
      continue;
    await ctx.submit(tx, recorded.intentId, {
      clientOrderId: key,
      accountId: work.accountId,
      instrumentId: leg.instrumentId,
      symbol: quote.symbol,
      direction: side,
      short: false,
      quantity: quantity.toString(),
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
    });
  }
  return placed;
}

/** The account's own exposure limit (ADR 0107), checked on rebalance buys. */
async function accountExposure(env: OrderEnv) {
  const { work } = env.ctx;
  const hold = work.entryHold
    ? { incidentId: work.entryHold.incidentId, reason: work.entryHold.reason }
    : undefined;
  if (!work.accountMaxExposure && !work.accountPilot)
    return hold ? { grossExposure: new Decimal(0), hold } : undefined;
  const book = await accountExposureBook(env.tx, work.accountId);
  let gross = book.pendingEntry;
  for (const [id, p] of book.positions) {
    const px = (await env.quoteFor(id))?.last ?? p.lastPrice;
    gross = gross.plus(p.quantity.abs().times(px));
  }
  return {
    maxExposure: work.accountMaxExposure ?? undefined,
    grossExposure: gross,
    pilot: work.accountPilot ?? undefined,
    ...(hold ? { hold } : {}),
  };
}
