import {
  entryGroups,
  isOptionLeg,
  readsThisInstrument,
  scheduleOf,
  slotModeOf,
  type StrategyDefinition,
} from '@tm/domain';
import type Decimal from 'decimal.js';
import type { BacktestFill, BacktestTrade, ConditionBar } from './results';
import { checkDistance, MAX_TRACE_ROWS, TRACE_NEXT_SESSIONS, type TraceFill } from './trace';

/**
 * Strategy Tune slice 1b (design v3 §2, N998, ADR 0259): a traced back test of
 * a group strategy whose Enter when reads "this stock" (S00402's kind). One row
 * per session: what was held, how many members Enter when checked and passed,
 * the names entered, the names that met Enter when but were not funded, and
 * the near misses, each with its return over the next 1, 3, 5 and 10
 * sessions. On the Studio the companion then joins Pattern Lab's stored
 * features to each listed name by its lab instrument id and day (N998).
 *
 * Prices are Alpaca's, so the rows are read only by the run's owner in the
 * app: never by an agent tool (N964).
 */

/**
 * A near miss: a member Enter when found false on exactly one comparison, at
 * any distance from its threshold. Each comparison's near misses are counted
 * with their mean next returns. In an Enter when with "any of" groups this is a
 * reading of the comparisons, not of the tree.
 *
 * Only for choosing which names a session lists: near misses whose left side
 * sat within this share of its threshold (2%).
 */
export const NEAR_MISS_SHARE = 0.02;

/** Near-miss names a session lists (within NEAR_MISS_SHARE, the closest first). */
export const MAX_NEAR_NAMES = 10;

/** The day whose stored features a traced name is joined with. */
export type TraceFeatureDay = 'decision' | 'previous';

/**
 * Whether a run of these rules on these bars can be traced as a group (N998):
 * a Selection group with Enter when checked per member, one entry group, no
 * options, daily bars.
 */
export function groupTraceable(def: StrategyDefinition, interval: string): boolean {
  return (
    interval === '1d' &&
    slotModeOf(def) === 'selection' &&
    readsThisInstrument(def.entry.condition) &&
    entryGroups(def).length === 1 &&
    ![...def.entry.orders, ...def.exit.orders].some((o) => isOptionLeg(o))
  );
}

/**
 * Which day's features a name is joined with (v3 §2): a check taken after the
 * close reads that close, so that day's features; a check before the close (or
 * during the session) could not have seen that day's bar, so the day before.
 */
export function traceFeatureDay(def: StrategyDefinition): TraceFeatureDay {
  const s = scheduleOf(def);
  if (s.which === 'beforeOpen') return 'decision';
  if (s.bar === '1d' || s.which === 'last') return 'decision';
  return 'previous';
}

/** One name in a session's group. */
export interface TraceName {
  symbol: string;
  instrumentId: string;
  /** The name's return over the next 1, 3, 5 and 10 sessions from this close, in %. */
  next: (number | null)[];
  /**
   * The next session split at its open, in %: [overnight (this close to the next
   * open), daytime (the next open to its close)]; null where a bar had no open.
   */
  first?: FirstSplit;
  /** Near misses: the one comparison that was false, and how far from its threshold. */
  check?: string;
  dist?: number | null;
  /** Pattern Lab's instrument id the features were joined by; null when it has none. */
  lab?: string | null;
  /** The stored features (own, then ranks, as `traceFeatures.columns`); null when none. */
  f?: (number | null)[] | null;
}

export interface TraceHeld {
  symbol: string;
  quantity: number;
  value: number;
}

