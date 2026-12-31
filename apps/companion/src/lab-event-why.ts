/**
 * Section E of an "After an event I choose" run (design v3 §5, step 3, N972): what set the good
 * cases apart.
 *
 * Signs ("each stock" and "every stock"): every column of the feature list (the stock's own and
 * its ranks; market-wide columns are left out, since on one bar they are the same for every stock)
 * at the search's six tenths: at or below the 10th, 20th and 30th percentile, at or above the
 * 70th, 80th and 90th, the levels taken on an even sample of all member bars of the training
 * years. The figure of a row is its excess move over the window: its move less the average member's
 * on the same bar. A sign's gap is the events with it less the other bars with it, so a sign that
 * is good on any bar adds nothing: it passes only if it does better on event bars than on other
 * bars (v3 §5).
 *
 * The search's rules (apps/ml-trainer/lab/engine.py), the same numbers: year by year, each test
 * year's signs are chosen on the years before it (purged by the window), the 5 best by gap with at
 * least 200 events on 60 days with the sign, near copies (|correlation| above 0.8) counted once;
 * out of sample a sign needs 200 events on 60 days in 10 separate windows over 3 years, a deflated
 * Sharpe probability of 0.95 over the signs tested, a t above the 95th percentile of 4 shuffled
 * copies' signs (each a whole search with the events moved within stock, year and VIX third), and
 * a better gap in 75% of its years. The events with it must also beat the average stock.
 *
 * Splits (a named instrument watched on itself): the VIX third, SPY above or below its 200-day
 * average, and on intraday bars the part of the session; shown, not tested.
 */
import { normCdf, type LabEventSign, type LabEventSplit, type LabEventWhy } from '@tm/domain';
import { hacT, mean, percentile, rng } from './lab-event-score';

export const LAB_WHY_LOW = [0.1, 0.2, 0.3] as const;
export const LAB_WHY_HIGH = [0.7, 0.8, 0.9] as const;
export const LAB_WHY_FOLD_TOP = 5;
export const LAB_WHY_MIN_TRAIN_EVENTS = 200;
export const LAB_WHY_MIN_TRAIN_DAYS = 60;
export const LAB_WHY_MIN_EVENTS = 200;
export const LAB_WHY_MIN_DAYS = 60;
export const LAB_WHY_MIN_EPISODES = 10;
export const LAB_WHY_MIN_YEARS = 3;
export const LAB_WHY_MIN_DSR = 0.95;
export const LAB_WHY_MIN_BETTER_SHARE = 0.75;
export const LAB_WHY_CONTROL_RUNS = 4;
export const LAB_WHY_NEAR_COPY = 0.8;
const NEAR_COPY_ROWS = 20_000;
const SHOWN = 12;
const EULER_GAMMA = 0.5772156649015329;
/** An even sample of member bars this size at most is read (the tenths and the other bars). */
export const LAB_WHY_SAMPLE = 300_000;

const finite = (x: number) => Number.isFinite(x);
const fin = (x: number): number | null => (Number.isFinite(x) ? x : null);

export interface LabWhyRows {
  /** Column labels, and the values: row r, column c at [r * C + c] (NaN = unknown). */
  columns: string[];
  X: Float32Array;
  /** Excess move over the window (NaN = not known). */
  excess: Float64Array;
  /** Event bar (1) or not. */
  event: Uint8Array;
  /** Calendar index of the row's bar; rows are ordered by it. */
  day: Int32Array;
  /** In the even sample of member bars (the tenths are taken on these only). */
  sample: Uint8Array;
  /** Each stock: the row's shuffle pool (stock, year, VIX third). */
  pool?: Int32Array;
  /** The calendar: each bar's key; and on "every stock", each day's shuffle pool (year, third). */
  days: string[];
  dayPool?: Int32Array;
}

export interface LabWhyInput {
  rows: LabWhyRows;
  question: 'each' | 'every';
  window: number;
  seed: number;
  controlRuns?: number;
}

interface Sign {
  c: number;
  side: 'le' | 'ge';
  q: number;
  /** Index into the six tenths. */
  k: number;
}
const SIGNS: { side: 'le' | 'ge'; q: number }[] = [
  ...LAB_WHY_LOW.map((q) => ({ side: 'le' as const, q })),
  ...LAB_WHY_HIGH.map((q) => ({ side: 'ge' as const, q })),
];
const keyOf = (s: Sign) => s.c * 6 + s.k;

