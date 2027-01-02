import type { Comparison, ConditionNode, StrategyDefinition } from '@tm/domain';
import { TIMING_SHIFTS, type TraceTrade } from './trace-group';

/**
 * Strategy Tune slice 1c (design v2 §4 items 1 to 4, v3 §2; N998, ADR 0259): the diagnosis of
 * a traced group run, read from its trades and rows. Nothing here picks a version: it says
 * where the rules make and lose money as they are. Every figure is a percentage or a count.
 */

/** The run again with one Entry comparison taken out (item 2): whole-run figures. */
export interface TraceRemoval {
  /** The comparison's node id in the strategy's Enter when. */
  check: string;
  netReturnPct: number;
  maxDrawdownPct: number;
  trades: number;
  /** Mean net return of a closed trade, %. */
  averageTradePct: number | null;
  /** Its trades less SPY over the same days, % a trade, t grouped by entry month. */
  vsSpy: { differencePct: number; t: number | null; trades: number } | null;
  /** Why it was not run, when it was not (a comparison under "any of" or "not"). */
  skipped?: string;
}

/**
 * The Enter when with each comparison taken out in turn. Only a comparison reached through
 * "all of" groups that are not negated can be taken out cleanly; any other is listed with the
 * reason and no definition. The strategy itself is never changed.
 */
export function entryRemovals(
  def: StrategyDefinition,
): { check: string; definition?: StrategyDefinition; skipped?: string }[] {
  const out: { check: string; definition?: StrategyDefinition; skipped?: string }[] = [];
  const walk = (node: ConditionNode, clean: boolean) => {
    if (node.kind === 'comparison') {
      if (!clean) {
        out.push({ check: node.id, skipped: 'It sits under "any of" or "not"' });
        return;
      }
      const definition = structuredClone(def);
      const cut = drop(definition.entry.condition, node.id);
      out.push(
        cut
          ? { check: node.id, definition }
          : { check: node.id, skipped: 'Enter when would be left empty' },
      );
      return;
    }
    for (const c of node.children) walk(c, clean && node.op === 'and' && !node.negate);
  };
  walk(def.entry.condition, true);
  return out;
}

/** Removes the node with `id` from the tree in place; false when a group would be left empty. */
function drop(node: ConditionNode, id: string): boolean {
  if (node.kind === 'comparison') return false;
  const at = node.children.findIndex((c) => c.id === id);
  if (at >= 0) {
    if (node.children.length === 1) return false;
    node.children.splice(at, 1);
    return true;
  }
  return node.children.some((c) => drop(c, id));
}

/** The comparisons of an Enter when, in order, for labels. */
export function entryComparisons(def: StrategyDefinition): Comparison[] {
  const out: Comparison[] = [];
  const walk = (n: ConditionNode) => {
    if (n.kind === 'comparison') out.push(n);
    else n.children.forEach(walk);
  };
  walk(def.entry.condition);
  return out;
}

const mean = (v: readonly number[]) =>
  v.length === 0 ? null : Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 1e4) / 1e4;

/** Which trades a figure reads: all, or without one or more calendar years (by the decision). */
export interface TradeFilter {
  without?: readonly string[];
  year?: string;
}

const yearOf = (t: TraceTrade) => (t.decided ?? t.entry).slice(0, 4);

export function pickTrades(trades: readonly TraceTrade[], f: TradeFilter = {}): TraceTrade[] {
  return trades.filter((t) => {
    const y = yearOf(t);
    if (f.year && y !== f.year) return false;
    return !f.without?.includes(y);
  });
}

/** One point of a timing curve: the shift, the trades it could be read for, the means. */
export interface TimingPoint {
  shift: number;
  /** Earlier entries: the signal had not fired yet, so not tradable. */
  hindsight: boolean;
  /** Trades with both this shift and the real timing (shift 0) inside the trade and the run. */
  trades: number;
  meanPct: number | null;
  /** The same trades' mean change against their real timing, % points. */
  changePct: number | null;
  /** The change less SPY's change over the same spans; null where the run had no SPY bars. */
  changeLessSpyPct: number | null;
}

/**
 * Item 1: each trade replayed with its entry (or exit) moved 3, 2 and 1 sessions earlier and
 * later, open to open before costs, against the real timing at shift 0. Each point reads the
 * trades it can (a one-session trade has no entry moved later than its exit), and gives their
 * change against their own real timing.
 */
export function timingCurve(trades: readonly TraceTrade[], side: 'entry' | 'exit'): TimingPoint[] {
  const spy = side === 'entry' ? 'spyEntry' : 'spyExit';
  return TIMING_SHIFTS.map((shift, i) => {
    const both = trades.filter((t) => t.shifts[side][i] !== null && t.shifts[side][3] !== null);
    const at = (t: TraceTrade) => t.shifts[side][i] as number;
    const real = (t: TraceTrade) => t.shifts[side][3] as number;
    const withSpy = both.filter((t) => t.shifts[spy][i] !== null && t.shifts[spy][3] !== null);
    return {
      shift,
      hindsight: side === 'entry' && shift < 0,
      trades: both.length,
      meanPct: mean(both.map(at)),
      changePct: mean(both.map((t) => at(t) - real(t))),
      changeLessSpyPct:
        both.length > 0 && withSpy.length === both.length
          ? mean(
              both.map(
                (t) =>
                  at(t) - real(t) - ((t.shifts[spy][i] as number) - (t.shifts[spy][3] as number)),
              ),
            )
          : null,
    };
  });
}

