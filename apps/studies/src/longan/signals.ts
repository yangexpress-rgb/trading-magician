import { RULES, type EntryRule, type ExitRule } from './definitions';

/**
 * The method's own state, one stock at a time (spec §3.3 to §3.7), on daily bars. It works out what
 * the app's engine cannot hold: the strong leg, the pullback, the H1/H2 count, the signal bar's
 * low, the breakout-leg trail and the exit-signal count. The engine is then handed, for every
 * session, three numbers the next session's orders use (see `engine.ts`):
 *
 * - entry: 1 when a buy stop goes 1 tick above today's high for tomorrow;
 * - stop: the sell-stop level for tomorrow, or EXIT_AT_OPEN when the exit rule says out at the open;
 * - target: the first target's sell limit for tomorrow (the scale-out part only), or NO_TARGET.
 *
 * Each value is fixed at a session's close from that session and the ones before it, so nothing
 * reads ahead. A trade here is the stock's own ("shadow") trade: it starts when the buy stop
 * triggers, whether or not the portfolio had the room to take it, and the stock takes no other
 * signal until it ends. Fills follow the engine's rules (packages/backtest/src/fills.ts): a stop
 * fills at its level, or at the open if the bar opens past it; a limit at its price, or at the open
 * if the bar opens better. Prices here are before slippage; the engine adds it.
 */

/** A sell stop this high fills at the next open: the engine's way to sell at the open. */
export const EXIT_AT_OPEN = 1e9;
/** A sell limit this high never fills. */
export const NO_TARGET = 1e12;

