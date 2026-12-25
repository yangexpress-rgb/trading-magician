import { DEFINITIONS } from './definitions';
import { filteredProbabilities, fitHmm, type HmmFit } from './hmm';
import { drawDistinct, mulberry32 } from './random';

/** Daily index closes, oldest first. */
export type IndexCloses = readonly (readonly [day: string, close: number])[];

export interface IndexInputs {
  spx: IndexCloses;
  vix: IndexCloses;
}

/** One session of the model's data: a day with an SPX return and a VIX close. */
export interface ModelRows {
  days: string[];
  /** Rows × 2: SPX log return, log VIX. */
  values: Float64Array;
}

/** The SPX sessions from `trainFrom` that have a VIX close, with both inputs. */
export function modelRows(inputs: IndexInputs, trainFrom: string): ModelRows {
  const vix = new Map(inputs.vix.map(([d, c]) => [d, c]));
  const days: string[] = [];
  const values: number[] = [];
  let before: number | undefined;
  for (const [day, close] of inputs.spx) {
    const v = vix.get(day);
    if (before !== undefined && day >= trainFrom && v !== undefined) {
      days.push(day);
      values.push(Math.log(close / before), Math.log(v));
    }
    before = close;
  }
  return { days, values: Float64Array.from(values) };
}

export interface YearFit {
  year: number;
  /** The last session the fit read. */
  trainedThrough: string;
  rows: number;
  mean: number[];
  sd: number[];
  fit: HmmFit;
  /** The state called stress: the largest SPX return variance. */
  stress: number;
}

export interface RegimeSeries {
  /** Every SPX session from the first fitted year on. */
  days: string[];
  /** Filtered P(stress) after that session's close; null on a session with no VIX close. */
  probability: (number | null)[];
  /** The switch after that session's close. */
  stress: boolean[];
  fits: YearFit[];
}

const DIMS = 2;

function moments(values: Float64Array, rows: number): { mean: number[]; sd: number[] } {
  const mean = [0, 0];
  const sd = [0, 0];
  for (let d = 0; d < DIMS; d++) {
    let sum = 0;
    for (let t = 0; t < rows; t++) sum += values[t * DIMS + d] as number;
    const m = sum / rows;
    let squares = 0;
    for (let t = 0; t < rows; t++) squares += ((values[t * DIMS + d] as number) - m) ** 2;
    mean[d] = m;
    sd[d] = Math.sqrt(squares / (rows - 1));
  }
  return { mean, sd };
}

const standardised = (values: Float64Array, mean: number[], sd: number[]) =>
  values.map((v, i) => (v - (mean[i % DIMS] as number)) / (sd[i % DIMS] as number));

/** The fit in force through `year`: rows before the year's first session, nothing later. */
export function fitYear(rows: ModelRows, year: number, states: number): YearFit {
  const m = DEFINITIONS.model;
  const n = rows.days.findIndex((d) => d >= `${year}-01-01`);
  const count = n < 0 ? rows.days.length : n;
  const training = rows.values.subarray(0, count * DIMS);
  const { mean, sd } = moments(training, count);
  const fit = fitHmm(standardised(training, mean, sd), DIMS, {
    states,
    seeds: Array.from({ length: m.starts }, (_, i) => i + 1),
    varianceFloor: m.varianceFloor,
    stay: m.start.stay,
    maxIterations: m.stop.maxIterations,
    gain: m.stop.gain,
  });
  const variances = fit.params.covariances.map((c) => (c[0] as number[])[0] as number);
  return {
    year,
    trainedThrough: rows.days[count - 1] as string,
    rows: count,
    mean,
    sd,
    fit,
    stress: variances.indexOf(Math.max(...variances)),
  };
}

export function nextSwitch(before: boolean, probability: number | null): boolean {
  if (probability === null) return before;
  if (probability >= DEFINITIONS.switch.on) return true;
  if (probability <= DEFINITIONS.switch.off) return false;
  return before;
}

/**
 * The regime series over the inputs given, recomputed from nothing but them: each year's fit on
 * the rows before it, then the forward pass from the first row through each session of the year.
 */
