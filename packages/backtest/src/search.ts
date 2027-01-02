/**
 * Strategy Tune slice 2b, the search's selection arithmetic (N1008, ADR 0269; design v3 §1,
 * review round 2 §4, build plan v0.1). The owner declares up to four dials and their values
 * before the run. Each version runs once, as a whole run, and the Studio keeps one table:
 * for each version and month, the trades entered and the sum of their returns less SPY.
 * Everything here is arithmetic on that table, with no more runs:
 *
 * - walk-forward: each scored year takes the version best over all earlier years, and those
 *   picks' months are stitched together and scored against the current version, paired by month;
 * - the plateau rule: one step on any dial keeps at least half the improvement;
 * - the probability of overfitting, by combinatorially symmetric cross-validation (CSCV);
 * - the deflated score: the pick's monthly Sharpe corrected for the number of tries;
 * - the table control (Yong, Jan 2 2027: on the table, on every search): 19 copies with months
 *   moved in blocks and signs flipped, the same for every version, must all fall short of the
 *   real walk-forward improvement; and a planted answer the pipeline must find.
 *
 * Percentages and counts only (N964). Differences are % a trade against SPY.
 */

export const SEARCH_MAX_DIALS = 4;
export const SEARCH_MAX_VERSIONS = 300;
export const SEARCH_SCORED_FROM = 2019;
export const SEARCH_CLEAR_T = 2;
export const SEARCH_POWER_FACTOR = 2.8;
/** A version needs this many months with trades in both to be picked or scored. */
export const SEARCH_MIN_MONTHS = 6;
export const SEARCH_PBO_BLOCKS = 8;
export const SEARCH_PBO_LIMIT = 0.2;
export const SEARCH_DEFLATED_LIMIT = 0.95;
export const SEARCH_PLATEAU_SHARE = 0.5;
export const SEARCH_CONTROL_COPIES = 19;
export const SEARCH_CONTROL_BLOCK_MONTHS = 3;
/** The planted lift, as a multiple of the real walk-forward floor. */
export const SEARCH_PLANT_FACTOR = 1.5;

export interface SearchDial {
  /** The owner's name for it, e.g. "RSI(2) below". */
  name: string;
  /** Values in order; an on/off dial is [0, 1]. */
  values: readonly number[];
}

export interface SearchCell {
  /** Trades entered in the month. */
  n: number;
  /** Sum over them of (return % − SPY % over the same days). */
  sum: number;
}

export interface SearchVersion {
  id: string;
  /** One value per dial, by dial name. */
  dials: Readonly<Record<string, number>>;
  /** Aligned with the table's months; null where no trade was entered. */
  cells: readonly (SearchCell | null)[];
  netReturnPct: number;
  maxDrawdownPct: number;
}

export interface SearchTable {
  /** YYYY-MM, ascending, every month of the window. */
  months: readonly string[];
  dials: readonly SearchDial[];
  versions: readonly SearchVersion[];
  /** The current version (it is in versions too). */
  baseId: string;
}

export interface SearchStats {
  months: number;
  differencePct: number | null;
  t: number | null;
  /** The smallest improvement this comparison can show, % a trade. */
  detectablePct: number | null;
}

export interface WalkForwardPick {
  year: number;
  versionId: string;
}

export interface WalkForward {
  picks: WalkForwardPick[];
  scored: SearchStats;
  without2020: SearchStats;
}

export interface PlateauNeighbour {
  versionId: string;
  dial: string;
  improvementPct: number | null;
  holds: boolean;
}

export interface Plateau {
  ok: boolean;
  improvementPct: number | null;
  neighbours: PlateauNeighbour[];
  /** Neighbour steps that were not in the grid (cut to 300). */
  missing: number;
}

export interface Overfitting {
  probability: number | null;
  splits: number;
}

export interface Deflated {
  sharpe: number | null;
  expectedMaxSharpe: number | null;
  probability: number | null;
  trials: number;
}

export interface TableControl {
  seed: number;
  copies: number;
  real: number | null;
  /** The best walk-forward improvement of each shuffled copy. */
  shuffled: (number | null)[];
  passed: boolean;
}

export interface PlantedAnswer {
  versionId: string;
  liftPct: number;
  pickedEveryYear: boolean;
  t: number | null;
  probability: number | null;
  passed: boolean;
}

export interface Gate {
  /** The current version's own edge over the scored years, % a trade against SPY. */
  edgePct: number | null;
  /** Before the run: from the current version's own month-by-month spread. */
  estimatedFloorPct: number | null;
  /** After the run: the median floor over the versions' real differences. */
  floorPct: number | null;
  ok: boolean;
}