export interface DayBar {
  day: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ExitPart {
  /** Share of the position. */
  share: number;
  /** Index of the bar it left on, and the price before slippage. */
  index: number;
  price: number;
  reason: 'stop' | 'trail_stop' | 'exit_signal' | 'target';
}

export interface ShadowTrade {
  signalIndex: number;
  /** H1, H2 ... in its pullback. */
  count: number;
  entryIndex: number;
  /** The buy stop's fill before slippage. */
  entryPrice: number;
  /** 1 tick under the signal bar's low (§3.6). */
  initialStop: number;
  legHigh: number;
  target: number | null;
  exits: ExitPart[];
}

export interface StockSignals {
  entry: Uint8Array;
  stop: Float64Array;
  target: Float64Array;
  trades: ShadowTrade[];
}

export interface StockInputs {
  bars: readonly DayBar[];
  ema: readonly (number | undefined)[];
  atr: readonly (number | undefined)[];
  /** The regime gate as of each bar's close: true lets entries through (§3.2). */
  gate: readonly boolean[];
  /** Signals are placed only on bars from `from` to `to` (the engine run's own window). */
  from: string;
  to: string;
  entryRule: EntryRule;
  exitRule: ExitRule;
}

const isBear = (b: DayBar) => b.close < b.open;
const range = (b: DayBar) => b.high - b.low;

/** §3.3 (a): a bear bar closing in its range's bottom quarter with a body of at least 60% of it. */
export function strongBear(b: DayBar): boolean {
  const r = range(b);
  if (!(r > 0) || !isBear(b)) return false;
  return b.close - b.low <= RULES.bearCloseShare * r && b.open - b.close >= RULES.bearBodyShare * r;
}

/** §3.4: a bull bar closing in the top half of its range. */
export function candidateBar(b: DayBar): boolean {
  const r = range(b);
  return r > 0 && b.close > b.open && b.close - b.low >= RULES.signalCloseShare * r;
}

/** Whether an entry with `count` confirmed signals before it is one the draft takes (§3.4). */
export function takes(rule: EntryRule, count: number): boolean {
  return rule === 'H2' ? count === 1 : count === 0 || count === 1;
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

interface Setup {
  active: boolean;
  legHigh: number;
  legHighIndex: number;
  tested: boolean;
  low: number;
  count: number;
  pushed: boolean;
  lastConfirm: number;
  /** A candidate on the bar before, waiting for this bar to break its high. */
  pending: { index: number; count: number } | null;
}

const fresh = (): Setup => ({
  active: false,
  legHigh: 0,
  legHighIndex: -1,
  tested: false,
  low: Number.POSITIVE_INFINITY,
  count: 0,
  pushed: false,
  lastConfirm: -1,
  pending: null,
});

function restartPullback(s: Setup, high: number, index: number) {
  s.active = true;
  s.legHigh = high;
  s.legHighIndex = index;
  s.tested = false;
  s.low = Number.POSITIVE_INFINITY;
  s.count = 0;
  s.pushed = false;
  s.lastConfirm = -1;
  s.pending = null;
}

interface Open {
  trade: ShadowTrade;
  /** Shares still held of the scale-out part and of the rest (sum 1). */
  first: number;
  rest: number;
  stop: number;
  origin: number;
  high: number;
  highIndex: number;
  pullbackLow: number;
  bearBars: number[];
  confirmedBears: number;
  outAtOpen: boolean;
}

export function stockSignals(input: StockInputs): StockSignals {
  const { bars, ema, atr, gate } = input;
  const n = bars.length;
  const out: StockSignals = {
    entry: new Uint8Array(n),
    stop: new Float64Array(n).fill(EXIT_AT_OPEN),
    target: new Float64Array(n).fill(NO_TARGET),
    trades: [],
  };
  const scale = input.exitRule === 'scale' || input.exitRule === 'scale2R';
  const firstShare = scale ? RULES.firstTargetShare : input.exitRule === 'allAtTarget' ? 1 : 0;
  let run = 0;
  let s = fresh();
  let open: Open | null = null;

  for (let i = 0; i < n; i++) {
    const b = bars[i] as DayBar;
    const e = ema[i];
    run = e !== undefined && b.low > e ? run + 1 : 0;

    // A trade: fills on this bar from yesterday's orders, then today's orders.
    if (open) {
      settleBar(open, i, b);
      if (open.first + open.rest <= 1e-12) {
        out.trades.push(open.trade);
        open = null;
        s = fresh();
        continue;
      }
      planNext(open, i, b, bars);
      out.stop[i] = open.outAtOpen ? EXIT_AT_OPEN : round(open.stop);
      out.target[i] =
        open.first > 0 && open.trade.target !== null ? round(open.trade.target) : NO_TARGET;
      continue;
    }
    if (e === undefined) continue;

    // Yesterday's signal: did today break its high? A taken one opens the trade on this bar.
    const pending = s.pending;
    s.pending = null;
    if (pending) {
      const signal = bars[pending.index] as DayBar;
      const level = round(signal.high + RULES.tick);
      if (b.high >= level) {
        if (out.entry[pending.index] === 1) {
          const entryPrice = b.open >= level ? b.open : level;
          const initialStop = round(signal.low - RULES.tick);
          const risk = entryPrice - initialStop;
          const target =
            input.exitRule === 'scale2R'
              ? round(entryPrice + RULES.targetR * risk)
              : input.exitRule === 'allAtSignal'
                ? null
                : s.legHigh;
          const trade: ShadowTrade = {
            signalIndex: pending.index,
            count: pending.count,
            entryIndex: i,
            entryPrice,
            initialStop,
            legHigh: s.legHigh,
            target,
            exits: [],
          };
          open = {
            trade,
            first: target === null ? 0 : firstShare,
            rest: target === null ? 1 : 1 - firstShare,
            stop: initialStop,
            origin: signal.low,
            high: b.high,
            highIndex: i,
            pullbackLow: Number.POSITIVE_INFINITY,
            bearBars: [],
            confirmedBears: 0,
            outAtOpen: false,
          };
          // The entry bar's own close: the exit rules start reading here (the engine places the
          // first protective stop for the next session).
          planNext(open, i, b, bars, true);
          out.stop[i] = open.outAtOpen ? EXIT_AT_OPEN : round(open.stop);
          out.target[i] = open.first > 0 && target !== null ? round(target) : NO_TARGET;
          continue;
        }
        s.count += 1;
        s.pushed = false;
        s.lastConfirm = i;
      }
    }

    // The strong leg and its high (§3.3).
    if (!s.active && run >= RULES.legMinBars) restartPullback(s, b.high, i);
    else if (s.active && run >= RULES.legMinBars && b.high > s.legHigh)
      restartPullback(s, b.high, i);
    else if (s.active && i > s.legHighIndex && b.close > s.legHigh) restartPullback(s, b.high, i);
    if (!s.active || i === s.legHighIndex) continue;

    // A pullback bar.
    const a = atr[i];
    if (a !== undefined && b.close < e - RULES.sliceAtrs * a) {
      s = fresh();
      continue;
    }
    const before = bars[i - 1] as DayBar;
    if (i - 1 > s.legHighIndex && strongBear(before) && strongBear(b)) {
      s = fresh();
      continue;
    }
    if (s.count > 0 && Number.isFinite(s.low) && b.close < s.low) {
      s.count = 0;
      s.pushed = false;
    }
    if (s.count > 0 && i > s.lastConfirm && b.low < before.low) s.pushed = true;
    if (b.low <= e * RULES.emaTestBand) s.tested = true;
    s.low = Math.min(s.low, b.low);

    if (s.tested && candidateBar(b) && (s.count === 0 || s.pushed)) {
      s.pending = { index: i, count: s.count };
      if (
        takes(input.entryRule, s.count) &&
        gate[i] === true &&
        b.day >= input.from &&
        b.day <= input.to
      )
        out.entry[i] = 1;
    }
  }
  if (open) out.trades.push(open.trade);
  return out;
}

/** Yesterday's orders against this bar: the stop first, then the first target (as the engine does). */
function settleBar(o: Open, i: number, b: DayBar) {
  const t = o.trade;
  const level = o.outAtOpen ? EXIT_AT_OPEN : o.stop;
  const held = o.first + o.rest;
  let stopPrice: number | undefined;
  if (b.open <= level) stopPrice = b.open;
  else if (b.low <= level) stopPrice = level;
  if (stopPrice !== undefined) {
    const reason = o.outAtOpen ? 'exit_signal' : o.stop > t.initialStop ? 'trail_stop' : 'stop';
    t.exits.push({ share: held, index: i, price: stopPrice, reason });
    o.first = 0;
    o.rest = 0;
    return;
  }
  if (o.first > 0 && t.target !== null) {
    const fill = b.open >= t.target ? b.open : b.high >= t.target ? t.target : undefined;
    if (fill !== undefined) {
      t.exits.push({ share: o.first, index: i, price: fill, reason: 'target' });
      o.first = 0;
    }
  }
}

/** The trail (§3.6) and the exit-signal count (§3.7) at this bar's close, for tomorrow's orders. */
function planNext(o: Open, i: number, b: DayBar, bars: readonly DayBar[], entryBar = false) {
  if (!entryBar) {
    // A close above the highest high since entry, after a pullback of at least 2 bars that held
    // above the last leg's origin: the stop goes 1 tick under that pullback's low.
    const pullbackBars = i - o.highIndex - 1;
    if (b.close > o.high && pullbackBars >= 2 && o.pullbackLow > o.origin) {
      o.origin = o.pullbackLow;
      o.stop = Math.max(o.stop, round(o.pullbackLow - RULES.tick));
    }
    if (b.high > o.high) {
      o.high = b.high;
      o.highIndex = i;
      o.pullbackLow = Number.POSITIVE_INFINITY;
    } else o.pullbackLow = Math.min(o.pullbackLow, b.low);
    // A bear bar whose low the next bar breaks is an exit-signal bar; the second sends the rest out.
    const prev = bars[i - 1] as DayBar;
    if (o.bearBars.includes(i - 1) && b.low <= round(prev.low - RULES.tick)) {
      o.confirmedBears += 1;
      if (o.confirmedBears >= 2) o.outAtOpen = true;
    }
  }
  if (isBear(b)) o.bearBars.push(i);
}
