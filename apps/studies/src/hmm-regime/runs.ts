import type { loadData } from '@tm/backtest';
import {
  dailyCloses,
  dataCoverage,
  maxDrawdown,
  planSeries,
  runWorkPackage,
  sharpe,
  simulate,
  WORK_PACKAGE_VERSION,
  type BacktestInputs,
  type BacktestResult,
  type BacktestWorkPackage,
} from '@tm/backtest';
import { nyDate, tradeStats, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import {
  armDefinition,
  backtestInputs,
  closesOn,
  gateBars,
  GATE_INSTRUMENTS,
  lagged,
  rotate,
  SPY_ID,
  STRESS_ID,
  VIX_ID,
  type Arm,
} from './arms';
import { dailyKey, type StudyData } from './data';
import type { RegimeSeries } from './regime';

/** The sessions of the sample SPY has a bar on: the engine decides at the close of each. */
export function sampleSessions(s: StudyData, inputs: BacktestInputs = backtestInputs()): string[] {
  const days = (s.data.series.get(dailyKey(SPY_ID)) ?? [])
    .map((b) => nyDate(b.start))
    .filter((d) => d >= inputs.from && d <= inputs.to);
  const calendar = tradingDays(inputs.from, inputs.to);
  if (days.length !== calendar.length || days.some((d, i) => d !== calendar[i]))
    throw new Error('SPY does not have a bar on every session of the sample');
  return days;
}

/** The switch each session's decision reads: its value after the session before. */
export const decisionStress = (regime: RegimeSeries, sessions: readonly string[]): boolean[] =>
  lagged(regime.days, regime.stress, sessions);

/** One engine run of an arm on the snapshot. */
export function runArm(
  s: StudyData,
  arm: Arm,
  sessions: readonly string[],
  stress: readonly boolean[],
  regimeDays: readonly string[],
  inputs: BacktestInputs = backtestInputs(),
): BacktestResult {
  const gate = (id: string, values: readonly number[]): [string, Bar[]] => [
    dailyKey(id),
    gateBars(sessions, values),
  ];
  const vix = lagged(regimeDays, closesOn(regimeDays, s.index.vix), sessions);
  return simulate({
    definition: armDefinition(arm),
    instruments: new Map([...s.universe.instruments, ...GATE_INSTRUMENTS]),
    inputs,
    data: {
      ...s.data,
      series: new Map([
        ...s.data.series,
        gate(
          STRESS_ID,
          stress.map((v) => (v ? 1 : 0)),
        ),
        gate(VIX_ID, vix),
      ]),
    },
    members: s.universe.members,
    memberSpans: s.universe.memberSpans,
  });
}

/** S00402 as the app's runner runs a package, for comparing with the arm and with stored runs. */
export async function runPackage(
  s: StudyData,
  inputs: BacktestInputs = backtestInputs(),
): Promise<BacktestResult> {
  const definition = armDefinition('C');
  const pkg: BacktestWorkPackage = {
    version: WORK_PACKAGE_VERSION,
    runId: 'hmm-regime-study',
    inputs,
    definition,
    instruments: s.universe.instruments,
    members: s.universe.members,
    memberSpans: s.universe.memberSpans,
    plans: planSeries(definition, inputs, s.universe.members),
    universeWarnings: [],
    readWarnings: [],
  };
  const out = await runWorkPackage(pkg, {
    bars: {
      getBars: (r) => {
        const bars = s.data.series.get(dailyKey(r.instrumentId)) ?? [];
        return Promise.resolve({
          bars: bars.filter((b) => nyDate(b.start) >= r.from && nyDate(b.start) <= r.to),
          dataVersion: 'snapshot',
          warnings: [],
        } as unknown as Awaited<ReturnType<Parameters<typeof loadData>[0]['getBars']>>);
      },
    },
  });
  if (out.status !== 'done') throw new Error(`The run was ${out.status}`);
  return out.result;
}

export const coverageOf = (s: StudyData) => {
  const inputs = backtestInputs();
  const plans = planSeries(armDefinition('C'), inputs, s.universe.members);
  return dataCoverage(s.data, plans, s.universe.instruments, inputs.from, inputs.to);
};

/** One filled entry: the session it was decided on, and what the trade came to. */
export interface Entry {
  cycle: number;
  symbol: string;
  decided: string;
  net: number;
  returnPct: number | null;
  open: boolean;
}

export function entriesOf(r: BacktestResult): Entry[] {
  const picks = new Map((r.cycles ?? []).map((c) => [c.cycle, c.pick]));
  return r.trades
    .filter((t) => t.status !== 'aborted')
    .map((t) => {
      const pick = picks.get(t.cycle);
      if (!pick) throw new Error(`Cycle ${t.cycle} has no pick`);
      return {
        cycle: t.cycle,
        symbol: pick.symbol,
        decided: nyDate(pick.time),
        net: Number(t.netPnl),
        returnPct: t.returnPct === null ? null : Number(t.returnPct),
        open: t.status === 'open',
      };
    });
}

export interface Figures {
  trades: number;
  open: number;
  winRate: number | null;
  averageReturnPct: number | null;
  profitFactor: number | null;
  netProfit: number;
  netReturn: number;
  maxDrawdown: number;
  returnOverDrawdown: number | null;
  sharpe: number | null;
  averageExposure: number;
}

const num = (d: Decimal | null | undefined) => (d ? d.toNumber() : null);

function figures(
  equity: BacktestResult['equity'],
  entries: readonly Entry[],
  start: Decimal,
): Figures {
  const values = equity.map((p) => new Decimal(p.equity));
  const profit = (values.at(-1) ?? start).minus(start);
  const drawdown = maxDrawdown(values, start);
  const closed = entries.filter((e) => !e.open);
  const stats = tradeStats(closed.map((e) => new Decimal(e.net)));
  const returns = closed.flatMap((e) => (e.returnPct === null ? [] : [e.returnPct]));
  const exposure = equity.map((p) => Number(p.grossExposure) / Number(p.equity));
  const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  return {
    trades: entries.length,
    open: entries.length - closed.length,
    winRate: num(stats.winRate),
    averageReturnPct: returns.length ? mean(returns) : null,
    profitFactor: num(stats.profitFactor),
    netProfit: profit.toNumber(),
    netReturn: profit.div(start).toNumber(),
    maxDrawdown: drawdown.toNumber(),
    returnOverDrawdown: drawdown.gt(0) ? profit.div(start).div(drawdown).toNumber() : null,
    sharpe: num(sharpe(dailyCloses(equity), start)),
    averageExposure: exposure.length ? mean(exposure) : 0,
  };
}

/** A run's figures at full precision, and by calendar year (trades by the year they were decided). */
export function summarise(r: BacktestResult): { all: Figures; years: Record<string, Figures> } {
  const start = new Decimal(r.metrics.initialCapital);
  const entries = entriesOf(r);
  const years: Record<string, Figures> = {};
  let before = start;
  for (const year of [...new Set(r.equity.map((p) => nyDate(p.time).slice(0, 4)))]) {
    const equity = r.equity.filter((p) => nyDate(p.time).startsWith(year));
    years[year] = figures(
      equity,
      entries.filter((e) => e.decided.startsWith(year)),
      before,
    );
    before = new Decimal(equity.at(-1)?.equity ?? before);
  }
  return { all: figures(r.equity, entries, start), years };
}

export interface Verdict {
  passed: boolean;
  checks: { name: string; passed: boolean; value: number | null; needed: number | null }[];
}

/** The smallest placebo value at or below which at least `share` of them lie (nearest rank). */
export function nearestRank(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] as number;
}

