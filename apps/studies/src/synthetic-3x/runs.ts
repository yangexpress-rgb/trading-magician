import {
  planMachineSeries,
  seriesKey,
  simulateMachine,
  type BacktestInputs,
  type BacktestResult,
  type InstrumentRef,
} from '@tm/backtest';
import { machineInstruments, nyDate, type Bar, type MachineDefinition } from '@tm/domain';
import { DEFINITIONS } from './definitions';
import type { Series } from './synth';

const ID = DEFINITIONS.ids;

/** The app's instruments the machines use; VIX is an index, watched only. */
export const INSTRUMENTS: ReadonlyMap<string, InstrumentRef> = new Map([
  [ID.QQQ, { symbol: 'QQQ', assetClass: 'etf', lotSize: '1' }],
  [ID.TQQQ, { symbol: 'TQQQ', assetClass: 'etf', lotSize: '1' }],
  [ID.SQQQ, { symbol: 'SQQQ', assetClass: 'etf', lotSize: '1' }],
  [ID.VIX, { symbol: 'VIX', assetClass: 'index', lotSize: '1' }],
]);

/** A read copy's id: the instrument's own with its last group changed, still a uuid. */
export const readCopyId = (id: string) => `${id.slice(0, 24)}0000000000ad`;

export const inputsFor = (from: string, to: string): BacktestInputs => ({
  from,
  to,
  interval: '1d',
  ...DEFINITIONS.backtest,
});

/**
 * One engine run of a machine on the given bars by instrument id. Every series the machine's
 * plan asks for is filled from its instrument's bars, as a back test loads them.
 */
export function runMachine(
  def: MachineDefinition,
  bars: ReadonlyMap<string, readonly Bar[]>,
  inputs: BacktestInputs,
  instruments: ReadonlyMap<string, InstrumentRef> = INSTRUMENTS,
): BacktestResult {
  const series = new Map<string, Bar[]>();
  for (const plan of planMachineSeries(def, inputs)) {
    const own = bars.get(plan.spec.instrumentId);
    if (!own) throw new Error(`No bars for ${plan.spec.instrumentId}`);
    series.set(seriesKey(plan.spec), own.filter((b) => nyDate(b.start) <= plan.to) as Bar[]);
  }
  for (const id of machineInstruments(def)) {
    const key = seriesKey({
      instrumentId: id,
      interval: '1d',
      adjustment: inputs.adjustment,
      session: 'regular',
    });
    if (!series.has(key)) {
      const own = bars.get(id);
      if (!own) throw new Error(`No bars for ${id}`);
      series.set(key, own.filter((b) => nyDate(b.start) <= inputs.to) as Bar[]);
    }
  }
  return simulateMachine({
    definition: def,
    instruments,
    inputs,
    data: { series, dataVersions: ['synthetic-3x'], warnings: [] },
  });
}

/** Equity at each session's close from a run, on `from`..`to`. */
export function equityOf(r: BacktestResult, from: string, to: string): Series {
  const byDay = new Map<string, number>();
  for (const p of r.equity) byDay.set(nyDate(p.time), Number(p.equity));
  const days = [...byDay.keys()].filter((d) => d >= from && d <= to).sort();
  return { days, values: days.map((d) => byDay.get(d) as number) };
}

export interface Figures {
  returnPct: number;
  maxDrawdownPct: number;
  /** Return per unit of worst drawdown; null when there was no drawdown. */
  returnPerDrawdown: number | null;
}

/** Return, worst drawdown (peak to trough of the values) and their ratio. */
export function figuresOf(values: readonly number[], startValue = values[0]): Figures {
  const first = startValue as number;
  let peak = first;
  let worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    worst = Math.max(worst, (peak - v) / peak);
  }
  const returnPct = ((values.at(-1) as number) / first - 1) * 100;
  const maxDrawdownPct = worst * 100;
  return {
    returnPct,
    maxDrawdownPct,
    // Below 0.01% (cash) the ratio says nothing.
    returnPerDrawdown: maxDrawdownPct >= 0.01 ? returnPct / maxDrawdownPct : null,
  };
}

/**
 * Each calendar year's figures from a value series: the year runs from the last value of the
 * year before (or the first value) to its own last value, and its drawdown counts from the
 * year's own starting value.
 */
export function yearly(s: Series): { year: string; figures: Figures }[] {
  const out: { year: string; figures: Figures }[] = [];
  let start = s.values[0] as number;
  let current: string | undefined;
  let vals: number[] = [];
  const flush = () => {
    if (current === undefined || vals.length === 0) return;
    out.push({ year: current, figures: figuresOf(vals, start) });
    start = vals.at(-1) as number;
  };
  s.days.forEach((d, i) => {
    const y = d.slice(0, 4);
    if (y !== current) {
      flush();
      current = y;
      vals = [];
    }
    vals.push(s.values[i] as number);
  });
  flush();
  return out;
}

/** A value series on `from`..`to`, rebased to start at 1. */
export function slice(s: Series, from: string, to: string): Series {
  const idx = s.days.map((d, i) => [d, i] as const).filter(([d]) => d >= from && d <= to);
  const first = s.values[(idx[0] as readonly [string, number])[1]] as number;
  return { days: idx.map(([d]) => d), values: idx.map(([, i]) => (s.values[i] as number) / first) };
}

/** Cash at the T-bill: 1 grows by each day's rate over the calendar days since the last one. */
export function cashSeries(days: readonly string[], rates: readonly number[]): Series {
  const values = [1];
  for (let i = 1; i < days.length; i++) {
    const d = Math.round(
      (Date.parse(days[i] as string) - Date.parse(days[i - 1] as string)) / 86_400_000,
    );
    values.push((values[i - 1] as number) * (1 + ((rates[i - 1] as number) * d) / 360));
  }
  return { days: [...days], values };
}

/** Sessions spent in each state on `from`..`to` and the number of switches, from a run's report. */
export function stateCounts(r: BacktestResult, from: string, to: string) {
  const m = r.machine;
  const names = new Map((m?.states ?? []).map((s) => [s.id, s.name]));
  const sessions = new Map<string, number>();
  for (const s of m?.stays ?? []) {
    if (s.to < from || s.from > to) continue;
    const name = names.get(s.stateId) ?? s.stateId;
    sessions.set(name, (sessions.get(name) ?? 0) + s.sessions);
  }
  const switches = (m?.transitions ?? []).filter(
    (t) => t.kind === 'switch' && t.on >= from && t.on <= to,
  ).length;
  const byRow = new Map<string, number>();
  for (const t of m?.transitions ?? [])
    if (t.kind === 'switch' && t.on >= from && t.on <= to && t.rowId)
      byRow.set(t.rowId, (byRow.get(t.rowId) ?? 0) + 1);
  return { switches, sessions: Object.fromEntries(sessions), byRow: Object.fromEntries(byRow) };
}