export function regimeSeries(
  inputs: IndexInputs,
  states: number = DEFINITIONS.model.states,
): RegimeSeries {
  const rows = modelRows(inputs, DEFINITIONS.model.trainFrom);
  const first = `${DEFINITIONS.model.firstFitYear}-01-01`;
  const sessions = inputs.spx.map(([d]) => d).filter((d) => d >= first);
  const rowOf = new Map(rows.days.map((d, i) => [d, i]));
  const out: RegimeSeries = { days: [], probability: [], stress: [], fits: [] };
  let on = false;
  let filtered: Float64Array = new Float64Array(0);
  let current: YearFit | undefined;
  for (const day of sessions) {
    const year = Number(day.slice(0, 4));
    if (!current || current.year !== year) {
      current = fitYear(rows, year, states);
      out.fits.push(current);
      // The forward pass reads each row once, in order, so row t never sees a later one; it stops
      // at the year's last row, after which the next year's fit takes over.
      const end = rows.days.findIndex((d) => d >= `${year + 1}-01-01`);
      const through = rows.values.subarray(0, (end < 0 ? rows.days.length : end) * DIMS);
      filtered = filteredProbabilities(
        standardised(through, current.mean, current.sd),
        current.fit.params,
      );
    }
    const i = rowOf.get(day);
    const p = i === undefined ? null : (filtered[i * states + current.stress] as number);
    on = nextSwitch(on, p);
    out.days.push(day);
    out.probability.push(p);
    out.stress.push(on);
  }
  return out;
}

export const cutAt = (inputs: IndexInputs, day: string): IndexInputs => ({
  spx: inputs.spx.filter(([d]) => d <= day),
  vix: inputs.vix.filter(([d]) => d <= day),
});

export interface LookaheadResult {
  passed: boolean;
  cuts: {
    day: string;
    full: { probability: number | null; stress: boolean };
    cut: { probability: number | null; stress: boolean };
    /** Sessions up to the cut whose probability or switch differs from the full run. */
    sessionsThatDiffer: number;
  }[];
}

/** The random dates the look-ahead test cuts at. */
export function lookaheadDates(days: readonly string[]): string[] {
  const l = DEFINITIONS.lookahead;
  const pool = days.filter((d) => d >= l.from);
  return drawDistinct(mulberry32(l.seed), 0, pool.length - 1, l.dates)
    .map((i) => pool[i] as string)
    .sort();
}

/**
 * Cuts the data at each date, recomputes everything from the cut data (the fits too), and asks for
 * the same probability and switch as the full run, on the cut date and on every session before it.
 */
export function lookaheadTest(
  inputs: IndexInputs,
  full: RegimeSeries,
  dates: readonly string[],
  series: (inputs: IndexInputs) => RegimeSeries = regimeSeries,
): LookaheadResult {
  const cuts = dates.map((day) => {
    const cut = series(cutAt(inputs, day));
    const last = cut.days.length - 1;
    const j = full.days.indexOf(day);
    if (cut.days[last] !== day || j !== last) throw new Error(`${day} is no session of both runs`);
    let sessionsThatDiffer = 0;
    for (let i = 0; i <= last; i++)
      if (cut.probability[i] !== full.probability[i] || cut.stress[i] !== full.stress[i])
        sessionsThatDiffer++;
    const read = (s: RegimeSeries, i: number) => ({
      probability: s.probability[i] as number | null,
      stress: s.stress[i] as boolean,
    });
    return { day, full: read(full, j), cut: read(cut, last), sessionsThatDiffer };
  });
  return { passed: cuts.every((c) => c.sessionsThatDiffer === 0), cuts };
}

export interface Spell {
  from: string;
  to: string;
  sessions: number;
}

/** Runs of consecutive sessions in stress. */
export function spells(days: readonly string[], stress: readonly boolean[]): Spell[] {
  const out: Spell[] = [];
  days.forEach((day, i) => {
    if (!stress[i]) return;
    const open = i > 0 && stress[i - 1] ? out.at(-1) : undefined;
    if (open) {
      open.to = day;
      open.sessions++;
    } else out.push({ from: day, to: day, sessions: 1 });
  });
  return out;
}
