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
}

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
  private readonly steps: (GroupTraceStep & { closes: Float64Array })[] = [];
  private readonly sessions = new Map<string, Pending>();

  constructor(
    readonly members: readonly string[],
    private readonly symbol: (id: string) => string,
  ) {
    this.index = new Map(members.map((id, i) => [id, i]));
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

  /** The step's holdings and every member's close (NaN where it had no bar then). */
  step(s: GroupTraceStep, closes: Float64Array) {
    if (this.steps.length < MAX_TRACE_ROWS) this.steps.push({ ...s, closes });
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
    const nameOf = (k: number, i: number): TraceName => {
      const id = this.members[i] as string;
      return { symbol: this.symbol(id), instrumentId: id, next: nextOf(k, i) };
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
      }
      return row;
    });
  }
}

/** Pooled next returns of one group over a set of sessions: every name counted once a session. */
export interface GroupReturns {
  key: TraceGroupKey;
  /** Names counted (sessions × names); for `checked` and `passed`, from the session counts. */
  names: number;
  /** Mean next-1/3/5/10 return, in %, weighted by names; null when none. */
  mean: (number | null)[];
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
    }
    return {
      key,
      names,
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
