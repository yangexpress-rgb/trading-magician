import { entryGroups, isOptionLeg, slotModeOf, type StrategyDefinition } from '@tm/domain';
import type Decimal from 'decimal.js';
import type {
  BacktestFill,
  BacktestTrade,
  ConditionBar,
  ConditionCheck,
  ConditionOutcome,
  StoredTruth,
} from './results';

/**
 * Strategy Tune slice 1a (design v3 §2, N997, ADR 0258): a traced back test's
 * session-by-session record. One row per step of a single-asset rules run on
 * daily bars: the asset's bar, what was held, the Entry and Exit checks with
 * every reading, and the stop levels the Exit rules watched. The worker and
 * the Studio's results route store it in pages of TRACE_PAGE_ROWS rows beside
 * the position timeline; the run keeps only `traceRows`.
 *
 * Prices are Alpaca's, so the rows are read only by the run's owner in the
 * app: never by an agent tool (N964).
 */

/** Rows per stored page of a run's trace. */
export const TRACE_PAGE_ROWS = 250;

/** Forward returns each row carries, in sessions (v3 §1: next 1, 3, 5 and 10). */
export const TRACE_NEXT_SESSIONS = [1, 3, 5, 10] as const;

/** Most rows a trace keeps (about 40 years of sessions); a longer run is traced up to it. */
export const MAX_TRACE_ROWS = 10_000;

/** The one instrument a rules strategy trades, or undefined when it trades none or several. */
export function tracedInstrument(def: StrategyDefinition): string | undefined {
  const orders = [...def.entry.orders, ...def.exit.orders];
  const ids = [...new Set(orders.map((o) => o.instrumentId).filter((id): id is string => !!id))];
  return ids.length === 1 ? ids[0] : undefined;
}

/**
 * Whether a run of these rules on these bars can be traced (N997): one traded stock or ETF, no
 * group or per-leg selection, no second entry group, no options, daily bars.
 */
export function traceable(def: StrategyDefinition, interval: string): boolean {
  return (
    interval === '1d' &&
    slotModeOf(def) === 'none' &&
    entryGroups(def).length === 1 &&
    ![...def.entry.orders, ...def.exit.orders].some((o) => isOptionLeg(o)) &&
    tracedInstrument(def) !== undefined
  );
}

/** One check as the trace keeps it: the recorded values, and how far it was from flipping. */
export interface TraceCheck {
  id: string;
  truth: StoredTruth;
  left: number | null;
  right: number | null;
  /**
   * How far the left side sat from the threshold, as a share of the threshold:
   * (left − right) / |right|. Positive: above it. Null when either side is
   * missing or the threshold is zero.
   */
  dist: number | null;
}

export interface TracePhase {
  truth: StoredTruth;
  outcome?: ConditionOutcome;
  checks: TraceCheck[];
}

export type TraceStopKind = 'atr_stop' | 'trailing_stop' | 'expected_move' | 'strategy_trail';

/** A stop level an Exit rule watched at this close. */
export interface TraceStop {
  kind: TraceStopKind;
  /** The level, in the units of `reads`. */
  level: number;
  /** The value it was compared with: the close, or the strategy's equity for `strategy_trail`. */
  reads: number;
  /** (reads − level) / reads: how far above the level the value sat, as a share. */
  dist: number | null;
}

export interface TraceFill {
  side: BacktestFill['side'];
  phase: BacktestFill['phase'];
  quantity: number;
  price: number;
  cycle: number;
  /** Exit fills: the rule that closed the cycle. */
  reason?: BacktestTrade['exitReason'];
}

export interface SessionTraceRow {
  /** The step's end (the session's close for daily bars), UTC ISO. */
  time: string;
  /** The asset's bar that ended then; nulls when it had no bar. */
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  /** Close-to-close return of the asset, in %. */
  ret: number | null;
  /** The asset's return over the next 1, 3, 5 and 10 sessions from this close, in %. */
  next: (number | null)[];
  /** Shares held after the step (negative: short). */
  quantity: number;
  /** What the holding was worth at the close. */
  value: number;
  equity: number;
  /** Equity change over the step. */
  pnl: number;
  /** The cycle held or being watched at the close. */
  cycle?: number;
  fills?: TraceFill[];
  entry?: TracePhase;
  exit?: TracePhase;
  stops?: TraceStop[];
}