/** The four conditions of the spec's pass rule; every one must hold. */
export function judge(
  c: Figures,
  e: Figures,
  f: Figures,
  placebos: readonly Figures[],
  rule: { drawdownCut: number; profitKept: number; placeboPercentile: number },
): Verdict {
  const ratio = (x: Figures) => x.returnOverDrawdown;
  const bar = nearestRank(
    // A placebo that never drew down has no ratio; count it as above any candidate that earned less.
    placebos.map((p) => ratio(p) ?? (p.netReturn > 0 ? Infinity : 0)),
    rule.placeboPercentile,
  );
  const own = ratio(e);
  const other = ratio(f);
  const checks = [
    {
      name: "E's maximum drawdown is at least 20% smaller than C's",
      value: c.maxDrawdown > 0 ? 1 - e.maxDrawdown / c.maxDrawdown : null,
      needed: rule.drawdownCut,
    },
    {
      name: "E's net profit is at least 90% of C's",
      value: c.netProfit > 0 ? e.netProfit / c.netProfit : null,
      needed: rule.profitKept,
    },
    {
      name: "E's return over drawdown is at or above the placebos' 95th percentile",
      value: own,
      needed: bar,
    },
  ].map((x) => ({ ...x, passed: x.value !== null && x.value >= x.needed }));
  checks.push({
    name: "E's return over drawdown is above F's",
    value: own,
    needed: other as number,
    passed: own !== null && other !== null && own > other,
  });
  return { passed: checks.every((x) => x.passed), checks };
}

export const shifted = (stress: readonly boolean[], by: number) => rotate(stress, by);