export type SearchVerdict = 'keep' | 'none_found' | 'gate_refused' | 'too_few';

export interface SearchScore {
  version: 1;
  versions: number;
  picked: string;
  walkForward: WalkForward;
  plateau: Plateau;
  overfitting: Overfitting;
  deflated: Deflated;
  control: TableControl;
  planted: PlantedAnswer | null;
  gate: Gate;
  verdict: SearchVerdict;
  reasons: string[];
}

type Matrix = (number | null)[][];

const round = (x: number, places = 2) => {
  const r = Number(x.toFixed(places));
  return r === 0 ? 0 : r;
};
const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;
const yearOfMonth = (m: string) => Number(m.slice(0, 4));

/** A small seeded generator, so a declared seed gives the same copies every time. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every combination of the dials' values; past 300, a seeded draw of 300 (kept in grid order). */
export function searchGrid(
  dials: readonly SearchDial[],
  seed: number,
  max = SEARCH_MAX_VERSIONS,
): Record<string, number>[] {
  if (dials.length === 0 || dials.length > SEARCH_MAX_DIALS)
    throw new Error(`a search declares 1 to ${SEARCH_MAX_DIALS} dials`);
  for (const d of dials)
    if (d.values.length < 2 || new Set(d.values).size !== d.values.length)
      throw new Error(`dial "${d.name}" needs two or more different values`);
  let all: Record<string, number>[] = [{}];
  for (const d of dials) all = all.flatMap((c) => d.values.map((v) => ({ ...c, [d.name]: v })));
  if (all.length <= max) return all;
  const rand = seeded(seed);
  const order = all.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  return order
    .slice(0, max)
    .sort((a, b) => a - b)
    .map((i) => all[i] as Record<string, number>);
}

const perTrade = (c: SearchCell | null) => (c && c.n > 0 ? c.sum / c.n : null);

/** Each version less the current one, month by month where both entered a trade. */
export function differenceMatrix(table: SearchTable): Matrix {
  const base = table.versions.find((v) => v.id === table.baseId);
  if (!base) throw new Error('the current version is not in the table');
  const b = base.cells.map(perTrade);
  return table.versions.map((v) =>
    v.cells.map((c, m) => {
      const x = perTrade(c);
      const y = b[m];
      return x === null || y === null || y === undefined ? null : x - y;
    }),
  );
}

export function stats(series: readonly number[]): SearchStats {
  const months = series.length;
  if (months < 2) return { months, differencePct: null, t: null, detectablePct: null };
  const m = mean(series);
  const sd = Math.sqrt(series.reduce((a, x) => a + (x - m) ** 2, 0) / (months - 1));
  const se = sd / Math.sqrt(months);
  return {
    months,
    differencePct: round(m, 4),
    t: months >= SEARCH_MIN_MONTHS && se > 1e-12 ? round(m / se) : null,
    detectablePct: round(SEARCH_POWER_FACTOR * se, 4),
  };
}

function rowMean(row: readonly (number | null)[], cols: readonly number[]) {
  const v = cols.flatMap((c) => (row[c] === null || row[c] === undefined ? [] : [row[c]]));
  return v.length >= Math.min(SEARCH_MIN_MONTHS, Math.max(1, cols.length)) ? mean(v) : null;
}

/** The version best on these months; ties go to the current version, then the first. */
function best(D: Matrix, cols: readonly number[], baseIndex: number): number {
  let pick = baseIndex;
  let top = rowMean(D[baseIndex] as (number | null)[], cols) ?? 0;
  D.forEach((row, i) => {
    const m = rowMean(row, cols);
    if (m !== null && m > top + 1e-12) {
      top = m;
      pick = i;
    }
  });
  return pick;
}

function walkForwardOn(
  D: Matrix,
  months: readonly string[],
  baseIndex: number,
  ids: readonly string[],
): WalkForward & { pickIndex: number[] } {
  const years = [...new Set(months.map(yearOfMonth))].filter((y) => y >= SEARCH_SCORED_FROM);
  const picks: WalkForwardPick[] = [];
  const pickIndex: number[] = [];
  const stitched: { year: number; d: number }[] = [];
  for (const y of years) {
    const before = months.flatMap((m, i) => (yearOfMonth(m) < y ? [i] : []));
    const p = best(D, before, baseIndex);
    picks.push({ year: y, versionId: ids[p] as string });
    pickIndex.push(p);
    months.forEach((m, i) => {
      const d = (D[p] as (number | null)[])[i];
      if (yearOfMonth(m) === y && d !== null && d !== undefined) stitched.push({ year: y, d });
    });
  }
  return {
    picks,
    pickIndex,
    scored: stats(stitched.map((s) => s.d)),
    without2020: stats(stitched.filter((s) => s.year !== 2020).map((s) => s.d)),
  };
}