/** Item 3: what the closed trades left behind, means in %. */
export interface LeftBehind {
  trades: number;
  /** The trade open to open, before costs (the timing curves' shift 0). */
  heldPct: number | null;
  bestPct: number | null;
  worstPct: number | null;
  /** Best while held less what the trade kept: profit given up before the exit. */
  givenUpPct: number | null;
  /** The close 1, 5 and 10 sessions after the exit (the exit session is 1), from the exit price. */
  afterPct: (number | null)[];
  /** Trades whose worst close was below -5% and that still ended above 0. */
  recovered: number;
}

export function leftBehind(trades: readonly TraceTrade[]): LeftBehind {
  const closed = trades.filter((t) => t.sessions !== null && t.shifts.entry[3] !== null);
  const held = closed.map((t) => t.shifts.entry[3] as number);
  const best = closed.flatMap((t) => (t.best === null ? [] : [t.best]));
  const worst = closed.flatMap((t) => (t.worst === null ? [] : [t.worst]));
  const gave = closed.flatMap((t) =>
    t.best === null ? [] : [Math.max(0, t.best - (t.shifts.entry[3] as number))],
  );
  return {
    trades: closed.length,
    heldPct: mean(held),
    bestPct: mean(best),
    worstPct: mean(worst),
    givenUpPct: mean(gave),
    afterPct: [0, 1, 2].map((k) =>
      mean(closed.flatMap((t) => (t.after[k] === null ? [] : [t.after[k] as number]))),
    ),
    recovered: closed.filter((t) => (t.worst ?? 0) < -5 && (t.returnPct ?? 0) > 0).length,
  };
}

/** One slice of item 4: how many trades, their mean net return, and less SPY. */
export interface ResultSlice {
  label: string;
  trades: number;
  meanPct: number | null;
  lessSpyPct: number | null;
  /** Sum of net returns, % points: how much of the whole the slice carries. */
  sumPct: number;
}

const slice = (label: string, trades: readonly TraceTrade[]): ResultSlice => {
  const net = trades.flatMap((t) => (t.returnPct === null ? [] : [t.returnPct]));
  const less = trades.flatMap((t) =>
    t.spy === null || t.shifts.entry[3] === null ? [] : [(t.shifts.entry[3] as number) - t.spy],
  );
  return {
    label,
    trades: trades.length,
    meanPct: mean(net),
    lessSpyPct: mean(less),
    sumPct: Math.round(net.reduce((a, b) => a + b, 0) * 1e4) / 1e4,
  };
};

/** Trade lengths the diagnosis groups by, in sessions held. */
export const LENGTH_BANDS: readonly { label: string; max: number }[] = [
  { label: '1-2 sessions', max: 2 },
  { label: '3-5 sessions', max: 5 },
  { label: '6-10 sessions', max: 10 },
  { label: '11+ sessions', max: Infinity },
];

export interface ResultSources {
  years: ResultSlice[];
  /** By the VIX level on the decision day, in thirds of the trades' own VIX values. */
  vix: ResultSlice[] | null;
  /** The VIX levels that split the thirds. */
  vixCuts: [number, number] | null;
  lengths: ResultSlice[];
  /** The five best trades' net returns summed, and their share of all trades' sum. */
  bestFivePct: number;
  bestFiveSharePct: number | null;
}

/** Item 4: where the result comes from, over the closed trades given. */
export function resultSources(trades: readonly TraceTrade[]): ResultSources {
  const closed = trades.filter((t) => t.sessions !== null);
  const years = [...new Set(closed.map(yearOf))].sort();
  const withVix = closed.filter((t) => typeof t.vix === 'number');
  let vix: ResultSlice[] | null = null;
  let vixCuts: [number, number] | null = null;
  if (withVix.length >= 3 && withVix.length === closed.length) {
    const v = withVix.map((t) => t.vix as number).sort((a, b) => a - b);
    const lo = v[Math.floor(v.length / 3)] as number;
    const hi = v[Math.floor((2 * v.length) / 3)] as number;
    vixCuts = [lo, hi];
    vix = [
      slice(
        `VIX below ${lo.toFixed(1)}`,
        withVix.filter((t) => (t.vix as number) < lo),
      ),
      slice(
        `VIX ${lo.toFixed(1)} to ${hi.toFixed(1)}`,
        withVix.filter((t) => (t.vix as number) >= lo && (t.vix as number) < hi),
      ),
      slice(
        `VIX ${hi.toFixed(1)} and above`,
        withVix.filter((t) => (t.vix as number) >= hi),
      ),
    ];
  }
  let from = 0;
  const lengths = LENGTH_BANDS.map((b) => {
    const s = slice(
      b.label,
      closed.filter((t) => (t.sessions as number) > from && (t.sessions as number) <= b.max),
    );
    from = b.max;
    return s;
  });
  const net = closed.flatMap((t) => (t.returnPct === null ? [] : [t.returnPct]));
  const all = net.reduce((a, b) => a + b, 0);
  const five = [...net]
    .sort((a, b) => b - a)
    .slice(0, 5)
    .reduce((a, b) => a + b, 0);
  return {
    years: years.map((y) =>
      slice(
        y,
        closed.filter((t) => yearOf(t) === y),
      ),
    ),
    vix,
    vixCuts,
    lengths,
    bestFivePct: Math.round(five * 1e4) / 1e4,
    bestFiveSharePct: all > 0 ? Math.round((five / all) * 1e4) / 100 : null,
  };
}
