import type { BacktestResult } from '@tm/backtest';
import { nyDate, type Bar, type MachineDefinition } from '@tm/domain';
import Decimal from 'decimal.js';
import { closeBars, closesOf, fillAtDecidingClose, fillAtNextClose } from './bars';
import type { StudyData } from './data';
import { runVolTarget, volTargetDefinition } from './vol-target';
import { halfAndHalf, TRY2_ORDER, try2Passes, VOL_BANDS, volBanded } from './try2';
import { DEFINITIONS, FUNDS, type FundName, type WindowName } from './definitions';
import {
  delayed,
  machineOf,
  MACHINE_NAMES,
  readsFrom,
  withoutCollar,
  type MachineName,
} from './machines';
import {
  cashSeries,
  equityOf,
  figuresOf,
  INSTRUMENTS,
  inputsFor,
  readCopyId,
  runMachine,
  slice,
  stateCounts,
  yearly,
  type Figures,
} from './runs';
import {
  byYear,
  compounded,
  correlation,
  fitSpread,
  pairedReturns,
  ratesOn,
  synthetic,
  termsOf,
  type Series,
} from './synth';

const ID = DEFINITIONS.ids;
const FUND_ID: Record<FundName, string> = { QQQ: ID.QQQ, TQQQ: ID.TQQQ, SQQQ: ID.SQQQ };

/** The NDX closes and the T-bill rate on each of their days, from `from`. */
export function indexAndRates(d: StudyData, from: string = DEFINITIONS.syntheticFrom) {
  const all = closesOf(d.bars.NDX);
  const keep = all.days.map((day, i) => [day, i] as const).filter(([day]) => day >= from);
  const index: Series = {
    days: keep.map(([day]) => day),
    values: keep.map(([, i]) => all.values[i] as number),
  };
  return { index, rates: ratesOn(index.days, d.dtb3) };
}

export interface FundCheck {
  fund: FundName;
  spreadPct: number;
  fitGapPts: number;
  /** Over the whole check (2016-2026) and over the years after the fit (2021-2026). */
  correlation: { all: number; afterFit: number };
  returnPct: { synthetic: number; real: number; afterFitSynthetic: number; afterFitReal: number };
  years: { year: string; synthetic: number; real: number; gapPts: number }[];
  worstYearGapPts: number;
  /** The sessions where the two daily returns differ most, in percent, to find data faults. */
  worstDays: { day: string; synthetic: number; real: number }[];
  pass: boolean;
}

/** Step 1: the synthetic funds against the real ones from 2016, with the fitted spreads. */
export function checkFunds(d: StudyData): {
  checks: FundCheck[];
  spreads: Record<FundName, number>;
} {
  const { from, to } = DEFINITIONS.check;
  // Each synthetic fund starts on the check's first day, as the real series does.
  const { index, rates } = indexAndRates(d, from);
  const afterFit = '2021-01-04';
  const spreads = {} as Record<FundName, number>;
  const checks = FUNDS.map((fund): FundCheck => {
    const real = closesOf(d.bars[fund]);
    const fit = fund === 'QQQ' ? { spreadPct: 0, gapPts: 0 } : fitSpread(fund, index, rates, real);
    spreads[fund] = fit.spreadPct;
    const syn = synthetic(index, rates, termsOf(fund, fit.spreadPct));
    const all = pairedReturns(syn, real, from, to);
    const late = pairedReturns(syn, real, afterFit, to);
    const ys = byYear(all.days, all.a);
    const yr = byYear(all.days, all.b);
    const years = [...ys].map(([year, s]) => {
      const r = yr.get(year) as number;
      return { year, synthetic: s, real: r, gapPts: s - r };
    });
    const worst = Math.max(...years.map((y) => Math.abs(y.gapPts)));
    const corr = correlation(all.a, all.b);
    const tol = DEFINITIONS.tolerance;
    return {
      fund,
      spreadPct: fit.spreadPct,
      fitGapPts: fit.gapPts,
      correlation: { all: corr, afterFit: correlation(late.a, late.b) },
      returnPct: {
        synthetic: compounded(all.a),
        real: compounded(all.b),
        afterFitSynthetic: compounded(late.a),
        afterFitReal: compounded(late.b),
      },
      years,
      worstYearGapPts: worst,
      worstDays: all.days
        .map((day, i) => ({
          day,
          synthetic: (all.a[i] as number) * 100,
          real: (all.b[i] as number) * 100,
        }))
        .sort((x, y) => Math.abs(y.synthetic - y.real) - Math.abs(x.synthetic - x.real))
        .slice(0, 8),
      pass: corr >= tol.dailyCorrelation && worst <= tol.yearlyPts[fund],
    };
  });
  return { checks, spreads };
}