export function walkForward(table: SearchTable): WalkForward {
  const D = differenceMatrix(table);
  const ids = table.versions.map((v) => v.id);
  const { picks, scored, without2020 } = walkForwardOn(
    D,
    table.months,
    ids.indexOf(table.baseId),
    ids,
  );
  return { picks, scored, without2020 };
}

function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const go = (start: number, acc: number[]) => {
    if (acc.length === k) return void out.push([...acc]);
    for (let i = start; i < n; i++) go(i + 1, [...acc, i]);
  };
  go(0, []);
  return out;
}

/** CSCV: share of half-and-half splits where the best on one half is below the median on the other. */
export function overfitting(D: Matrix, blocks = SEARCH_PBO_BLOCKS): Overfitting {
  const width = D[0]?.length ?? 0;
  if (D.length < 2 || width < blocks * 2) return { probability: null, splits: 0 };
  const edges = Array.from({ length: blocks + 1 }, (_, b) => Math.round((b * width) / blocks));
  const block = (b: number) =>
    Array.from(
      { length: (edges[b + 1] as number) - (edges[b] as number) },
      (_, i) => (edges[b] as number) + i,
    );
  let below = 0;
  let splits = 0;
  for (const half of combinations(blocks, blocks / 2)) {
    const inside = half.flatMap(block);
    const outside = Array.from({ length: blocks }, (_, b) => b)
      .filter((b) => !half.includes(b))
      .flatMap(block);
    const is = D.map((row) => rowMean(row, inside));
    const os = D.map((row) => rowMean(row, outside));
    let p = -1;
    is.forEach((m, i) => {
      if (m !== null && os[i] !== null && (p < 0 || m > (is[p] as number) + 1e-12)) p = i;
    });
    if (p < 0) continue;
    const valid = os.filter((x): x is number => x !== null);
    const mine = os[p] as number;
    const rank =
      valid.filter((x) => x < mine - 1e-12).length +
      (valid.filter((x) => Math.abs(x - mine) <= 1e-12).length + 1) / 2;
    const omega = rank / (valid.length + 1);
    splits++;
    if (Math.log(omega / (1 - omega)) <= 0) below++;
  }
  return { probability: splits ? round(below / splits, 4) : null, splits };
}

/** Acklam's inverse normal. */
export function normalQuantile(p: number): number {
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  const poly = (k: number[], x: number) => k.reduce((acc, v) => acc * x + v, 0);
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return poly(c, q) / (poly(d, q) * q + 1);
  }
  if (p > 1 - lo) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -poly(c, q) / (poly(d, q) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (poly(a, r) * q) / (poly(b, r) * r + 1);
}