export interface GroupTraceRow {
  /** The step's end (the session's close), UTC ISO. */
  time: string;
  equity: number;
  /** Equity change over the step. */
  pnl: number;
  /** What the holdings were worth at the close. */
  value: number;
  held: TraceHeld[];
  fills?: (TraceFill & { symbol: string })[];
  /** Members Enter when checked this session; absent when it checked none. */
  checked?: number;
  /** Of those, the ones it found true. */
  passed?: number;
  /** Cycles opened from this session's picks. */
  entered?: TraceName[];
  /** Met Enter when, picked, but the cash or exposure room could not take them (N764). */
  notFunded?: TraceName[];
  /** Passed but neither entered nor not funded: already held, past the pick count, or halted. */
  passedOther?: number;
  near?: {
    /** Members false on exactly one comparison, at any distance. */
    count: number;
    /** By the comparison that alone was false: how many, and their mean next 1/3/5/10 returns. */
    byCheck: Record<string, NearByCheck>;
    /** Of them, within NEAR_MISS_SHARE of the threshold (the ones that can be listed). */
    close: number;
    /** The closest of those, up to MAX_NEAR_NAMES. */
    names: TraceName[];
  };
  /**
   * The mean next-1/3/5/10 return of each group this session, in %: every
   * member checked, those that passed, entered, not funded, near misses.
   */
  means?: Record<TraceGroupKey, (number | null)[]>;
  /** Each group's mean overnight and daytime return of the next session, in % (see TraceName.first). */
  firstMeans?: Record<TraceGroupKey, FirstSplit>;
}

/** [overnight, daytime] of the next session, in %. */
export type FirstSplit = [number | null, number | null];

export type TraceGroupKey = 'checked' | 'passed' | 'entered' | 'notFunded' | 'near';

/** One comparison's near misses in a session (N998). */
export interface NearByCheck {
  count: number;
  /** Mean next 1/3/5/10 return, in %; null where none had one. */
  mean: (number | null)[];
}

/** What the Studio joined to a group trace (N998); absent when no join ran (Railway). */
export interface TraceFeatures {
  version: number;
  /** Column labels of each name's `f`, in order. */
  columns: string[];
  day: TraceFeatureDay;
  /** Names joined with features, and names the store had none for (by lab id and day). */
  joined: number;
  missing: number;
  /** Why no join ran, when it could not. */
  note?: string;
  /** Slice 1c: trades given their decision day's VIX level, of all trades. */
  vix?: { trades: number; joined: number };
}

interface Pending {
  time: string;
  checked: number[];
  passed: number[];
  entered: number[];
  notFunded: number[];
  near: { i: number; check: string; dist: number | null }[];
}

export interface GroupTraceStep {
  time: string;
  equity: Decimal;
  value: Decimal;
  held: { instrumentId: string; quantity: Decimal; value: Decimal }[];
}

const round = (x: number, places: number) => {
  const f = 10 ** places;
  return Math.round(x * f) / f;
};

/**
 * Whether a member's false Enter when row is a near miss: exactly one of its
 * comparisons false, at any distance; with that comparison and how far its left
 * side sat from the threshold (null where it cannot be measured).
 */
export function nearMiss(row: ConditionBar): { check: string; dist: number | null } | undefined {
  if (row.truth !== false) return undefined;
  // Groups are checks too, without values: only comparisons count.
  const failed = row.checks.filter(
    (c) => c.truth === false && (c.left !== undefined || c.right !== undefined),
  );
  if (failed.length !== 1) return undefined;
  const c = failed[0] as (typeof failed)[number];
  const left = c.left === undefined || c.left === null ? null : Number(c.left);
  const right = c.right === undefined || c.right === null ? null : Number(c.right);
  const dist = checkDistance(
    left !== null && Number.isFinite(left) ? left : null,
    right !== null && Number.isFinite(right) ? right : null,
  );
  return { check: c.id, dist };
}

/**
 * Collects a traced group run as the engine goes: each member's Enter when
 * outcome, the picks entered and not funded, and every member's close, so each
 * name's next returns can be read at the end.
 */
export class GroupTracer {
  private readonly index: Map<string, number>;
  private readonly steps: (GroupTraceStep & { closes: Float64Array; opens: Float64Array })[] = [];
  private readonly sessions = new Map<string, Pending>();

  /** The members, then the benchmark (SPY) where the run holds its bars: each step's prices by these. */
  readonly tracked: readonly string[];

  constructor(
    readonly members: readonly string[],
    private readonly symbol: (id: string) => string,
    /** SPY's instrument id when the run loaded its bars on the traded interval (slice 1c). */
    readonly benchmark?: string,
  ) {
    this.index = new Map(members.map((id, i) => [id, i]));
    this.tracked = benchmark && !this.index.has(benchmark) ? [...members, benchmark] : members;
  }

  private pending(time: string): Pending {
    let p = this.sessions.get(time);
    if (!p) {
      p = { time, checked: [], passed: [], entered: [], notFunded: [], near: [] };
      this.sessions.set(time, p);
    }
    return p;
  }