/**
 * The synthetic funds' bars, with the fitted spreads, filled at the next close. QQQ, which the
 * machines read, starts on `from` so its averages and all-time high are warm; TQQQ and SQQQ,
 * which they only trade, start at 100 on `tradedFrom`, the session before the run.
 */
export function syntheticBars(
  d: StudyData,
  spreads: Record<FundName, number>,
  from: string = DEFINITIONS.syntheticFrom,
  tradedFrom: string = from,
) {
  const out = new Map<string, Bar[]>();
  for (const fund of FUNDS) {
    const { index, rates } = indexAndRates(d, fund === 'QQQ' ? from : tradedFrom);
    const s = synthetic(index, rates, termsOf(fund, spreads[fund]));
    out.set(
      FUND_ID[fund],
      closeBars(s).bars.filter((b) => nyDate(b.start) >= from),
    );
  }
  out.set(ID.VIX, d.bars.VIX);
  return out;
}

const realBars = (d: StudyData, change: (b: readonly Bar[]) => Bar[] = (b) => [...b]) =>
  new Map<string, Bar[]>([
    [ID.QQQ, change(d.bars.QQQ)],
    [ID.TQQQ, change(d.bars.TQQQ)],
    [ID.SQQQ, change(d.bars.SQQQ)],
    [ID.VIX, d.bars.VIX],
  ]);

export interface RunFigures extends Figures {
  switches: number;
  /** Switches by the row that decided them. */
  byRow: Record<string, number>;
}

function run(
  def: MachineDefinition,
  bars: ReadonlyMap<string, readonly Bar[]>,
  from: string,
  to: string,
): RunFigures {
  const r = runMachine(def, bars, inputsFor(from, to));
  const eq = equityOf(r, from, to);
  return {
    ...figuresOf(eq.values, Number(DEFINITIONS.backtest.initialCapital)),
    switches: stateCounts(r, from, to).switches,
    byRow: stateCounts(r, from, to).byRow,
  };
}

export interface MachineCheck {
  machine: MachineName;
  window: WindowName;
  app: { returnPct: number; maxDrawdownPct: number };
  /** The study's engine on the real bars: should equal the app's run. */
  real: RunFigures;
  matchesApp: boolean;
  /** Real bars, filled at the next close (limit 1), with and without the 5% collar. */
  realNextClose: RunFigures;
  realNextCloseNoCollar: RunFigures;
  /** As above with a flat volume, so S00123's row 7 can't fire: all that is left is the prices. */
  realNextCloseNoCollarNoVolume: RunFigures;
  /** Synthetic funds from 2016-01-04 (the same history as the real bars), next close, no collar. */
  synthetic: RunFigures;
}

/** Step 2: both machines on slice 0's windows: real bars, then what each limit changes. */
export function checkMachines(d: StudyData, spreads: Record<FundName, number>): MachineCheck[] {
  const syn = syntheticBars(d, spreads, DEFINITIONS.check.from);
  const real = realBars(d);
  const nextClose = realBars(d, fillAtNextClose);
  const flat = realBars(d, (b) =>
    fillAtNextClose(b).map((x) => ({ ...x, volume: new Decimal(DEFINITIONS.syntheticVolume) })),
  );
  const out: MachineCheck[] = [];
  for (const machine of MACHINE_NAMES) {
    const def = machineOf(machine);
    for (const window of ['A', 'B'] as const) {
      const { from, to } = DEFINITIONS.windows[window];
      const app = DEFINITIONS.appRuns[machine][window];
      const r = run(def, real, from, to);
      const m = DEFINITIONS.appMatchPts;
      out.push({
        machine,
        window,
        app: { returnPct: app.returnPct, maxDrawdownPct: app.maxDrawdownPct },
        real: r,
        matchesApp:
          Math.abs(r.returnPct - app.returnPct) <= m.returnPct &&
          Math.abs(r.maxDrawdownPct - app.maxDrawdownPct) <= m.maxDrawdownPct,
        realNextClose: run(def, nextClose, from, to),
        realNextCloseNoCollar: run(withoutCollar(def), nextClose, from, to),
        realNextCloseNoCollarNoVolume: run(withoutCollar(def), flat, from, to),
        synthetic: run(withoutCollar(def), syn, from, to),
      });
    }
  }
  return out;
}

