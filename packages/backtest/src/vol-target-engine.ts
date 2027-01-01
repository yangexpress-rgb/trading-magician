import {
  nyDate,
  planRebalance,
  volTargetDecision,
  volTargetInstruments,
  volTargetOutsideBand,
  volTargetSeries,
  volTargetTargets,
  type MarketExpr,
  type RebalancePlan,
  type VolTargetDecision,
  type VolTargetDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { planExprs, seriesKey, type InstrumentRef, type LoadedData, type SeriesPlan } from './data';
import { quoteFill, volumeCap } from './fills';
import { describeAssumptions, usedAuctionOpens, type BacktestInputs } from './inputs';
import { MarketView } from './market';
import { computeMetrics } from './metrics';
import {
  SHARPE_METHOD,
  type BacktestFill,
  type BacktestOrder,
  type BacktestResult,
  type EndBook,
  type EquityPoint,
  type InstrumentContribution,
  type VolTargetRebalanceRecord,
  type VolTargetRunReport,
} from './results';

/**
 * The vol-target allocation back test (N994, ADR 0256). Each daily close reads the decision
 * with `volTargetDecision`, the function the paper runtime calls. On the cadence's decision
 * closes, the blend it sets is turned into whole-share legs with the state machines'
 * `planRebalance`; they fill at the next open, sells first and buys from the cash the sells
 * leave, at the run's slippage and commission. A decision inside the rebalance band trades
 * nothing; drift left by whole shares or a refused leg waits for the next decision.
 *
 * The run comes into its first day already holding its blend: the latest decision close before
 * the first day (the week's last close for a weekly cadence) sets the target, and its orders
 * fill at the first day's open. On paper, Start does the same with the latest decision close.
 */

export const VOL_TARGET_ENGINE_VERSION = 'voltarget@1';

/** Extra daily bars loaded before the first day, so the decision close before it can be read. */
const START_WARMUP_BARS = 10;

export interface VolTargetSimulationInput {
  definition: VolTargetDefinition;
  instruments: ReadonlyMap<string, InstrumentRef>;
  inputs: BacktestInputs;
  data: LoadedData;
}

const execExpr = (
  instrumentId: string,
  inputs: Pick<BacktestInputs, 'adjustment'>,
): MarketExpr => ({
  kind: 'market',
  id: `exec:${instrumentId}`,
  instrumentId,
  field: 'close',
  interval: '1d',
  adjustment: inputs.adjustment,
  session: 'regular',
  offset: 0,
});

/** The bar series a vol-target run needs: the volatility's closes and both instruments' bars. */
export function planVolTargetSeries(
  def: VolTargetDefinition,
  inputs: BacktestInputs,
): SeriesPlan[] {
  const reads = volTargetSeries(def).map((e) => ({
    ...e,
    offset: e.offset + START_WARMUP_BARS,
  }));
  const exec = volTargetInstruments(def).map((id) => ({
    ...execExpr(id, inputs),
    offset: START_WARMUP_BARS,
  }));
  return planExprs([...reads, ...exec], inputs.from, inputs.to);
}

interface Leg {
  instrumentId: string;
  quantity: Decimal;
  decidedAt: number;
  referencePrice: Decimal;
  rebalance: number;
}

const iso = (t: number) => new Date(t).toISOString();
const str = (d: Decimal, places = 4) => d.toDecimalPlaces(places).toString();
const pctStr = (d: Decimal) => d.times(100).toDecimalPlaces(4).toString();

export function simulateVolTarget({
  definition: def,
  instruments,
  inputs,
  data,
}: VolTargetSimulationInput): BacktestResult {
  const warnings = new Map<string, { message: string; count: number }>();
  const warn = (code: string, message: string) => {
    const w = warnings.get(code);
    if (w) w.count++;
    else warnings.set(code, { message, count: 1 });
  };
  for (const w of data.warnings) warn(`data:${w}`, w);

  const market = new MarketView(data.series);
  const ids = volTargetInstruments(def);
  const execKey = (id: string) =>
    seriesKey({
      instrumentId: id,
      interval: '1d',
      adjustment: inputs.adjustment,
      session: 'regular',
    });
  const symbol = (id: string) => instruments.get(id)?.symbol ?? '?';
  const lot = (id: string) => new Decimal(instruments.get(id)?.lotSize ?? '1');

  const slippageBps = new Decimal(inputs.slippageBps);
  const perShare = new Decimal(inputs.commissionPerShare);
  const minCommission = new Decimal(inputs.commissionMin);
  const maxVolumePct = new Decimal(inputs.maxVolumePct);
  const initial = new Decimal(inputs.initialCapital);
  const risk = def.risk;
  const collar = risk.priceCollarPct ? new Decimal(risk.priceCollarPct).div(100) : undefined;
  const commissionFor = (q: Decimal) =>
    q.isZero() ? new Decimal(0) : Decimal.max(q.times(perShare), minCommission);

  // The timeline: every daily bar end of the two instruments, through the last day.
  const ends = new Set<number>();
  for (const id of ids)
    for (const b of data.series.get(execKey(id)) ?? []) ends.add(Date.parse(b.end));
  const timeline = [...ends].sort((a, b) => a - b).filter((t) => nyDate(iso(t)) <= inputs.to);
  const dates = timeline.map((t) => nyDate(iso(t)));
  const firstRun = dates.findIndex((d) => d >= inputs.from);

  let cash = initial;
  const holdings = new Map<string, Decimal>();
  const lastPrice = new Map<string, Decimal>();
  const fills: BacktestFill[] = [];
  const orders: BacktestOrder[] = [];
  const equity: EquityPoint[] = [];
  const rebalances: VolTargetRebalanceRecord[] = [];
  const pnl = new Map<string, { costs: Decimal; fills: number }>();
  let pending: Leg[] = [];
  let commission = new Decimal(0);
  let slippage = new Decimal(0);
  let peak = initial;
  let prevEquity = initial;
  /** The newest decision close's decision: the blend the run holds toward. */
  let held: VolTargetDecision | undefined;
  /** Leverage in effect each day of the run, for the average. */
  let leverageDays = new Decimal(0);
  let leverageSum = new Decimal(0);

  const closeOf = (id: string) => market.latest(execKey(id))?.close;
  const valueAt = (price: (id: string) => Decimal | undefined) => {
    let v = cash;
    for (const [id, q] of holdings) {
      const p = price(id) ?? lastPrice.get(id);
      if (p) v = v.plus(q.times(p));
    }
    return v;
  };

  const orderRecord = (
    leg: Leg,
    outcome: BacktestOrder['outcome'],
    reason: string | null,
    extra: Partial<BacktestOrder> = {},
  ): BacktestOrder => ({
    cycle: leg.rebalance,
    phase: leg.quantity.isNegative() ? 'exit' : 'entry',
    legId: `${leg.rebalance}:${leg.instrumentId}`,
    legLabel: `${leg.quantity.isNegative() ? 'Sell' : 'Buy'} ${symbol(leg.instrumentId)}`,
    instrumentId: leg.instrumentId,
    symbol: symbol(leg.instrumentId),
    side: leg.quantity.isNegative() ? 'sell' : 'buy',
    orderType: 'market',
    timeInForce: 'day',
    outcome,
    reason,
    detail: {},
    decidedAt: iso(leg.decidedAt),
    activeFrom: null,
    endedAt: null,
    quantity: str(leg.quantity.abs(), 6),
    limitPrice: null,
    stopPrice: null,
    referencePrice: str(leg.referencePrice),
    filledQuantity: '0',
    averagePrice: null,
    fills: 0,
    barsWorking: 0,
    bestPrice: null,
    ...extra,
  });

  /** The legs decided at the previous close, at this open: sells, then buys from the cash left. */
  const fillPending = (t: number) => {
    const sells = pending.filter((l) => l.quantity.isNegative());
    const buys = pending.filter((l) => l.quantity.gt(0));
    const equityAtDecision = valueAt((id) => lastPrice.get(id));
    for (const leg of [...sells, ...buys]) {
      const bar = market.barEndingNow(execKey(leg.instrumentId));
      if (!bar) {
        orders.push(orderRecord(leg, 'canceled', 'no_bar', { endedAt: iso(t) }));
        continue;
      }
      // As on paper (holdsForOpenCollar), the collar holds back buys only; sells always go.
      if (
        collar &&
        leg.quantity.gt(0) &&
        bar.open.minus(leg.referencePrice).abs().div(leg.referencePrice).gt(collar)
      ) {
        orders.push(
          orderRecord(leg, 'canceled', 'price_collar', {
            activeFrom: bar.start,
            endedAt: bar.start,
            detail: { open: str(bar.open), collarPct: risk.priceCollarPct ?? '' },
          }),
        );
        continue;
      }
      const sell = leg.quantity.isNegative();
      const quote = quoteFill(
        { direction: sell ? 'sell' : 'buy', type: 'market', stopTriggered: false },
        bar,
        slippageBps,
      );
      if (!quote) continue;
      const have = holdings.get(leg.instrumentId) ?? new Decimal(0);
      let qty = leg.quantity.abs();
      let reason: string | null = null;
      if (sell) qty = Decimal.min(qty, have);
      else {
        // Buys never spend more than the cash the sells left, nor the % of equity limits.
        const size = lot(leg.instrumentId);
        let affordable = cash.div(quote.price.times(size)).floor().times(size);
        while (
          affordable.gt(0) &&
          affordable.times(quote.price).plus(commissionFor(affordable)).gt(cash)
        )
          affordable = affordable.minus(size);
        if (affordable.lt(qty)) {
          qty = Decimal.max(affordable, 0);
          reason = 'cash';
        }
        if (risk.maxOrderPctEquity) {
          const cap = equityAtDecision.times(risk.maxOrderPctEquity).div(100);
          if (qty.times(quote.price).gt(cap)) {
            orders.push(
              orderRecord(leg, 'rejected', 'max_order_pct', {
                activeFrom: bar.start,
                endedAt: bar.start,
                detail: { limitPct: risk.maxOrderPctEquity },
              }),
            );
            continue;
          }
        }
        if (risk.maxStrategyPctEquity) {
          const cap = equityAtDecision.times(risk.maxStrategyPctEquity).div(100);
          let invested = new Decimal(0);
          for (const [id, q] of holdings) invested = invested.plus(q.times(lastPrice.get(id) ?? 0));
          const room = cap.minus(invested).div(quote.price).div(size).floor().times(size);
          if (room.lt(qty)) {
            qty = Decimal.max(room, 0);
            reason = 'max_strategy_pct';
          }
        }
      }
      const vcap = volumeCap(bar, maxVolumePct);
      if (vcap.lt(qty)) {
        qty = vcap;
        reason = 'volume';
      }
      if (!qty.gt(0)) {
        orders.push(
          orderRecord(leg, 'canceled', reason ?? 'nothing_to_trade', { endedAt: bar.start }),
        );
        continue;
      }
      const fee = commissionFor(qty);
      const slip = quote.price.minus(quote.base).abs().times(qty);
      cash = sell
        ? cash.plus(qty.times(quote.price)).minus(fee)
        : cash.minus(qty.times(quote.price)).minus(fee);
      holdings.set(leg.instrumentId, sell ? have.minus(qty) : have.plus(qty));
      commission = commission.plus(fee);
      slippage = slippage.plus(slip);
      const c = pnl.get(leg.instrumentId) ?? { costs: new Decimal(0), fills: 0 };
      c.costs = c.costs.plus(fee).plus(slip);
      c.fills++;
      pnl.set(leg.instrumentId, c);
      const record = orderRecord(leg, qty.eq(leg.quantity.abs()) ? 'filled' : 'partial', reason, {
        activeFrom: bar.start,
        endedAt: bar.start,
        filledQuantity: str(qty, 6),
        averagePrice: str(quote.price),
        fills: 1,
        barsWorking: 1,
      });
      orders.push(record);
      fills.push({
        time: bar.start,
        cycle: record.cycle,
        legId: record.legId,
        legLabel: record.legLabel,
        phase: record.phase,
        instrumentId: leg.instrumentId,
        symbol: symbol(leg.instrumentId),
        side: record.side,
        quantity: str(qty, 6),
        price: str(quote.price),
        commission: str(fee),
        slippage: str(slip),
      });
    }
    pending = [];
  };

  /** Plans the rebalance toward a decision's blend at this close, as legs for the next open. */
  const rebalanceTo = (
    d: VolTargetDecision,
    t: number,
    kind: VolTargetRebalanceRecord['kind'],
    halted: string | undefined,
  ) => {
    const w = d.weights;
    if (!w) return;
    const record: VolTargetRebalanceRecord = {
      index: rebalances.length + 1,
      kind,
      on: d.on,
      vol: d.vol ? pctStr(d.vol) : null,
      leverage: str(w.leverage),
      basePct: pctStr(w.base),
      leveragedPct: pctStr(w.leveraged),
      cashPct: pctStr(w.cash),
      outcome: 'orders',
      orders: 0,
    };
    rebalances.push(record);
    const plan: RebalancePlan | undefined = planRebalance(
      { targets: volTargetTargets(def, w) },
      holdings,
      cash,
      (id) => lastPrice.get(id),
      lot,
    );
    if (!plan) {
      record.outcome = 'no_price';
      warn(
        'voltarget_no_price',
        'A rebalance had no price for an instrument and waited for the next decision',
      );
      return;
    }
    if (plan.done) {
      record.outcome = 'on_target';
      return;
    }
    if (kind === 'rebalance' && !volTargetOutsideBand(def, plan.legs)) {
      record.outcome = 'within_band';
      return;
    }
    const legs: Leg[] = [];
    for (const l of plan.legs) {
      if (l.quantity.isZero()) continue;
      const ref = closeOf(l.instrumentId) ?? lastPrice.get(l.instrumentId);
      if (!ref) continue;
      const leg = {
        instrumentId: l.instrumentId,
        quantity: l.quantity,
        decidedAt: t,
        referencePrice: ref,
        rebalance: record.index,
      };
      // Rebalance buys count as entries for the daily-loss and drawdown halts.
      if (halted && l.quantity.gt(0)) {
        orders.push(orderRecord(leg, 'skipped', halted, { endedAt: iso(t) }));
        continue;
      }
      legs.push(leg);
    }
    const ordered = [
      ...legs.filter((l) => l.quantity.isNegative()),
      ...legs.filter((l) => l.quantity.gt(0)),
    ];
    const max = risk.maxActiveOrders ?? ordered.length;
    for (const leg of ordered.slice(max))
      orders.push(orderRecord(leg, 'skipped', 'max_active_orders'));
    pending = ordered.slice(0, max);
    record.orders = pending.length;
  };

  // The close the run starts from: the one before the first day, or the first day itself
  // when no earlier bar is loaded.
  const startIndex = firstRun > 0 ? firstRun - 1 : firstRun;
  if (firstRun < 0) warn('voltarget_no_days', 'No trading day of the run had bars');
  if (firstRun === 0)
    warn(
      'voltarget_late_start',
      'No bar before the first day was loaded, so the run starts in cash and trades at the second day’s open',
    );

  let last: VolTargetDecision | undefined;
  for (let i = 0; i < timeline.length; i++) {
    const t = timeline[i] as number;
    const on = dates[i] as string;
    market.advance(t);
    const inRun = firstRun >= 0 && i >= firstRun;

    // 1. The open: the legs decided at the previous close fill now.
    if (pending.length > 0) fillPending(t);

    // 2. The close: value the account.
    for (const id of ids) {
      const c = closeOf(id);
      if (c && market.barEndingNow(execKey(id))) lastPrice.set(id, c);
    }
    const eq = valueAt((id) => lastPrice.get(id));
    let halted: string | undefined;
    if (inRun) {
      let gross = new Decimal(0);
      for (const [id, q] of holdings) gross = gross.plus(q.abs().times(lastPrice.get(id) ?? 0));
      equity.push({
        time: iso(t),
        equity: str(eq, 2),
        cash: str(cash, 2),
        grossExposure: str(gross, 2),
        netExposure: str(gross, 2),
      });
      if (held?.weights) {
        leverageSum = leverageSum.plus(held.weights.leverage);
        leverageDays = leverageDays.plus(1);
      }
      if (risk.dailyLossLimit && prevEquity.minus(eq).gt(risk.dailyLossLimit))
        halted = 'daily_loss';
      if (eq.gt(peak)) peak = eq;
      if (risk.maxDrawdownPct && peak.minus(eq).div(peak).times(100).gt(risk.maxDrawdownPct))
        halted = 'drawdown';
      prevEquity = eq;
    }

    // 3. Decide at the close (the same function the paper runtime calls).
    const d = volTargetDecision(def, market, on);
    if (d.decisionDay && d.weights) held = d;
    if (inRun) last = d;
    if (i < startIndex || firstRun < 0) continue;
    if (i === startIndex) {
      // The run starts holding the newest decision close's blend.
      const start = held ?? (d.weights ? d : undefined);
      if (start) {
        held = start;
        rebalanceTo(start, t, 'start', undefined);
      } else
        warn(
          'voltarget_no_vol',
          'The volatility could not be read before the first day, so the run waited in cash for the first decision close',
        );
      continue;
    }
    if (d.decisionDay) {
      if (d.weights) rebalanceTo(d, t, rebalances.length === 0 ? 'start' : 'rebalance', halted);
      else
        warn(
          'voltarget_no_vol',
          'A decision close had too little history for the volatility; holdings were left as they were',
        );
    }
  }

  // Orders decided at the last close never reach an open.
  for (const leg of pending) orders.push(orderRecord(leg, 'not_sent', 'run_ended'));

  const contributions: InstrumentContribution[] = [];
  for (const id of ids) {
    const c = pnl.get(id);
    if (!c) continue;
    let spent = new Decimal(0);
    const own = fills.filter((x) => x.instrumentId === id);
    for (const f of own) {
      const v = new Decimal(f.quantity).times(f.price);
      spent = f.side === 'buy' ? spent.plus(v) : spent.minus(v);
    }
    const atFills = (holdings.get(id) ?? new Decimal(0)).times(lastPrice.get(id) ?? 0).minus(spent);
    const fees = own.reduce((a, f) => a.plus(f.commission), new Decimal(0));
    contributions.push({
      instrumentId: id,
      symbol: symbol(id),
      legs: [`Rebalance ${symbol(id)}`],
      grossPnl: str(atFills.minus(fees).plus(c.costs), 2),
      costs: str(c.costs, 2),
      netPnl: str(atFills.minus(fees), 2),
      fills: c.fills,
    });
  }

  const lastPoint = equity[equity.length - 1];
  const endHeld: EndBook['after']['holdings'] = [];
  for (const [id, q] of holdings) {
    if (q.isZero()) continue;
    const px = lastPrice.get(id);
    endHeld.push({
      label: `${symbol(id)} shares`,
      symbol: symbol(id),
      qty: q.toNumber(),
      cost: '0',
      mark: px ? str(px) : null,
      value: px ? str(q.times(px), 2) : '0',
    });
  }
  const endBook: EndBook | undefined =
    lastPoint && endHeld.length > 0
      ? {
          on: nyDate(lastPoint.time),
          time: lastPoint.time,
          after: {
            cash: lastPoint.cash,
            reserved: '0',
            free: lastPoint.cash,
            holdings: endHeld,
            equity: lastPoint.equity,
            exposure: lastPoint.grossExposure,
          },
        }
      : undefined;

  const report: VolTargetRunReport = {
    engineVersion: VOL_TARGET_ENGINE_VERSION,
    cadence: def.allocation.cadence,
    rebalances,
    averageLeverage: leverageDays.gt(0) ? str(leverageSum.div(leverageDays)) : null,
    traded: rebalances.filter((r) => r.outcome === 'orders').length,
    lastReading: last
      ? {
          on: last.on,
          vol: last.vol ? pctStr(last.vol) : null,
          leverage: last.weights ? str(last.weights.leverage) : null,
          basePct: last.weights ? pctStr(last.weights.base) : null,
          leveragedPct: last.weights ? pctStr(last.weights.leveraged) : null,
          cashPct: last.weights ? pctStr(last.weights.cash) : null,
        }
      : null,
    notApplicable: ['cycles', 'closedCycles', 'winRatePct', 'profitFactor'],
  };

  return {
    engineVersion: VOL_TARGET_ENGINE_VERSION,
    dataVersions: data.dataVersions,
    assumptions: [
      ...describeAssumptions(
        { ...inputs, interval: '1d' },
        { auctionOpens: usedAuctionOpens(data.warnings) },
      ),
      ...VOL_TARGET_ASSUMPTIONS,
    ],
    sharpeMethod: SHARPE_METHOD,
    metrics: computeMetrics({
      initial,
      equity,
      trades: [],
      orders: orders.length,
      fills: fills.length,
      commission,
      slippage,
      borrow: new Decimal(0),
    }),
    equity,
    trades: [],
    fills,
    contributions,
    warnings: [...warnings].map(([code, w]) => ({ code, ...w })),
    orders,
    symbols: Object.fromEntries(ids.map((id) => [id, symbol(id)])),
    volTarget: report,
    ...(endBook ? { endBook } : {}),
  };
}

export const VOL_TARGET_ASSUMPTIONS = [
  'Vol target: leverage = target ÷ realized volatility of the 1× instrument (sample standard deviation of daily returns × √252), floored at 0 and capped; up to 1× the rest is cash at 0%, above 1× the 1× and 3× instruments are blended',
  'Decided at the close (the last trading day of each week, or every day); orders fill at the next open, sells first, then buys from the cash they leave',
  'The run comes into its first day holding the blend of the newest decision close before it',
  'Legs under 0.5% of equity are not traded; whole shares only',
];