  /** One member's Enter when row at a check. */
  check(time: string, instrumentId: string, row: ConditionBar) {
    const i = this.index.get(instrumentId);
    if (i === undefined) return;
    const p = this.pending(time);
    p.checked.push(i);
    if (row.truth === true) p.passed.push(i);
    else {
      const miss = nearMiss(row);
      if (miss) p.near.push({ i, ...miss });
    }
  }

  /** A pick decided at `time` opened a cycle. */
  enter(time: string, instrumentId: string) {
    const i = this.index.get(instrumentId);
    if (i !== undefined) this.pending(time).entered.push(i);
  }

  /** A pick decided at `time` was met, not funded (N764): its cycle was taken out. */
  notFunded(time: string, instrumentId: string) {
    const i = this.index.get(instrumentId);
    if (i === undefined) return;
    const p = this.pending(time);
    const at = p.entered.indexOf(i);
    if (at >= 0) p.entered.splice(at, 1);
    p.notFunded.push(i);
  }

  /** The step's holdings and every member's open and close (NaN where it had no bar then). */
  step(s: GroupTraceStep, closes: Float64Array, opens?: Float64Array) {
    if (this.steps.length < MAX_TRACE_ROWS)
      this.steps.push({ ...s, closes, opens: opens ?? new Float64Array(closes.length).fill(NaN) });
  }

