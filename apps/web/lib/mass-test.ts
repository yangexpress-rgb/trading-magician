import type { BacktestRunSummaryDto } from '@tm/contracts';

/**
 * Mass Test sets as the page shows them (N995, ADR 0257): the strategy's runs grouped by set, and
 * the set's figures read together.
 */

export interface MassTestSet {
  id: string;
  /** Latest period first. */
  runs: BacktestRunSummaryDto[];
  /** The set's size when it was queued; `runs` can hold fewer when older runs fall off the list. */
  size: number;
  each: NonNullable<BacktestRunSummaryDto['massTest']>['each'];
  createdAt: string;
}

/** The sets among `runs` (newest first, as the list comes), newest set first. */
export function massTestSets(runs: readonly BacktestRunSummaryDto[]): MassTestSet[] {
  const sets = new Map<string, MassTestSet>();
  for (const r of runs) {
    if (!r.massTest) continue;
    const set = sets.get(r.massTest.id) ?? {
      id: r.massTest.id,
      runs: [],
      size: r.massTest.runs,
      each: r.massTest.each,
      createdAt: r.createdAt,
    };
    set.runs.push(r);
    sets.set(r.massTest.id, set);
  }
  for (const set of sets.values()) {
    set.runs.sort((a, b) => (a.massTest?.run ?? 0) - (b.massTest?.run ?? 0));
  }
  return [...sets.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Net return and deepest fall of something held over one period, %. */
export interface PeriodFigures {
  netReturnPct: number;
  maxDrawdownPct: number;
}

export interface SeriesSummary {
  periods: number;
  positive: number;
  averagePct: number;
  medianPct: number;
  /** The weakest period's return, and its place in the set (1 = latest). */
  worstPct: number;
  worstRun: number;
  worstDrawdownPct: number;
}

const median = (v: readonly number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
};

/** The figures of the periods that have them; null when none has. */
export function summariseSeries(
  periods: readonly { run: number; figures: PeriodFigures | null }[],
): SeriesSummary | null {
  const have = periods.filter((p): p is { run: number; figures: PeriodFigures } => !!p.figures);
  if (have.length === 0) return null;
  const returns = have.map((p) => p.figures.netReturnPct);
  const worst = have.reduce((a, b) => (b.figures.netReturnPct < a.figures.netReturnPct ? b : a));
  return {
    periods: have.length,
    positive: returns.filter((r) => r > 0).length,
    averagePct: returns.reduce((a, b) => a + b, 0) / returns.length,
    medianPct: median(returns),
    worstPct: worst.figures.netReturnPct,
    worstRun: worst.run,
    worstDrawdownPct: Math.max(...have.map((p) => p.figures.maxDrawdownPct)),
  };
}

/** The strategy's own figures for a completed run. */
export function strategyFigures(run: BacktestRunSummaryDto): PeriodFigures | null {
  if (run.status !== 'completed' || !run.metrics) return null;
  return {
    netReturnPct: Number(run.metrics.netReturnPct),
    maxDrawdownPct: Number(run.metrics.maxDrawdownPct),
  };
}

/** SPY or QQQ bought and held over the run's window, once the run is set against the market. */
export function heldFigures(
  run: BacktestRunSummaryDto,
  symbol: 'spy' | 'qqq',
): PeriodFigures | null {
  const vs = run.vsMarket;
  if (!vs || 'unavailable' in vs) return null;
  const held = symbol === 'spy' ? vs.window.spy : vs.window.qqq;
  return held ? { netReturnPct: held.netReturnPct, maxDrawdownPct: held.maxDrawdownPct } : null;
}

const ACTIVE = new Set(['queued', 'running']);

/** "3 of 5 done"; canceled and failed runs count as done. */
export function setProgress(set: MassTestSet): { done: number; active: number } {
  const active = set.runs.filter((r) => ACTIVE.has(r.status)).length;
  return { done: set.runs.length - active, active };
}