const n = (v: string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const round = (x: number, places: number) => {
  const f = 10 ** places;
  return Math.round(x * f) / f;
};

/** How far a comparison's left side sat from its threshold, as a share of it. */
export function checkDistance(left: number | null, right: number | null): number | null {
  if (left === null || right === null || right === 0) return null;
  return round((left - right) / Math.abs(right), 6);
}

function tracePhase(bar: ConditionBar | undefined): TracePhase | undefined {
  if (!bar) return undefined;
  const checks = bar.checks
    .filter((c: ConditionCheck) => c.left !== undefined || c.right !== undefined)
    .map((c: ConditionCheck) => {
      const left = n(c.left);
      const right = n(c.right);
      return { id: c.id, truth: c.truth, left, right, dist: checkDistance(left, right) };
    });
  return {
    truth: bar.truth,
    ...(bar.outcome ? { outcome: bar.outcome } : {}),
    checks,
  };
}

export interface TraceStep {
  time: string;
  bar?: { open: Decimal; high: Decimal; low: Decimal; close: Decimal };
  quantity: Decimal;
  value: Decimal;
  equity: Decimal;
  cycle?: number;
  stops: { kind: TraceStopKind; level: Decimal; reads: Decimal }[];
}

/**
 * Collects a traced run's steps as the engine goes, then joins them with the
 * fills and the recorded Entry and Exit checks. The checks come from the
 * recorders' whole logs, so the results' 2,500-bar cap (MAX_CONDITION_BARS)
 * does not apply to a trace.
 */
export class SessionTracer {
  private readonly steps: TraceStep[] = [];

  constructor(readonly instrumentId: string) {}

  step(s: TraceStep) {
    if (this.steps.length < MAX_TRACE_ROWS) this.steps.push(s);
  }

  finish(input: {
    initialEquity: Decimal;
    fills: readonly BacktestFill[];
    trades: readonly BacktestTrade[];
    entryBars: readonly ConditionBar[];
    exitBars: readonly ConditionBar[];
  }): SessionTraceRow[] {
    const entryAt = new Map<string, ConditionBar>();
    for (const b of input.entryBars) if (!b.instrumentId) entryAt.set(b.time, b);
    // The Exit is checked once for each open cycle; a single-asset run holds one at a time.
    const exitAt = new Map<string, ConditionBar>();
    for (const b of input.exitBars) exitAt.set(b.time, b);
    const reasons = new Map(input.trades.map((t) => [t.cycle, t.exitReason]));
    // A fill belongs to the step whose bar it filled in: the first step ending at or after it
    // (an order decided at one close fills at the next session's open).
    const ends = this.steps.map((s) => Date.parse(s.time));
    const stepOf = (time: string) => {
      const t = Date.parse(time);
      let lo = 0;
      let hi = ends.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((ends[mid] as number) < t) lo = mid + 1;
        else hi = mid;
      }
      return this.steps[lo]?.time;
    };
    const fillsAt = new Map<string, TraceFill[]>();
    for (const f of input.fills) {
      if (f.instrumentId !== this.instrumentId) continue;
      const at = stepOf(f.time);
      if (at === undefined) continue;
      const list = fillsAt.get(at) ?? [];
      const reason = f.phase === 'entry' ? undefined : reasons.get(f.cycle);
      list.push({
        side: f.side,
        phase: f.phase,
        quantity: Number(f.quantity),
        price: Number(f.price),
        cycle: f.cycle,
        ...(reason ? { reason } : {}),
      });
      fillsAt.set(at, list);
    }

    let prevEquity = input.initialEquity.toNumber();
    let prevClose: number | null = null;
    const rows: SessionTraceRow[] = this.steps.map((s) => {
      const close = s.bar ? s.bar.close.toNumber() : null;
      const equity = s.equity.toNumber();
      const row: SessionTraceRow = {
        time: s.time,
        open: s.bar ? s.bar.open.toNumber() : null,
        high: s.bar ? s.bar.high.toNumber() : null,
        low: s.bar ? s.bar.low.toNumber() : null,
        close,
        ret:
          close !== null && prevClose !== null && prevClose !== 0
            ? round((close / prevClose - 1) * 100, 4)
            : null,
        next: [],
        quantity: s.quantity.toNumber(),
        value: round(s.value.toNumber(), 2),
        equity: round(equity, 2),
        pnl: round(equity - prevEquity, 2),
      };
      if (s.cycle !== undefined) row.cycle = s.cycle;
      const fills = fillsAt.get(s.time);
      if (fills) row.fills = fills;
      const entry = tracePhase(entryAt.get(s.time));
      if (entry) row.entry = entry;
      const exit = tracePhase(exitAt.get(s.time));
      if (exit) row.exit = exit;
      if (s.stops.length > 0)
        row.stops = s.stops.map((x) => {
          const reads = x.reads.toNumber();
          const level = x.level.toNumber();
          return {
            kind: x.kind,
            level: round(level, 4),
            reads: round(reads, 4),
            dist: reads === 0 ? null : round((reads - level) / reads, 6),
          };
        });
      if (close !== null) prevClose = close;
      prevEquity = equity;
      return row;
    });
    fillNextReturns(rows);
    return rows;
  }
}