  /** Each cycle of the run as a TraceTrade (slice 1c): timing, what it left behind, SPY beside it. */
  tradeRows(input: {
    fills: readonly BacktestFill[];
    trades: readonly BacktestTrade[];
  }): TraceTrade[] {
    const steps = this.steps;
    const ends = steps.map((s) => Date.parse(s.time));
    const stepIndex = (time: string) => {
      const t = Date.parse(time);
      let lo = 0;
      let hi = ends.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((ends[mid] as number) < t) lo = mid + 1;
        else hi = mid;
      }
      return lo < steps.length ? lo : -1;
    };
    const spyAt = this.benchmark ? this.tracked.indexOf(this.benchmark) : -1;
    const at = (k: number, i: number, what: 'opens' | 'closes') => {
      const v = steps[k]?.[what][i];
      return v !== undefined && Number.isFinite(v) && v > 0 ? v : null;
    };
    const pct = (to: number | null, from: number | null) =>
      to === null || from === null ? null : round((to / from - 1) * 100, 4);
    const byCycle = new Map<number, BacktestFill[]>();
    for (const f of input.fills) byCycle.set(f.cycle, [...(byCycle.get(f.cycle) ?? []), f]);
    const out: TraceTrade[] = [];
    for (const t of input.trades) {
      const own = byCycle.get(t.cycle) ?? [];
      const first = own.find((f) => f.phase === 'entry');
      if (!first || t.status === 'aborted') continue;
      const i = this.index.get(first.instrumentId);
      if (i === undefined) continue;
      const last = t.status === 'closed' ? own.at(-1) : undefined;
      const e = stepIndex(first.time);
      const x = last ? stepIndex(last.time) : -1;
      if (e < 0) continue;
      const entryPx = Number(first.price);
      const exitPx = last ? Number(last.price) : null;
      const span = (from: number, to: number, who: number) =>
        from < 0 || to >= steps.length || from >= to || who < 0
          ? null
          : pct(at(to, who, 'opens'), at(from, who, 'opens'));
      const closed = x > e;
      const entryShift = (who: number) =>
        TIMING_SHIFTS.map((d) => (closed ? span(e + d, x, who) : null));
      const exitShift = (who: number) =>
        TIMING_SHIFTS.map((d) => (closed ? span(e, x + d, who) : null));
      let best: number | null = null;
      let worst: number | null = null;
      for (let k = e; k < (closed ? x : steps.length); k++) {
        const c = at(k, i, 'closes');
        if (c === null) continue;
        const r = (c / entryPx - 1) * 100;
        best = best === null ? r : Math.max(best, r);
        worst = worst === null ? r : Math.min(worst, r);
      }
      out.push({
        cycle: t.cycle,
        symbol: this.symbol(first.instrumentId),
        instrumentId: first.instrumentId,
        decided: e > 0 ? (steps[e - 1]?.time ?? null) : null,
        entry: first.time,
        exit: last?.time ?? null,
        sessions: closed ? x - e : null,
        returnPct: t.returnPct === null ? null : round(Number(t.returnPct), 4),
        ...(t.exitReason ? { exitReason: t.exitReason } : {}),
        spy: closed ? span(e, x, spyAt) : null,
        shifts: {
          entry: entryShift(i),
          exit: exitShift(i),
          spyEntry: entryShift(spyAt),
          spyExit: exitShift(spyAt),
        },
        best: best === null ? null : round(best, 4),
        worst: worst === null ? null : round(worst, 4),
        after: AFTER_EXIT_SESSIONS.map((k) =>
          closed && exitPx ? pct(at(x + k - 1, i, 'closes'), exitPx) : null,
        ),
      });
    }
    return out;
  }

  finish(input: {
    initialEquity: Decimal;
    fills: readonly BacktestFill[];
    trades: readonly BacktestTrade[];
  }): GroupTraceRow[] {
    const steps = this.steps;
    const stepAt = new Map(steps.map((s, k) => [s.time, k]));
    const reasons = new Map(input.trades.map((t) => [t.cycle, t.exitReason]));
    const ends = steps.map((s) => Date.parse(s.time));
    const stepOf = (time: string) => {
      const t = Date.parse(time);
      let lo = 0;
      let hi = ends.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((ends[mid] as number) < t) lo = mid + 1;
        else hi = mid;
      }
      return steps[lo]?.time;
    };
    const fillsAt = new Map<string, (TraceFill & { symbol: string })[]>();
    for (const f of input.fills) {
      const at = stepOf(f.time);
      if (at === undefined) continue;
      const list = fillsAt.get(at) ?? [];
      const reason = f.phase === 'entry' ? undefined : reasons.get(f.cycle);
      list.push({
        symbol: this.symbol(f.instrumentId),
        side: f.side,
        phase: f.phase,
        quantity: Number(f.quantity),
        price: Number(f.price),
        cycle: f.cycle,
        ...(reason ? { reason } : {}),
      });
      fillsAt.set(at, list);
    }
    /** Member i's next-h-session returns from step k, over the next steps it had a close. */
    const nextOf = (k: number, i: number): (number | null)[] => {
      const from = steps[k]?.closes[i];
      if (from === undefined || !Number.isFinite(from) || from === 0)
        return TRACE_NEXT_SESSIONS.map(() => null);
      const out: (number | null)[] = [];
      let seen = 0;
      let h = 0;
      for (let j = k + 1; j < steps.length && h < TRACE_NEXT_SESSIONS.length; j++) {
        const c = steps[j]?.closes[i] as number;
        if (!Number.isFinite(c)) continue;
        seen += 1;
        while (h < TRACE_NEXT_SESSIONS.length && TRACE_NEXT_SESSIONS[h] === seen) {
          out.push(round((c / from - 1) * 100, 4));
          h += 1;
        }
      }
      while (out.length < TRACE_NEXT_SESSIONS.length) out.push(null);
      return out;
    };
    /** Member i's next session from step k, split at its open: [overnight, daytime] in %. */
    const firstOf = (k: number, i: number): FirstSplit => {
      const from = steps[k]?.closes[i];
      if (from === undefined || !Number.isFinite(from) || from === 0) return [null, null];
      for (let j = k + 1; j < steps.length; j++) {
        const c = steps[j]?.closes[i] as number;
        if (!Number.isFinite(c)) continue;
        const o = steps[j]?.opens[i] as number;
        if (!Number.isFinite(o) || o === 0) return [null, null];
        return [round((o / from - 1) * 100, 4), round((c / o - 1) * 100, 4)];
      }
      return [null, null];
    };
    const nameOf = (k: number, i: number): TraceName => {
      const id = this.members[i] as string;
      const first = firstOf(k, i);
      return {
        symbol: this.symbol(id),
        instrumentId: id,
        next: nextOf(k, i),
        ...(first[0] !== null ? { first } : {}),
      };
    };
    const firstMean = (k: number, list: readonly number[]): FirstSplit => {
      let on = 0;
      let day = 0;
      let count = 0;
      for (const i of list) {
        const [a, b] = firstOf(k, i);
        if (a === null || b === null) continue;
        on += a;
        day += b;
        count += 1;
      }
      return count === 0 ? [null, null] : [round(on / count, 4), round(day / count, 4)];
    };
    const mean = (k: number, list: readonly number[]) =>
      TRACE_NEXT_SESSIONS.map((_, h) => {
        let sum = 0;
        let count = 0;
        for (const i of list) {
          const v = nextOf(k, i)[h];
          if (v === null || v === undefined) continue;
          sum += v;
          count += 1;
        }
        return count === 0 ? null : round(sum / count, 4);
      });

    let prevEquity = input.initialEquity.toNumber();
    return steps.map((s, k) => {
      const equity = s.equity.toNumber();
      const row: GroupTraceRow = {
        time: s.time,
        equity: round(equity, 2),
        pnl: round(equity - prevEquity, 2),
        value: round(s.value.toNumber(), 2),
        held: s.held.map((h) => ({
          symbol: this.symbol(h.instrumentId),
          quantity: h.quantity.toNumber(),
          value: round(h.value.toNumber(), 2),
        })),
      };
      prevEquity = equity;
      const fills = fillsAt.get(s.time);
      if (fills) row.fills = fills;
      const p = this.sessions.get(s.time);
      if (p && stepAt.get(s.time) === k && (p.checked.length > 0 || p.entered.length > 0)) {
        const picked = new Set([...p.entered, ...p.notFunded]);
        const byIds = new Map<string, number[]>();
        for (const x of p.near) byIds.set(x.check, [...(byIds.get(x.check) ?? []), x.i]);
        const byCheck: Record<string, NearByCheck> = {};
        for (const [check, list] of byIds)
          byCheck[check] = { count: list.length, mean: mean(k, list) };
        const close = p.near
          .filter((x) => x.dist !== null && Math.abs(x.dist) <= NEAR_MISS_SHARE)
          .sort((a, b) => Math.abs(a.dist as number) - Math.abs(b.dist as number));
        const nearIds = p.near.map((x) => x.i);
        row.checked = p.checked.length;
        row.passed = p.passed.length;
        row.entered = p.entered.map((i) => nameOf(k, i));
        row.notFunded = p.notFunded.map((i) => nameOf(k, i));
        row.passedOther = p.passed.filter((i) => !picked.has(i)).length;
        row.near = {
          count: p.near.length,
          byCheck,
          close: close.length,
          names: close
            .slice(0, MAX_NEAR_NAMES)
            .map((x) => ({ ...nameOf(k, x.i), check: x.check, dist: x.dist })),
        };
        row.means = {
          checked: mean(k, p.checked),
          passed: mean(k, p.passed),
          entered: mean(k, p.entered),
          notFunded: mean(k, p.notFunded),
          near: mean(k, nearIds),
        };
        row.firstMeans = {
          checked: firstMean(k, p.checked),
          passed: firstMean(k, p.passed),
          entered: firstMean(k, p.entered),
          notFunded: firstMean(k, p.notFunded),
          near: firstMean(k, nearIds),
        };
      }
      return row;
    });
  }
}