export interface HistoryRun {
  machine: MachineName;
  delay: number;
  collar: boolean;
  whole: RunFigures;
  years: { year: string; figures: Figures }[];
  sessions: Record<string, number>;
}

export interface Holding {
  name: 'TQQQ' | 'QQQ' | 'cash';
  whole: Figures;
  years: { year: string; figures: Figures }[];
}

/**
 * Step 3: S00123 and S00127 as they are on the synthetic funds over 2000-2015, filled at the
 * next close, by year, with each delay; and holding synthetic TQQQ, QQQ and cash.
 */
export function history(d: StudyData, spreads: Record<FundName, number>) {
  const { from, to } = DEFINITIONS.history;
  const before = prevDay(indexAndRates(d).index.days, from);
  const bars = syntheticBars(d, spreads, DEFINITIONS.syntheticFrom, before);
  const runs: HistoryRun[] = [];
  for (const machine of MACHINE_NAMES) {
    const base = machineOf(machine);
    for (const collar of [false, true]) {
      for (const delay of collar ? [0] : DEFINITIONS.delays) {
        const def = delayed(collar ? base : withoutCollar(base), delay);
        const r = runMachine(def, bars, inputsFor(from, to));
        const eq = equityOf(r, from, to);
        const start = Number(DEFINITIONS.backtest.initialCapital);
        const counts = stateCounts(r, from, to);
        runs.push({
          machine,
          delay,
          collar,
          whole: { ...figuresOf(eq.values, start), switches: counts.switches, byRow: counts.byRow },
          years: yearly({
            days: [DEFINITIONS.history.from, ...eq.days],
            values: [start, ...eq.values],
          }).filter((y) => y.year >= from.slice(0, 4)),
          sessions: counts.sessions,
        });
      }
    }
  }
  const { index, rates } = indexAndRates(d, before);
  const hold = (name: Holding['name'], s: Series): Holding => {
    const part = slice(s, before, to);
    return {
      name,
      whole: figuresOf(part.values),
      years: yearly(part).filter((y) => y.year >= from.slice(0, 4)),
    };
  };
  const holdings: Holding[] = [
    hold('TQQQ', synthetic(index, rates, termsOf('TQQQ', spreads.TQQQ))),
    hold('QQQ', synthetic(index, rates, termsOf('QQQ', 0))),
    hold('cash', cashSeries(index.days, rates)),
  ];
  return { runs, holdings };
}

/** The last day before `from` (the value a run's first day is measured from), else `from`. */
const prevDay = (days: readonly string[], from: string) =>
  [...days].reverse().find((d) => d < from) ?? from;

export interface BeforeCloseRun {
  machine: MachineName;
  window: WindowName;
  nextOpen: RunFigures;
  decidingClose: RunFigures;
}

/**
 * Step 4, ONE of the eight declared tries: decide on the real close and fill at that close.
 * The traded bars' opens become the close before them; every condition reads read copies of
 * the real bars, so S00123's row 7 still sees the real open.
 */
export function beforeClose(d: StudyData): BeforeCloseRun[] {
  const real = realBars(d);
  const filled = realBars(d, fillAtDecidingClose);
  const traded = [ID.QQQ, ID.TQQQ, ID.SQQQ];
  const bars = new Map(filled);
  const instruments = new Map(INSTRUMENTS);
  for (const id of traded) {
    bars.set(readCopyId(id), real.get(id) as Bar[]);
    const ref = INSTRUMENTS.get(id);
    if (ref) instruments.set(readCopyId(id), ref);
  }
  const out: BeforeCloseRun[] = [];
  for (const machine of MACHINE_NAMES) {
    const def = machineOf(machine);
    const moved = readsFrom(def, traded, readCopyId);
    for (const window of ['A', 'B'] as const) {
      const { from, to } = DEFINITIONS.windows[window];
      const r = runMachine(moved, bars, inputsFor(from, to), instruments);
      const eq = equityOf(r, from, to);
      out.push({
        machine,
        window,
        nextOpen: run(def, real, from, to),
        decidingClose: {
          ...figuresOf(eq.values, Number(DEFINITIONS.backtest.initialCapital)),
          ...(({ switches, byRow }) => ({ switches, byRow }))(stateCounts(r, from, to)),
        },
      });
    }
  }
  return out;
}

export type Period = 'history' | WindowName;
export interface CompareRun {
  strategy: 'vol-target' | MachineName;
  period: Period;
  delay: number;
  figures: RunFigures;
  /** The same run with its cash earning the T-bill (the engine's cash earns nothing). */
  withCashInterest: Figures;
  years?: { year: string; figures: Figures }[];
}