export function normalCdf(x: number): number {
  // Abramowitz and Stegun 7.1.26 on erf, error below 1.5e-7.
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

const EULER = 0.5772156649015329;

/** Bailey and López de Prado's deflated Sharpe ratio on monthly differences. */
export function deflated(
  series: readonly number[],
  sharpes: readonly number[],
  trials: number,
): Deflated {
  const T = series.length;
  const n = Math.max(2, Math.round(trials));
  if (T < SEARCH_MIN_MONTHS)
    return { sharpe: null, expectedMaxSharpe: null, probability: null, trials: n };
  const m = mean(series);
  const sd = Math.sqrt(series.reduce((a, x) => a + (x - m) ** 2, 0) / (T - 1));
  if (sd <= 1e-12) return { sharpe: null, expectedMaxSharpe: null, probability: null, trials: n };
  const sr = m / sd;
  const skew = series.reduce((a, x) => a + ((x - m) / sd) ** 3, 0) / T;
  const kurt = series.reduce((a, x) => a + ((x - m) / sd) ** 4, 0) / T;
  const s = sharpes.filter((x) => Number.isFinite(x));
  const sm = s.length ? mean(s) : 0;
  const v = s.length > 1 ? s.reduce((a, x) => a + (x - sm) ** 2, 0) / (s.length - 1) : 0;
  const sr0 =
    Math.sqrt(v) *
    ((1 - EULER) * normalQuantile(1 - 1 / n) + EULER * normalQuantile(1 - 1 / (n * Math.E)));
  const denom = 1 - skew * sr + ((kurt - 1) / 4) * sr * sr;
  const z = denom > 1e-12 ? ((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(denom) : 0;
  return {
    sharpe: round(sr, 4),
    expectedMaxSharpe: round(sr0, 4),
    probability: round(normalCdf(z), 4),
    trials: n,
  };
}

function rowSeries(row: readonly (number | null)[], cols: readonly number[]): number[] {
  return cols.flatMap((c) => (row[c] === null || row[c] === undefined ? [] : [row[c]]));
}

function sharpeOf(v: readonly number[]): number {
  if (v.length < 2) return Number.NaN;
  const m = mean(v);
  const sd = Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (v.length - 1));
  return sd > 1e-12 ? m / sd : Number.NaN;
}

export function plateau(table: SearchTable, D: Matrix, pick: number): Plateau {
  const all = table.months.map((_, i) => i);
  const imp = (i: number) => rowMean(D[i] as (number | null)[], all);
  const mine = imp(pick);
  const v = table.versions[pick] as SearchVersion;
  const neighbours: PlateauNeighbour[] = [];
  let missing = 0;
  for (const dial of table.dials) {
    const at = dial.values.indexOf(v.dials[dial.name] as number);
    for (const step of [at - 1, at + 1]) {
      if (step < 0 || step >= dial.values.length) continue;
      const want = { ...v.dials, [dial.name]: dial.values[step] as number };
      const j = table.versions.findIndex((w) =>
        table.dials.every((d) => w.dials[d.name] === want[d.name]),
      );
      if (j < 0) {
        missing++;
        continue;
      }
      const x = imp(j);
      neighbours.push({
        versionId: table.versions[j]?.id as string,
        dial: dial.name,
        improvementPct: x === null ? null : round(x, 4),
        holds: mine !== null && x !== null && x >= SEARCH_PLATEAU_SHARE * mine,
      });
    }
  }
  return {
    ok: mine !== null && mine > 0 && neighbours.length > 0 && neighbours.every((n) => n.holds),
    improvementPct: mine === null ? null : round(mine, 4),
    neighbours,
    missing,
  };
}

/** Months moved in blocks and signs flipped, the same for every version, so no steady gain is left. */
function shuffledCopy(D: Matrix, rand: () => number, blockMonths: number): Matrix {
  const width = D[0]?.length ?? 0;
  const blocks: number[][] = [];
  for (let s = 0; s < width; s += blockMonths)
    blocks.push(Array.from({ length: Math.min(blockMonths, width - s) }, (_, i) => s + i));
  const order = blocks.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  const signs = blocks.map(() => (rand() < 0.5 ? -1 : 1));
  const source = order.flatMap((b) =>
    (blocks[b] as number[]).map((c) => ({ c, s: signs[b] as number })),
  );
  return D.map((row) =>
    source.map(({ c, s }) =>
      row[c] === null || row[c] === undefined ? null : (row[c] as number) * s,
    ),
  );
}

export interface SearchOptions {
  /** Declared before the run; seeds the control copies and the planted answer. */
  seed: number;
  /** The strategy's declared tries before this search, from the ledger. */
  priorTries: number;
}

export function scoreSearch(table: SearchTable, options: SearchOptions): SearchScore {
  const D = differenceMatrix(table);
  const ids = table.versions.map((v) => v.id);
  const baseIndex = ids.indexOf(table.baseId);
  const base = table.versions[baseIndex] as SearchVersion;
  const all = table.months.map((_, i) => i);
  const scoredCols = table.months.flatMap((m, i) =>
    yearOfMonth(m) >= SEARCH_SCORED_FROM ? [i] : [],
  );

  const wf = walkForwardOn(D, table.months, baseIndex, ids);
  const pick = best(D, all, baseIndex);
  const pv = table.versions[pick] as SearchVersion;

  // The gate: the smallest improvement the trades can show, against half the current edge.
  const baseScored = scoredCols.flatMap((c) =>
    base.cells[c] ? [base.cells[c] as SearchCell] : [],
  );
  const tradesScored = baseScored.reduce((a, c) => a + c.n, 0);
  const edge = tradesScored ? baseScored.reduce((a, c) => a + c.sum, 0) / tradesScored : null;
  const monthlyBase = baseScored.filter((c) => c.n > 0).map((c) => c.sum / c.n);
  const estimated = stats(monthlyBase.map((x) => x - mean(monthlyBase))).detectablePct;
  const floors = D.flatMap((row, i) =>
    i === baseIndex ? [] : [stats(rowSeries(row, scoredCols)).detectablePct],
  )
    .filter((x): x is number => x !== null)
    .sort((a, b) => a - b);
  const floor = floors.length ? (floors[Math.floor((floors.length - 1) / 2)] as number) : null;
  const gate: Gate = {
    edgePct: edge === null ? null : round(edge, 4),
    estimatedFloorPct: estimated,
    floorPct: floor,
    ok: edge !== null && edge > 0 && floor !== null && floor <= edge / 2,
  };

  const pl = plateau(table, D, pick);
  const of = overfitting(D);
  const sharpes = D.map((row) => sharpeOf(rowSeries(row, scoredCols)));
  const df = deflated(
    rowSeries(D[pick] as (number | null)[], scoredCols),
    sharpes,
    table.versions.length + options.priorTries,
  );

  // The table control and the planted answer.
  const rand = seeded(options.seed);
  const copies: Matrix[] = Array.from({ length: SEARCH_CONTROL_COPIES }, () =>
    shuffledCopy(D, rand, SEARCH_CONTROL_BLOCK_MONTHS),
  );
  const real = wf.scored.differencePct;
  const shuffled = copies.map(
    (c) => walkForwardOn(c, table.months, baseIndex, ids).scored.differencePct,
  );
  const control: TableControl = {
    seed: options.seed,
    copies: SEARCH_CONTROL_COPIES,
    real,
    shuffled,
    passed: real !== null && real > 0 && shuffled.every((s) => s === null || s < real),
  };

  let planted: PlantedAnswer | null = null;
  const others = ids.map((_, i) => i).filter((i) => i !== baseIndex);
  const lift =
    wf.scored.detectablePct === null ? null : SEARCH_PLANT_FACTOR * wf.scored.detectablePct;
  if (others.length && lift !== null && lift > 0 && copies[0]) {
    const target = others[Math.floor(rand() * others.length)] as number;
    const P = copies[0].map((row, i) =>
      i === target ? row.map((x) => (x === null ? null : x + lift)) : row,
    );
    const pw = walkForwardOn(P, table.months, baseIndex, ids);
    const po = overfitting(P);
    const everyYear = pw.pickIndex.every((p) => p === target);
    planted = {
      versionId: ids[target] as string,
      liftPct: round(lift, 4),
      pickedEveryYear: everyYear,
      t: pw.scored.t,
      probability: po.probability,
      passed:
        everyYear &&
        pw.scored.t !== null &&
        pw.scored.t >= SEARCH_CLEAR_T &&
        po.probability !== null &&
        po.probability < SEARCH_PBO_LIMIT,
    };
  }

  const reasons: string[] = [];
  let verdict: SearchVerdict;
  if (wf.scored.months < SEARCH_MIN_MONTHS || wf.scored.differencePct === null) verdict = 'too_few';
  else if (!gate.ok) {
    verdict = 'gate_refused';
    reasons.push(
      `the smallest improvement the trades can show (${floor ?? 'n/a'}% a trade) is more than half the current edge (${gate.edgePct ?? 'n/a'}%)`,
    );
  } else {
    const s = wf.scored;
    if (pick === baseIndex) reasons.push('no version beats the current one over the whole window');
    if (!(s.differencePct !== null && s.differencePct > 0 && s.t !== null && s.t >= SEARCH_CLEAR_T))
      reasons.push('walk-forward not better by a clear margin (t below 2)');
    if (!((wf.without2020.differencePct ?? 0) > 0))
      reasons.push('walk-forward not better without 2020');
    if (!(of.probability !== null && of.probability < SEARCH_PBO_LIMIT))
      reasons.push(
        `probability of overfitting ${of.probability ?? 'n/a'} (needs below ${SEARCH_PBO_LIMIT})`,
      );
    if (!pl.ok) reasons.push('a peak, not a plateau');
    if (!(df.probability !== null && df.probability >= SEARCH_DEFLATED_LIMIT))
      reasons.push(`deflated score ${df.probability ?? 'n/a'} (needs ${SEARCH_DEFLATED_LIMIT})`);
    if (!control.passed) reasons.push('does not beat all 19 shuffled copies');
    if (!planted?.passed) reasons.push('the planted answer was not found');
    if (pv.maxDrawdownPct > base.maxDrawdownPct)
      reasons.push(`worst drawdown deeper (${pv.maxDrawdownPct}% against ${base.maxDrawdownPct}%)`);
    verdict = reasons.length === 0 ? 'keep' : 'none_found';
  }
  return {
    version: 1,
    versions: table.versions.length,
    picked: pv.id,
    walkForward: { picks: wf.picks, scored: wf.scored, without2020: wf.without2020 },
    plateau: pl,
    overfitting: of,
    deflated: df,
    control,
    planted,
    gate,
    verdict,
    reasons,
  };
}