/** Sessions a trade's entry or exit is moved by in the timing curves (slice 1c): -3 to +3. */
export const TIMING_SHIFTS = [-3, -2, -1, 0, 1, 2, 3] as const;
/** Sessions after an exit whose close the "left behind" figures read: the exit session is 1. */
export const AFTER_EXIT_SESSIONS = [1, 5, 10] as const;

/**
 * One trade of a traced group run, read for the diagnosis (N998, slice 1c): percentages only.
 * Shifted returns go open to open, before costs: `entry[i]` buys TIMING_SHIFTS[i] sessions from
 * the real entry and sells at the real exit; `exit[i]` buys at the real entry and sells
 * TIMING_SHIFTS[i] sessions from the real exit. Earlier entries are hindsight: the signal had
 * not fired yet. Null where the moved day falls outside the trade or the run.
 */
export interface TraceTrade {
  cycle: number;
  symbol: string;
  instrumentId: string;
  /** The close the entry was decided at (the session before the entry fill), and the fills. */
  decided: string | null;
  entry: string;
  exit: string | null;
  /** Sessions from the entry fill to the exit fill. */
  sessions: number | null;
  /** The cycle's own net return, % of what it paid. */
  returnPct: number | null;
  exitReason?: string;
  /** SPY over the same open-to-open span; null where the run has no SPY bars. */
  spy: number | null;
  shifts: {
    entry: (number | null)[];
    exit: (number | null)[];
    /** SPY over each shifted span, for the curves less SPY. */
    spyEntry: (number | null)[];
    spyExit: (number | null)[];
  };
  /** Best and worst close while held, % from the entry fill price. */
  best: number | null;
  worst: number | null;
  /** Closes after the exit, % from the exit fill price, by AFTER_EXIT_SESSIONS. */
  after: (number | null)[];
  /** VIX level on the decision day; the companion joins it on the Studio (slice 1c). */
  vix?: number | null;
}