/** Equity with the cash of each session earning the T-bill until the next one. */
export function cashInterestEquity(
  r: BacktestResult,
  from: string,
  to: string,
  rateOn: (day: string) => number,
): { days: string[]; values: number[] } {
  const points = r.equity
    .map((p) => ({ day: nyDate(p.time), equity: Number(p.equity), cash: Number(p.cash) }))
    .filter((p) => p.day >= from && p.day <= to);
  let interest = 0;
  const values: number[] = [];
  points.forEach((p, i) => {
    const prev = points[i - 1];
    if (prev) {
      const days = Math.round((Date.parse(p.day) - Date.parse(prev.day)) / 86_400_000);
      const rate = (rateOn(prev.day) * days) / 360;
      interest = interest * (1 + rate) + Math.max(prev.cash, 0) * rate;
    }
    values.push(p.equity + interest);
  });
  return { days: points.map((p) => p.day), values };
}

interface StudyPeriod {
  period: Period;
  from: string;
  to: string;
  bars: Map<string, Bar[]>;
  synthetic: boolean;
}

/** 2000-2015 on the synthetic funds (next-close fills), then the two real windows. */
function periodsOf(
  d: StudyData,
  spreads: Record<FundName, number>,
  indexDays: readonly string[],
): StudyPeriod[] {
  const before = prevDay(indexDays, DEFINITIONS.history.from);
  return [
    {
      period: 'history',
      ...DEFINITIONS.history,
      bars: syntheticBars(d, spreads, DEFINITIONS.syntheticFrom, before),
      synthetic: true,
    },
    { period: 'A', ...DEFINITIONS.windows.A, bars: realBars(d), synthetic: false },
    { period: 'B', ...DEFINITIONS.windows.B, bars: realBars(d), synthetic: false },
  ];
}

/**
 * Item 2 (Jan 1 2027): the vol-target allocation beside S00123 and S00127, each with delays
 * 0-3, on 2000-2015 (synthetic funds, next-close fills, machines without the collar) and on
 * the two later windows (real bars, next-open fills, the machines as saved).
 */
export function compareAll(d: StudyData, spreads: Record<FundName, number>) {
  const start = Number(DEFINITIONS.backtest.initialCapital);
  const { index, rates } = indexAndRates(d, '1989-01-01');
  const rateAt = new Map(index.days.map((day, i) => [day, rates[i] as number]));
  const rateOn = (day: string) => rateAt.get(day) ?? ratesOn([day], d.dtb3)[0] ?? 0;
  const periods = periodsOf(d, spreads, index.days);
  const vt = volTargetDefinition();
  const runs: CompareRun[] = [];
  for (const p of periods) {
    const inputs = inputsFor(p.from, p.to);
    for (const delay of DEFINITIONS.delays) {
      const results: [CompareRun['strategy'], BacktestResult][] = [
        ['vol-target', runVolTarget(vt, p.bars, p.bars.get(ID.QQQ) as Bar[], inputs, delay)],
        ...MACHINE_NAMES.map((m): [MachineName, BacktestResult] => {
          const base = machineOf(m);
          const def = delayed(p.synthetic ? withoutCollar(base) : base, delay);
          return [m, runMachine(def, p.bars, inputs)];
        }),
      ];
      for (const [strategy, r] of results) {
        const eq = equityOf(r, p.from, p.to);
        const c = stateCounts(r, p.from, p.to);
        const interest = cashInterestEquity(r, p.from, p.to, rateOn);
        runs.push({
          strategy,
          period: p.period,
          delay,
          figures: { ...figuresOf(eq.values, start), switches: c.switches, byRow: c.byRow },
          withCashInterest: figuresOf(interest.values, start),
          ...(p.synthetic
            ? {
                years: yearly({ days: [p.from, ...eq.days], values: [start, ...eq.values] }).filter(
                  (y) => y.year >= p.from.slice(0, 4),
                ),
              }
            : {}),
        });
      }
    }
  }
  // Holding each fund, and cash, over each later window (2000-2015 is in `history`).
  const holdings = (['A', 'B'] as const).map((w) => {
    const { from, to } = DEFINITIONS.windows[w];
    const hold = (bars: readonly Bar[]) => {
      const s = closesOf(bars);
      return figuresOf(slice(s, prevDay(s.days, from), to).values);
    };
    const cash = cashSeries(index.days, rates);
    return {
      window: w,
      QQQ: hold(d.bars.QQQ),
      TQQQ: hold(d.bars.TQQQ),
      cash: figuresOf(slice(cash, prevDay(cash.days, from), to).values),
    };
  });
  return { runs, holdings };
}