/** Linear-interpolated quantile of sorted values (numpy's default). */
function quantile(sorted: Float32Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const h = (n - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, n - 1);
  return (sorted[lo] as number) + (h - lo) * ((sorted[hi] as number) - (sorted[lo] as number));
}

/** The standard normal's inverse (Acklam, refined by one Halley step on the app's own normCdf). */
export function normPpf(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const [a0, a1, a2, a3, a4, a5] = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ] as const;
  const [b0, b1, b2, b3, b4] = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ] as const;
  const [c0, c1, c2, c3, c4, c5] = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ] as const;
  const [d0, d1, d2, d3] = [
    0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416,
  ] as const;
  const tail = (q: number) =>
    (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
    ((((d0 * q + d1) * q + d2) * q + d3) * q + 1);
  const lo = 0.02425;
  let x: number;
  if (p < lo) x = tail(Math.sqrt(-2 * Math.log(p)));
  else if (p <= 1 - lo) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
      (((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1);
  } else x = -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const e = normCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

/** Newey-West variance of the mean's numerator (Bartlett weights), as the engine's. */
function longRunVar(x: ArrayLike<number>, lag: number): number {
  const n = x.length;
  if (n < 2) return 0;
  const m = mean(x);
  let v = 0;
  for (let i = 0; i < n; i++) v += ((x[i] as number) - m) ** 2;
  v /= n;
  for (let k = 1; k <= Math.min(lag, n - 1); k++) {
    let s = 0;
    for (let i = k; i < n; i++) s += ((x[i] as number) - m) * ((x[i - k] as number) - m);
    v += (2 * (1 - k / (lag + 1)) * s) / n;
  }
  return Math.max(v, 0);
}

function expectedMaxSharpe(trials: number, varSharpe: number): number {
  if (trials <= 1 || varSharpe <= 0) return 0;
  return (
    Math.sqrt(varSharpe) *
    ((1 - EULER_GAMMA) * normPpf(1 - 1 / trials) + EULER_GAMMA * normPpf(1 - 1 / (trials * Math.E)))
  );
}

/** The engine's deflated Sharpe probability, on the series' effective length. */
export function deflatedSharpe(
  x: ArrayLike<number>,
  trials: number,
  varSharpe: number,
  lag: number,
): number {
  let n = x.length;
  if (n < 3) return 0;
  const m = mean(x);
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  for (let i = 0; i < n; i++) {
    const d = (x[i] as number) - m;
    s2 += d * d;
    s3 += d * d * d;
    s4 += d * d * d * d;
  }
  const sd = Math.sqrt(s2 / (n - 1));
  if (!(sd > 0)) return 0;
  const sr = m / sd;
  const pvar = s2 / n;
  const lrv = longRunVar(x, lag);
  n = lrv > 0 ? Math.max(2, (n * pvar) / lrv) : n;
  const sr0 = expectedMaxSharpe(trials, varSharpe);
  const g3 = s3 / x.length / pvar ** 1.5;
  const g4 = s4 / x.length / pvar ** 2;
  const denom = 1 - g3 * sr + ((g4 - 1) / 4) * sr * sr;
  if (denom <= 0) return 0;
  return normCdf(((sr - sr0) * Math.sqrt(n - 1)) / Math.sqrt(denom));
}

/** Plain words for a sign: "Volume ratio in the lowest 20%". */
export function signWords(column: string, side: 'le' | 'ge', q: number): string {
  const pct = Math.round((side === 'le' ? q : 1 - q) * 100);
  return `${column} ${side === 'le' ? 'in the lowest' : 'in the highest'} ${pct}%`;
}

interface Pick {
  sign: Sign;
  fold: number;
  level: number;
}

interface Candidate {
  sign: Sign;
  events: number;
  days: number;
  episodes: number;
  years: number;
  yearsBetter: number;
  eventMove: number;
  otherMove: number;
  diff: number;
  t: number;
  sharpe: number;
  series: Float64Array;
}

/**
 * The signs (see the module's note). Rows must be ordered by calendar index.
 */
export function scoreWhySigns(input: LabWhyInput): Extract<LabEventWhy, { kind: 'signs' }> {
  const { rows, window, question } = input;
  const { X, excess, day, sample, days } = rows;
  const C = rows.columns.length;
  const R = excess.length;
  const lag = Math.max(window - 1, 0);
  const yearOfDay = Int32Array.from(days, (d) => Number(d.slice(0, 4)));
  const years = [...new Set(yearOfDay)].sort((a, b) => a - b);
  const folds = years.slice(1);
  const firstDay = new Map<number, number>();
  yearOfDay.forEach((y, d) => {
    if (!firstDay.has(y)) firstDay.set(y, d);
  });
  const usable = new Uint8Array(R);
  for (let r = 0; r < R; r++) usable[r] = finite(excess[r] as number) ? 1 : 0;

  // Near copies, once, on an even sample of the sampled rows.
  const corr = (() => {
    const pick: number[] = [];
    for (let r = 0; r < R; r++) if (sample[r] && usable[r]) pick.push(r);
    const step = Math.max(1, Math.ceil(pick.length / NEAR_COPY_ROWS));
    const rs = pick.filter((_, i) => i % step === 0);
    const n = rs.length;
    const M = new Float64Array(n * C);
    for (let c = 0; c < C; c++) {
      let s = 0;
      let k = 0;
      for (const r of rs) {
        const v = X[r * C + c] as number;
        if (finite(v)) {
          s += v;
          k++;
        }
      }
      const m = k ? s / k : 0;
      let ss = 0;
      rs.forEach((r, i) => {
        const v = X[r * C + c] as number;
        const x = (finite(v) ? v : m) - m;
        M[i * C + c] = x;
        ss += x * x;
      });
      const sd = Math.sqrt(ss) || 1;
      for (let i = 0; i < n; i++) M[i * C + c] = (M[i * C + c] as number) / sd;
    }
    const out = new Float64Array(C * C);
    for (let a = 0; a < C; a++)
      for (let b = a; b < C; b++) {
        let s = 0;
        for (let i = 0; i < n; i++) s += (M[i * C + a] as number) * (M[i * C + b] as number);
        out[a * C + b] = s;
        out[b * C + a] = s;
      }
    return out;
  })();

  // Each fold's training and test rows, and the tenths on the training sample.
  const foldRows = folds.map((y) => {
    const start = firstDay.get(y) as number;
    const train: number[] = [];
    const test: number[] = [];
    for (let r = 0; r < R; r++) {
      if (!usable[r]) continue;
      const d = day[r] as number;
      const yr = yearOfDay[d] as number;
      if (yr < y && d < start - window) train.push(r);
      else if (yr === y) test.push(r);
    }
    const levels = new Float64Array(C * 6);
    const buf = new Float32Array(train.length);
    for (let c = 0; c < C; c++) {
      let k = 0;
      for (const r of train) {
        if (!sample[r]) continue;
        const v = X[r * C + c] as number;
        if (finite(v)) buf[k++] = v;
      }
      const sorted = buf.subarray(0, k).sort();
      SIGNS.forEach((s, j) => {
        levels[c * 6 + j] = quantile(sorted, s.q);
      });
    }
    return { year: y, train: Int32Array.from(train), test: Int32Array.from(test), levels };
  });

  /** Which of the six signs a value holds, as a bit set. */
  const bits = (v: number, levels: Float64Array, c: number) => {
    if (!finite(v)) return 0;
    let b = 0;
    for (let j = 0; j < 6; j++) {
      const lv = levels[c * 6 + j] as number;
      if (!finite(lv)) continue;
      if (j < 3 ? v <= lv : v >= lv) b |= 1 << j;
    }
    return b;
  };

  /** A whole search on one set of event flags: each fold's picks, then the candidates. */
  const search = (flags: Uint8Array): { picks: Pick[]; looked: number } => {
    const picks: Pick[] = [];
    let looked = 0;
    foldRows.forEach((f, fi) => {
      const n = 6 * C;
      const eN = new Float64Array(n);
      const eS = new Float64Array(n);
      const eD = new Float64Array(n);
      const last = new Int32Array(n).fill(-1);
      const oN = new Float64Array(n);
      const oS = new Float64Array(n);
      for (const r of f.train) {
        const ev = flags[r] === 1;
        const x = excess[r] as number;
        const d = day[r] as number;
        for (let c = 0; c < C; c++) {
          const b = bits(X[r * C + c] as number, f.levels, c);
          if (!b) continue;
          for (let j = 0; j < 6; j++) {
            if (!(b & (1 << j))) continue;
            const k = c * 6 + j;
            if (ev) {
              eN[k] = (eN[k] as number) + 1;
              eS[k] = (eS[k] as number) + x;
              if (last[k] !== d) {
                eD[k] = (eD[k] as number) + 1;
                last[k] = d;
              }
            } else {
              oN[k] = (oN[k] as number) + 1;
              oS[k] = (oS[k] as number) + x;
            }
          }
        }
      }
      const ranked: { sign: Sign; gap: number }[] = [];
      for (let c = 0; c < C; c++)
        for (let j = 0; j < 6; j++) {
          const k = c * 6 + j;
          if (!finite(f.levels[k] as number)) continue;
          looked++;
          if ((eN[k] as number) < LAB_WHY_MIN_TRAIN_EVENTS) continue;
          if ((eD[k] as number) < LAB_WHY_MIN_TRAIN_DAYS) continue;
          if ((oN[k] as number) < LAB_WHY_MIN_TRAIN_EVENTS) continue;
          const gap = (eS[k] as number) / (eN[k] as number) - (oS[k] as number) / (oN[k] as number);
          const sg = SIGNS[j] as (typeof SIGNS)[number];
          ranked.push({ sign: { c, side: sg.side, q: sg.q, k: j }, gap });
        }
      ranked.sort((a, b) => b.gap - a.gap || keyOf(a.sign) - keyOf(b.sign));
      const kept: Sign[] = [];
      for (const x of ranked) {
        if (kept.length >= LAB_WHY_FOLD_TOP) break;
        if (
          kept.some(
            (k) =>
              k.c === x.sign.c || Math.abs(corr[k.c * C + x.sign.c] as number) > LAB_WHY_NEAR_COPY,
          )
        )
          continue;
        kept.push(x.sign);
        picks.push({ sign: x.sign, fold: fi, level: f.levels[keyOf(x.sign)] as number });
      }
    });
    return { picks, looked };
  };

  /** A candidate's out-of-sample figures over the folds that picked it. */
  const candidates = (picks: Pick[], flags: Uint8Array): Candidate[] => {
    const by = new Map<number, Pick[]>();
    for (const p of picks) {
      const k = keyOf(p.sign);
      const l = by.get(k);
      if (l) l.push(p);
      else by.set(k, [p]);
    }
    const out: Candidate[] = [];
    for (const list of by.values()) {
      const sign = (list[0] as Pick).sign;
      const parts: number[] = [];
      let events = 0;
      let eSum = 0;
      let oSum = 0;
      let oCnt = 0;
      let yearsBetter = 0;
      let days = 0;
      const blocks = new Set<number>();
      let offset = 0;
      for (const p of list.sort((a, b) => a.fold - b.fold)) {
        const f = foldRows[p.fold] as (typeof foldRows)[number];
        const start = firstDay.get(f.year) as number;
        let end = start;
        while (end < yearOfDay.length && yearOfDay[end] === f.year) end++;
        const D = end - start;
        const sum = new Float64Array(D);
        const cnt = new Float64Array(D);
        let yo = 0;
        let yoN = 0;
        let ye = 0;
        let yeN = 0;
        for (const r of f.test) {
          const v = X[r * C + sign.c] as number;
          if (!finite(v) || !(sign.side === 'le' ? v <= p.level : v >= p.level)) continue;
          const x = excess[r] as number;
          if (flags[r] === 1) {
            const d = (day[r] as number) - start;
            sum[d] = (sum[d] as number) + x;
            cnt[d] = (cnt[d] as number) + 1;
            ye += x;
            yeN++;
          } else {
            yo += x;
            yoN++;
          }
        }
        const om = yoN ? yo / yoN : 0;
        for (let d = 0; d < D; d++) {
          const c = cnt[d] as number;
          parts.push(c > 0 ? (sum[d] as number) / c - om : 0);
          if (c > 0) {
            days++;
            blocks.add(Math.floor((offset + d) / Math.max(window, 1)));
          }
        }
        offset += D;
        events += yeN;
        eSum += ye;
        oSum += yo;
        oCnt += yoN;
        if (yeN > 0 && ye / yeN - om > 0) yearsBetter++;
      }
      const series = Float64Array.from(parts);
      let sd = 0;
      const m = mean(series);
      for (const x of series) sd += (x - m) ** 2;
      sd = series.length > 1 ? Math.sqrt(sd / (series.length - 1)) : 0;
      const eventMove = events ? eSum / events : NaN;
      const otherMove = oCnt ? oSum / oCnt : NaN;
      out.push({
        sign,
        events,
        days,
        episodes: blocks.size,
        years: list.length,
        yearsBetter,
        eventMove,
        otherMove,
        diff: eventMove - otherMove,
        t: events ? hacT(series, lag) : 0,
        sharpe: sd > 0 ? m / sd : 0,
        series,
      });
    }
    return out.sort((a, b) => b.t - a.t || keyOf(a.sign) - keyOf(b.sign));
  };

  const real = search(rows.event);
  const tested = candidates(real.picks, rows.event);

  // The control: whole searches on shuffled copies.
  const random = rng(input.seed);
  const runs = input.controlRuns ?? LAB_WHY_CONTROL_RUNS;
  const controlT: number[] = [];
  for (let k = 0; k < runs; k++) {
    const flags = shuffled(rows, question, random);
    for (const c of candidates(search(flags).picks, flags)) controlT.push(c.t);
  }
  const p95 = controlT.length ? percentile(controlT, 95) : 0;

  // Deflated Sharpe over the candidates tested out of sample.
  const enough = tested.filter((c) => c.days >= LAB_WHY_MIN_DAYS).map((c) => c.sharpe);
  const spread = enough.length > 1 ? enough : tested.map((c) => c.sharpe);
  const sm = mean(spread);
  const varSharpe =
    spread.length > 1 ? spread.reduce((s, x) => s + (x - sm) ** 2, 0) / (spread.length - 1) : 0;

  const signs: LabEventSign[] = tested.slice(0, SHOWN).map((c) => {
    const dsr = deflatedSharpe(c.series, tested.length, varSharpe, lag);
    return {
      column: rows.columns[c.sign.c] as string,
      side: c.sign.side,
      q: c.sign.q,
      events: c.events,
      days: c.days,
      episodes: c.episodes,
      years: c.years,
      yearsBetter: c.yearsBetter,
      eventMove: fin(c.eventMove),
      otherMove: fin(c.otherMove),
      diff: fin(c.diff),
      t: finite(c.t) ? c.t : 0,
      dsr,
      verdict: signVerdict(c, dsr, p95),
    };
  });
  let evRows = 0;
  let smp = 0;
  for (let r = 0; r < R; r++) {
    if (rows.event[r]) evRows++;
    if (sample[r]) smp++;
  }
  return {
    kind: 'signs',
    question,
    rows: { events: evRows, sample: smp, every: R },
    folds,
    looked: real.looked,
    tested: tested.length,
    control: { runs, p95 },
    signs,
    notes: [
      question === 'every'
        ? 'Which stocks did best on the event’s bars: a stock’s move less the average stock’s on the same bar, for stocks with the sign, against stocks with it on other bars.'
        : 'The events’ move less the average stock’s on the same bar, for events with the sign, against the stock’s other bars with it.',
      'Market-wide columns are left out: on one bar they are the same for every stock.',
    ],
  };
}

function signVerdict(c: Candidate, dsr: number, p95: number): LabEventSign['verdict'] {
  const n = (x: number) => x.toLocaleString('en-US');
  if (
    c.events < LAB_WHY_MIN_EVENTS ||
    c.days < LAB_WHY_MIN_DAYS ||
    c.episodes < LAB_WHY_MIN_EPISODES
  )
    return {
      code: 'too_few',
      text: `Too few out of sample: ${n(c.events)} events on ${n(c.days)} days in ${n(c.episodes)} separate windows; needs ${LAB_WHY_MIN_EVENTS}, ${LAB_WHY_MIN_DAYS} and ${LAB_WHY_MIN_EPISODES}`,
    };
  if (c.years < LAB_WHY_MIN_YEARS)
    return {
      code: 'too_few',
      text: `Too few out-of-sample years: ${c.years}; needs ${LAB_WHY_MIN_YEARS}`,
    };
  if (dsr < LAB_WHY_MIN_DSR)
    return { code: 'not_significant', text: 'Not significant after correction' };
  if (c.t <= p95) return { code: 'control', text: 'No better than the shuffled copies' };
  const need = Math.ceil(LAB_WHY_MIN_BETTER_SHARE * c.years - 1e-9);
  if (c.yearsBetter < need)
    return {
      code: 'unsteady',
      text: `Better in ${c.yearsBetter} of ${c.years} years; needs ${need}`,
    };
  if (!(c.eventMove > 0))
    return {
      code: 'not_better',
      text: 'Better than other bars with the sign, but these events still fell behind the average stock',
    };
  return { code: 'holds_up', text: 'Holds up' };
}

/**
 * The event flags of a shuffled copy: each stock's events moved within its own pool (stock, year,
 * VIX third); on "every stock" the event bars moved among the bars read, within year and third.
 */
function shuffled(rows: LabWhyRows, question: 'each' | 'every', random: () => number): Uint8Array {
  const R = rows.event.length;
  const out = new Uint8Array(R);
  if (question === 'each') {
    const pools = new Map<number, number[]>();
    const pool = rows.pool as Int32Array;
    const counts = new Map<number, number>();
    for (let r = 0; r < R; r++) {
      const p = pool[r] as number;
      if (p < 0) continue;
      const l = pools.get(p);
      if (l) l.push(r);
      else pools.set(p, [r]);
      if (rows.event[r]) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    for (const [p, k] of counts) draw(pools.get(p) as number[], k, random, (r) => (out[r] = 1));
    return out;
  }
  const dayPool = rows.dayPool as Int32Array;
  const read = new Map<number, Set<number>>();
  const evDays = new Map<number, number>();
  const seen = new Set<number>();
  for (let r = 0; r < R; r++) {
    const d = rows.day[r] as number;
    if (seen.has(d)) continue;
    seen.add(d);
    const p = dayPool[d] as number;
    if (p < 0) continue;
    const s = read.get(p) ?? new Set<number>();
    s.add(d);
    read.set(p, s);
    if (rows.event[r]) evDays.set(p, (evDays.get(p) ?? 0) + 1);
  }
  const on = new Uint8Array(rows.days.length);
  for (const [p, k] of evDays)
    draw([...(read.get(p) as Set<number>)], k, random, (d) => (on[d] = 1));
  for (let r = 0; r < R; r++) out[r] = on[rows.day[r] as number] as number;
  return out;
}

function draw(from: number[], k: number, random: () => number, take: (x: number) => void) {
  const a = [...from];
  for (let i = 0; i < Math.min(k, a.length); i++) {
    const j = i + Math.floor(random() * (a.length - i));
    [a[i], a[j]] = [a[j] as number, a[i] as number];
    take(a[i] as number);
  }
}

export interface LabSplitInput {
  /** The watched series' move over the window per bar (NaN = unknown). */
  move: ArrayLike<number>;
  /** Separate events (bar indices). */
  events: readonly number[];
  window: number;
  /** Per bar: VIX third (0..2, -1 unknown), SPY above its 200-day average (1/0, -1 unknown), and
   * on intraday bars the part of the session (0..2). */
  third: ArrayLike<number>;
  spy: ArrayLike<number>;
  part?: ArrayLike<number>;
}

/** The three fixed splits for a named instrument watched on itself, exploratory (v3 §5). */
export function scoreWhySplits(input: LabSplitInput): Extract<LabEventWhy, { kind: 'splits' }> {
  const { move, events, window } = input;
  const N = move.length;
  const inside = new Uint8Array(N);
  const isEvent = new Uint8Array(N);
  for (const t of events) {
    isEvent[t] = 1;
    for (let k = 0; k <= window && t + k < N; k++) inside[t + k] = 1;
  }
  const split = (name: string, of: ArrayLike<number>, labels: string[]): LabEventSplit => ({
    name,
    groups: labels.map((label, g) => {
      const ev: number[] = [];
      const ot: number[] = [];
      for (let t = 0; t < N; t++) {
        const m = move[t] as number;
        if (!finite(m) || of[t] !== g) continue;
        if (isEvent[t]) ev.push(m);
        else if (!inside[t]) ot.push(m);
      }
      const e = ev.length ? mean(ev) : NaN;
      const o = ot.length ? mean(ot) : NaN;
      return { label, events: ev.length, eventMove: fin(e), otherMove: fin(o), diff: fin(e - o) };
    }),
  });
  const splits = [
    split('VIX third', input.third, ['Low VIX', 'Middle VIX', 'High VIX']),
    split('SPY against its 200-day average', input.spy, ['SPY below', 'SPY above']),
  ];
  if (input.part)
    splits.push(split('Part of the session', input.part, ['First hour', 'Middle', 'Last hour']));
  return {
    kind: 'splits',
    splits,
    notes: [
      'Exploratory: three fixed splits, shown and not tested. Other bars exclude the events’ windows.',
    ],
  };
}