/** Each row's forward returns over the next 1, 3, 5 and 10 rows that have a close. */
export function fillNextReturns(rows: SessionTraceRow[]) {
  const priced = rows.map((r, i) => ({ i, close: r.close })).filter((r) => r.close !== null);
  const at = new Map(priced.map((p, k) => [p.i, k]));
  rows.forEach((r, i) => {
    const k = at.get(i);
    r.next = TRACE_NEXT_SESSIONS.map((h) => {
      if (k === undefined || r.close === null || r.close === 0) return null;
      const ahead = priced[k + h];
      return ahead ? round(((ahead.close as number) / r.close - 1) * 100, 4) : null;
    });
  });
}

/** One trade's best and worst close while held, from its entry price, in %. */
export interface TraceTradeExtremes {
  cycle: number;
  entryTime: string;
  exitTime: string | null;
  entryPrice: number;
  sessions: number;
  best: { pct: number; time: string } | null;
  worst: { pct: number; time: string } | null;
  /** The return at the exit fill, in %; null while still open. */
  exitPct: number | null;
  exitReason?: BacktestTrade['exitReason'];
}

/**
 * Each cycle's best and worst point from a trace (v3 §1 "per-trade best and
 * worst point"): closes while held, long or short, against the entry fill.
 */
export function traceTradeExtremes(rows: readonly SessionTraceRow[]): TraceTradeExtremes[] {
  const out: TraceTradeExtremes[] = [];
  let open: (TraceTradeExtremes & { long: boolean; cost: number; shares: number }) | undefined;
  const pct = (price: number, t: { entryPrice: number; long: boolean }) =>
    round((price / t.entryPrice - 1) * 100 * (t.long ? 1 : -1), 4);
  for (const r of rows) {
    for (const f of r.fills ?? []) {
      if (f.phase === 'entry') {
        if (!open || open.cycle !== f.cycle) {
          if (open) out.push(strip(open));
          open = {
            cycle: f.cycle,
            entryTime: r.time,
            exitTime: null,
            entryPrice: f.price,
            sessions: 0,
            best: null,
            worst: null,
            exitPct: null,
            long: f.side === 'buy',
            cost: f.price * f.quantity,
            shares: f.quantity,
          };
        } else {
          open.cost += f.price * f.quantity;
          open.shares += f.quantity;
          open.entryPrice = open.cost / open.shares;
        }
      } else if (open && open.cycle === f.cycle) {
        open.exitTime = r.time;
        open.exitPct = pct(f.price, open);
        if (f.reason) open.exitReason = f.reason;
      }
    }
    if (open && r.close !== null && r.quantity !== 0) {
      open.sessions += 1;
      const p = pct(r.close, open);
      if (!open.best || p > open.best.pct) open.best = { pct: p, time: r.time };
      if (!open.worst || p < open.worst.pct) open.worst = { pct: p, time: r.time };
    }
    if (open && open.exitTime !== null && r.quantity === 0) {
      out.push(strip(open));
      open = undefined;
    }
  }
  if (open) out.push(strip(open));
  return out;
}

function strip(
  t: TraceTradeExtremes & { long: boolean; cost: number; shares: number },
): TraceTradeExtremes {
  const { long: _l, cost: _c, shares: _s, ...rest } = t;
  void _l;
  void _c;
  void _s;
  return { ...rest, entryPrice: round(rest.entryPrice, 4) };
}