export interface Try2Period {
  period: Period;
  /** R/DD figures at delays 0-3, S00123 as saved and banded. */
  base: RunFigures[];
  banded: RunFigures[];
  better: boolean;
  steadier: boolean;
  /** Sessions the banded run ended in each band (B1-B3) and in no TQQQ state. */
  bandSessions: Record<string, number>;
}

/**
 * Try 2 of 8: S00123 with banded TQQQ weights (try2.ts), 2000-2015 first, then A, then B,
 * each at delays 0-3 beside S00123 as saved. A period that fails the keep rule stops it.
 */
export function try2(d: StudyData, spreads: Record<FundName, number>) {
  const start = Number(DEFINITIONS.backtest.initialCapital);
  const { index } = indexAndRates(d, '1989-01-01');
  const periods = periodsOf(d, spreads, index.days);
  const baseDef = machineOf('S00123');
  const bandedDef = volBanded(baseDef);
  const out: Try2Period[] = [];
  for (const name of TRY2_ORDER) {
    const p = periods.find((x) => x.period === name) as StudyPeriod;
    const inputs = inputsFor(p.from, p.to);
    const figs = (def: MachineDefinition) =>
      DEFINITIONS.delays.map((k) => {
        const r = runMachine(delayed(p.synthetic ? withoutCollar(def) : def, k), p.bars, inputs);
        const c = stateCounts(r, p.from, p.to);
        return {
          result: r,
          figures: {
            ...figuresOf(equityOf(r, p.from, p.to).values, start),
            switches: c.switches,
            byRow: c.byRow,
          } as RunFigures,
        };
      });
    const base = figs(baseDef);
    const banded = figs(bandedDef);
    const pick = (xs: { figures: RunFigures }[]) => ({
      k0: (xs[0] as { figures: RunFigures }).figures.returnPerDrawdown,
      k1: (xs[1] as { figures: RunFigures }).figures.returnPerDrawdown,
    });
    const verdict = try2Passes(pick(banded), pick(base));
    const bandSessions: Record<string, number> = { B1: 0, B2: 0, B3: 0, none: 0 };
    const r0 = (banded[0] as { result: BacktestResult }).result;
    for (const s of r0.machine?.stays ?? []) {
      if (s.to < p.from || s.from > p.to) continue;
      const band = /_(B[123])$/.exec(s.stateId)?.[1] ?? 'none';
      bandSessions[band] = (bandSessions[band] ?? 0) + s.sessions;
    }
    out.push({
      period: p.period,
      base: base.map((x) => x.figures),
      banded: banded.map((x) => x.figures),
      ...verdict,
      bandSessions,
    });
    if (!verdict.better || !verdict.steadier) break;
  }
  return {
    bands: VOL_BANDS,
    periods: out,
    kept: out.length === 3 && out.every((x) => x.better && x.steadier),
  };
}

/** Item 3 (no try): S00123 and the vol-target allocation half and half, yearly rebalance. */
export function mix(d: StudyData, spreads: Record<FundName, number>) {
  const start = Number(DEFINITIONS.backtest.initialCapital);
  const { index } = indexAndRates(d, '1989-01-01');
  const vt = volTargetDefinition();
  const rows: {
    period: Period;
    delay: number;
    S00123: Figures;
    volTarget: Figures;
    half: Figures;
    rebalances: number;
  }[] = [];
  for (const p of periodsOf(d, spreads, index.days)) {
    const inputs = inputsFor(p.from, p.to);
    for (const k of DEFINITIONS.delays) {
      const base = machineOf('S00123');
      const m = equityOf(
        runMachine(delayed(p.synthetic ? withoutCollar(base) : base, k), p.bars, inputs),
        p.from,
        p.to,
      );
      const v = equityOf(
        runVolTarget(vt, p.bars, p.bars.get(ID.QQQ) as Bar[], inputs, k),
        p.from,
        p.to,
      );
      const h = halfAndHalf(m, v, start);
      rows.push({
        period: p.period,
        delay: k,
        S00123: figuresOf(m.values, start),
        volTarget: figuresOf(v.values, start),
        half: figuresOf(h.values, start),
        rebalances: h.rebalances,
      });
    }
  }
  return { rows };
}