/** Pooled next returns of one group over a set of sessions: every name counted once a session. */
export interface GroupReturns {
  key: TraceGroupKey;
  /** Names counted (sessions × names); for `checked` and `passed`, from the session counts. */
  names: number;
  /** Mean next-1/3/5/10 return, in %, weighted by names; null when none. */
  mean: (number | null)[];
  /** Mean [overnight, daytime] of the next session, in %, weighted by names; absent in older traces. */
  first?: FirstSplit;
}

/**
 * Each group's mean next returns over the rows given, weighting each session's
 * mean by its names: the run's or a year's "did the picks beat the rest" table.
 */
export function groupReturns(rows: readonly GroupTraceRow[]): GroupReturns[] {
  const keys: TraceGroupKey[] = ['entered', 'notFunded', 'near', 'passed', 'checked'];
  return keys.map((key) => {
    let names = 0;
    const sum = TRACE_NEXT_SESSIONS.map(() => 0);
    const count = TRACE_NEXT_SESSIONS.map(() => 0);
    const split = { on: 0, day: 0, count: 0 };
    for (const r of rows) {
      const m = r.means?.[key];
      if (!m) continue;
      const n =
        key === 'checked'
          ? (r.checked ?? 0)
          : key === 'passed'
            ? (r.passed ?? 0)
            : key === 'near'
              ? (r.near?.count ?? 0)
              : (r[key]?.length ?? 0);
      if (n === 0) continue;
      names += n;
      m.forEach((v, h) => {
        if (v === null) return;
        sum[h] = (sum[h] as number) + v * n;
        count[h] = (count[h] as number) + n;
      });
      const f = r.firstMeans?.[key];
      if (f && f[0] !== null && f[1] !== null) {
        split.on += f[0] * n;
        split.day += f[1] * n;
        split.count += n;
      }
    }
    return {
      key,
      names,
      ...(split.count > 0
        ? {
            first: [
              round(split.on / split.count, 4),
              round(split.day / split.count, 4),
            ] as FirstSplit,
          }
        : {}),
      mean: sum.map((s, h) =>
        (count[h] as number) === 0 ? null : round(s / (count[h] as number), 4),
      ),
    };
  });
}

/** One comparison's near misses pooled over a set of sessions (slice 1c's table). */
export interface NearReturns {
  check: string;
  names: number;
  mean: (number | null)[];
}

/**
 * Each comparison's near misses over the rows given: how many members it alone
 * made false, and their mean next returns, weighting each session by its count.
 * Most first.
 */
export function nearReturns(rows: readonly GroupTraceRow[]): NearReturns[] {
  const by = new Map<string, { names: number; sum: number[]; count: number[] }>();
  for (const r of rows)
    for (const [check, b] of Object.entries(r.near?.byCheck ?? {})) {
      const acc = by.get(check) ?? {
        names: 0,
        sum: TRACE_NEXT_SESSIONS.map(() => 0),
        count: TRACE_NEXT_SESSIONS.map(() => 0),
      };
      acc.names += b.count;
      b.mean.forEach((v, h) => {
        if (v === null) return;
        acc.sum[h] = (acc.sum[h] as number) + v * b.count;
        acc.count[h] = (acc.count[h] as number) + b.count;
      });
      by.set(check, acc);
    }
  return [...by.entries()]
    .map(([check, a]) => ({
      check,
      names: a.names,
      mean: a.sum.map((v, h) =>
        (a.count[h] as number) === 0 ? null : round(v / (a.count[h] as number), 4),
      ),
    }))
    .sort((a, b) => b.names - a.names);
}
