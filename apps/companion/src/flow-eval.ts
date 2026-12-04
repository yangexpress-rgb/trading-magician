import { FLOW_CONFIRMED } from '@tm/domain';

/**
 * Flow signals P2: the breakout evaluation (brief v0.2 §7, check 9, N562).
 * Pure arithmetic over inputs the CLI gathers: daily bars, point-in-time
 * S&P 500 membership, the stored factors and the earnings calendar. Every
 * result is about the IEX-based proxy ("IEX flow-confirmed"), never about
 * order-flow imbalance.
 *
 * Point in time: an event on day T reads only that day's stored factors,
 * bars on or before T (breakout test, day-T return), the earnings calendar
 * entry dated T, and its own forward window (T+1 … T+k). Nothing else after T.
 */

export const EVAL_HORIZONS = [5, 10] as const;
export type Horizon = (typeof EVAL_HORIZONS)[number];
export const EVAL_COOLDOWN = 10;
export const EVAL_LOOKBACK = 20;
export const ROUND_TRIP_COST = 0.001;
/** §7.3: the raw gap must be at least 0.10% per event. */
export const MATERIALITY = 0.001;
/** Thresholds compare with the same allowance as `flowConfirmed` (decimals stored as floats). */
const EPS = 1e-12;

export interface Definition {
  id: string;
  label: string;
  abnormalVolume: number;
  closeLocation: number;
  primary: boolean;
}

/** The pre-registered definition and Yong's two sensitivity lines (2026-12-04), reported separately. */
export const DEFINITIONS: readonly Definition[] = [
  {
    id: 'primary',
    label: 'IEX flow-confirmed (abnormal volume ≥ 1.5, close location ≥ 0.75)',
    abnormalVolume: FLOW_CONFIRMED.abnormalVolume,
    closeLocation: FLOW_CONFIRMED.closeLocation,
    primary: true,
  },
  {
    id: 'close85',
    label: 'Sensitivity: close location ≥ 0.85 (abnormal volume ≥ 1.5)',
    abnormalVolume: 1.5,
    closeLocation: 0.85,
    primary: false,
  },
  {
    id: 'abn2',
    label: 'Sensitivity: abnormal volume ≥ 2.0 (close location ≥ 0.75)',
    abnormalVolume: 2.0,
    closeLocation: 0.75,
    primary: false,
  },
];

export interface DaySeries {
  dates: string[];
  open: number[];
  close: number[];
}

export interface MemberPeriod {
  instrumentId: string;
  from: string;
  /** Exclusive; null while still a member. */
  to: string | null;
}

export interface StoredFactors {
  abnormal: number | null;
  close: number | null;
}

export interface EvalInput {
  series: ReadonlyMap<string, DaySeries>;
  spy: DaySeries;
  members: readonly MemberPeriod[];
  /** Stored factor values by instrument, then date. */
  factors: ReadonlyMap<string, ReadonlyMap<string, StoredFactors>>;
  /** Earnings announcement dates (New York) by instrument. */
  earningsDays: ReadonlyMap<string, ReadonlySet<string>>;
  /** First session to trade on each release (after-close releases move to the next session). */
  reactionDays: ReadonlyMap<string, ReadonlySet<string>>;
  window: { from: string; to: string };
}

export interface EvalEvent {
  instrumentId: string;
  date: string;
  /** close(T) ÷ close(T−1) − 1 */
  dayReturn: number;
  abnormal: number | null;
  close: number | null;
  earningsDay: boolean;
  reactionDay: boolean;
  fwd: Record<Horizon, number | null>;
  spyFwd: Record<Horizon, number | null>;
  nextOpen: Record<Horizon, number | null>;
  /** Why a horizon is missing: the data ends, or the instrument's bars end before it. */
  short: Record<Horizon, 'data_end' | 'instrument_end' | null>;
}

export interface EventCounts {
  breakoutDays: number;
  suppressedByCooldown: number;
  events: number;
  unknownAbnormal: number;
  unknownClose: number;
  excluded: Record<Horizon, { dataEnd: number; instrumentEnd: number }>;
  noSpy: Record<Horizon, number>;
  instruments: number;
}

const ge = (v: number | null, t: number) => v !== null && v >= t - EPS;

/** Is the event qualified under a definition? Unknown on either leg is never qualified (§3.3). */
export const confirmed = (e: Pick<EvalEvent, 'abnormal' | 'close'>, d: Definition) =>
  ge(e.abnormal, d.abnormalVolume) && ge(e.close, d.closeLocation);

function memberLookup(members: readonly MemberPeriod[]) {
  const by = new Map<string, MemberPeriod[]>();
  for (const m of members) {
    const list = by.get(m.instrumentId) ?? [];
    list.push(m);
    by.set(m.instrumentId, list);
  }
  return (id: string, date: string) =>
    (by.get(id) ?? []).some((m) => date >= m.from && (m.to === null || date < m.to));
}

/** §7.1: breakout entry events with the 10-day cooldown, labelled and with forward returns. */
export function extractEvents(input: EvalInput): { events: EvalEvent[]; counts: EventCounts } {
  const isMember = memberLookup(input.members);
  const spyAt = new Map(input.spy.dates.map((d, i) => [d, input.spy.close[i] as number]));
  const dataEnd = [...input.series.values()].reduce(
    (m, s) => (s.dates.length && (s.dates.at(-1) as string) > m ? (s.dates.at(-1) as string) : m),
    input.spy.dates.at(-1) ?? '',
  );
  const counts: EventCounts = {
    breakoutDays: 0,
    suppressedByCooldown: 0,
    events: 0,
    unknownAbnormal: 0,
    unknownClose: 0,
    excluded: { 5: { dataEnd: 0, instrumentEnd: 0 }, 10: { dataEnd: 0, instrumentEnd: 0 } },
    noSpy: { 5: 0, 10: 0 },
    instruments: 0,
  };
  const events: EvalEvent[] = [];
  const ids = [...input.series.keys()].sort();
  for (const id of ids) {
    const s = input.series.get(id) as DaySeries;
    const n = s.dates.length;
    const instEnd = n ? (s.dates[n - 1] as string) : '';
    let last = -Infinity;
    let any = false;
    for (let i = EVAL_LOOKBACK; i < n; i++) {
      const date = s.dates[i] as string;
      if (date < input.window.from || date > input.window.to) continue;
      if (!isMember(id, date)) continue;
      let prior = -Infinity;
      for (let j = i - EVAL_LOOKBACK; j < i; j++) prior = Math.max(prior, s.close[j] as number);
      const c = s.close[i] as number;
      if (!(c > prior)) continue;
      counts.breakoutDays++;
      if (i - last <= EVAL_COOLDOWN) {
        counts.suppressedByCooldown++;
        continue;
      }
      last = i;
      any = true;
      const f = input.factors.get(id)?.get(date);
      const e: EvalEvent = {
        instrumentId: id,
        date,
        dayReturn: c / (s.close[i - 1] as number) - 1,
        abnormal: f?.abnormal ?? null,
        close: f?.close ?? null,
        earningsDay: input.earningsDays.get(id)?.has(date) ?? false,
        reactionDay: input.reactionDays.get(id)?.has(date) ?? false,
        fwd: { 5: null, 10: null },
        spyFwd: { 5: null, 10: null },
        nextOpen: { 5: null, 10: null },
        short: { 5: null, 10: null },
      };
      for (const k of EVAL_HORIZONS) {
        if (i + k >= n) {
          const why = instEnd < dataEnd ? 'instrument_end' : 'data_end';
          e.short[k] = why;
          counts.excluded[k][why === 'data_end' ? 'dataEnd' : 'instrumentEnd']++;
          continue;
        }
        const ck = s.close[i + k] as number;
        e.fwd[k] = ck / c - 1;
        e.nextOpen[k] = ck / (s.open[i + 1] as number) - 1;
        const s0 = spyAt.get(date);
        const sk = spyAt.get(s.dates[i + k] as string);
        if (s0 !== undefined && sk !== undefined) e.spyFwd[k] = sk / s0 - 1;
        else counts.noSpy[k]++;
      }
      if (e.abnormal === null) counts.unknownAbnormal++;
      if (e.close === null) counts.unknownClose++;
      events.push(e);
    }
    if (any) counts.instruments++;
  }
  counts.events = events.length;
  return { events, counts };
}

// --- statistics -----------------------------------------------------------------

export interface Summary {
  n: number;
  mean: number | null;
  median: number | null;
  hit: number | null;
}

export function summarise(values: readonly number[]): Summary {
  const n = values.length;
  if (n === 0) return { n, mean: null, median: null, hit: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median =
    n % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return {
    n,
    mean: values.reduce((a, b) => a + b, 0) / n,
    median,
    hit: values.filter((v) => v > 0).length / n,
  };
}

export interface ClusteredItem {
  cell: string;
  /** The item's weight in the estimator: estimate = Σ weight × value. */
  weight: number;
  value: number;
  cluster: string;
}

/**
 * A linear estimator of cell means with its standard error clustered by
 * `cluster` (here the event date): residuals from each item's cell mean,
 * summed per cluster with the item's weight, with the G ÷ (G − 1) correction.
 */
export function clustered(items: readonly ClusteredItem[]): {
  estimate: number;
  se: number | null;
  t: number | null;
  clusters: number;
} {
  const sums = new Map<string, { s: number; n: number }>();
  for (const it of items) {
    const c = sums.get(it.cell) ?? { s: 0, n: 0 };
    c.s += it.value;
    c.n++;
    sums.set(it.cell, c);
  }
  const mean = (cell: string) => {
    const c = sums.get(cell) as { s: number; n: number };
    return c.s / c.n;
  };
  let estimate = 0;
  const byCluster = new Map<string, number>();
  for (const it of items) {
    estimate += it.weight * it.value;
    byCluster.set(
      it.cluster,
      (byCluster.get(it.cluster) ?? 0) + it.weight * (it.value - mean(it.cell)),
    );
  }
  const g = byCluster.size;
  if (g < 2) return { estimate, se: null, t: null, clusters: g };
  let v = 0;
  for (const s of byCluster.values()) v += s * s;
  v *= g / (g - 1);
  const se = Math.sqrt(v);
  return { estimate, se, t: se > 0 ? estimate / se : null, clusters: g };
}

export interface Gap {
  gap: number | null;
  t: number | null;
  clusters: number;
}

/** Mean(qualified) − mean(not), with its date-clustered t. */
export function rawGap(rows: readonly { yes: boolean; r: number; date: string }[]): Gap {
  const ny = rows.filter((x) => x.yes).length;
  const nn = rows.length - ny;
  if (ny === 0 || nn === 0) return { gap: null, t: null, clusters: 0 };
  const c = clustered(
    rows.map((x) => ({
      cell: x.yes ? 'y' : 'n',
      weight: x.yes ? 1 / ny : -1 / nn,
      value: x.r,
      cluster: x.date,
    })),
  );
  return { gap: c.estimate, t: c.t, clusters: c.clusters };
}

export interface QuintileRow {
  n: number;
  qualified: number;
  dayReturnFrom: number;
  dayReturnTo: number;
  diff: number | null;
}

/**
 * §7.2: all events in five equal groups by day-T return; within each, the
 * qualified-minus-not difference in mean forward return; the result is the
 * event-weighted average of the five. A quintile with no event on one side
 * has no difference and drops out (the weights are then rescaled), which the
 * report shows.
 */
export function controlledGap(
  rows: readonly { yes: boolean; r: number; date: string; dayReturn: number; key: string }[],
): Gap & { quintiles: QuintileRow[]; dropped: number } {
  const sorted = [...rows].sort((a, b) => a.dayReturn - b.dayReturn || a.key.localeCompare(b.key));
  const n = sorted.length;
  const groups: (typeof sorted)[] = [[], [], [], [], []];
  sorted.forEach((x, i) => groups[Math.min(4, Math.floor((i * 5) / n))]?.push(x));
  const quintiles: QuintileRow[] = [];
  const usable = groups.filter((g) => g.some((x) => x.yes) && g.some((x) => !x.yes));
  const total = usable.reduce((a, g) => a + g.length, 0);
  const items: ClusteredItem[] = [];
  for (const [q, g] of groups.entries()) {
    const ny = g.filter((x) => x.yes).length;
    const nn = g.length - ny;
    const row: QuintileRow = {
      n: g.length,
      qualified: ny,
      dayReturnFrom: g[0]?.dayReturn ?? NaN,
      dayReturnTo: g.at(-1)?.dayReturn ?? NaN,
      diff: null,
    };
    if (ny > 0 && nn > 0) {
      const w = g.length / total;
      let my = 0;
      let mn = 0;
      for (const x of g) {
        if (x.yes) my += x.r / ny;
        else mn += x.r / nn;
        items.push({
          cell: `${q}${x.yes ? 'y' : 'n'}`,
          weight: x.yes ? w / ny : -w / nn,
          value: x.r,
          cluster: x.date,
        });
      }
      row.diff = my - mn;
    }
    quintiles.push(row);
  }
  if (items.length === 0) return { gap: null, t: null, clusters: 0, quintiles, dropped: 5 };
  const c = clustered(items);
  return { gap: c.estimate, t: c.t, clusters: c.clusters, quintiles, dropped: 5 - usable.length };
}

export interface Comparison {
  /** Qualified, not qualified, all; gross. */
  gross: { yes: Summary; no: Summary; all: Summary };
  net: { yes: Summary; no: Summary; all: Summary };
  /** Minus SPY over the same window; events without a SPY close are left out of these. */
  bench: { yes: Summary; no: Summary; all: Summary };
  dayReturn: { yes: number | null; no: number | null };
  raw: Gap;
  benchRaw: Gap;
  controlled: Gap & { quintiles: QuintileRow[]; dropped: number };
  survival: number | null;
}

export function compare(
  events: readonly EvalEvent[],
  yes: (e: EvalEvent) => boolean,
  value: (e: EvalEvent) => number | null,
  bench?: (e: EvalEvent) => number | null,
): Comparison {
  const rows = events
    .map((e) => ({ e, r: value(e) }))
    .filter((x): x is { e: EvalEvent; r: number } => x.r !== null)
    .map(({ e, r }) => ({
      yes: yes(e),
      r,
      date: e.date,
      dayReturn: e.dayReturn,
      key: `${e.instrumentId}|${e.date}`,
      b: bench ? bench(e) : null,
    }));
  const split = (f: (x: (typeof rows)[number]) => number | null) => {
    const pick = (keep: (x: (typeof rows)[number]) => boolean) =>
      summarise(
        rows
          .filter(keep)
          .map(f)
          .filter((v): v is number => v !== null),
      );
    return { yes: pick((x) => x.yes), no: pick((x) => !x.yes), all: pick(() => true) };
  };
  const meanDay = (keep: boolean) => {
    const list = rows.filter((x) => x.yes === keep).map((x) => x.dayReturn);
    return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
  };
  const raw = rawGap(rows);
  const controlled = controlledGap(rows);
  const benchRows = rows
    .filter((x) => x.b !== null)
    .map((x) => ({ yes: x.yes, r: x.r - (x.b as number), date: x.date }));
  return {
    gross: split((x) => x.r),
    net: split((x) => x.r - ROUND_TRIP_COST),
    bench: split((x) => (x.b === null ? null : x.r - x.b)),
    dayReturn: { yes: meanDay(true), no: meanDay(false) },
    raw,
    benchRaw: rawGap(benchRows),
    controlled,
    survival:
      raw.gap !== null && controlled.gap !== null && raw.gap > 0 ? controlled.gap / raw.gap : null,
  };
}

export interface PassBar {
  horizon: Horizon;
  materiality: boolean;
  direction: boolean;
  survival: boolean;
  significance: boolean;
  passes: boolean;
}

/** §7.3: all four at a horizon. */
export function passBar(horizon: Horizon, c: Comparison): PassBar {
  const raw = c.raw.gap;
  const materiality = raw !== null && raw >= MATERIALITY - EPS;
  const direction = raw !== null && raw > 0;
  const survival = c.survival !== null && c.survival >= 0.5;
  const significance = c.controlled.t !== null && c.controlled.t >= 2;
  return {
    horizon,
    materiality,
    direction,
    survival,
    significance,
    passes: materiality && direction && survival && significance,
  };
}

export interface DefinitionResult {
  definition: Definition;
  qualified: number;
  byHorizon: Record<
    Horizon,
    {
      main: Comparison;
      volumeOnly: Comparison;
      closeOnly: Comparison;
      legs: Record<'both' | 'volumeOnly' | 'closeOnly' | 'neither', Summary>;
      earningsDay: Comparison;
      nonEarningsDay: Comparison;
      reactionDay: Comparison;
      nonReactionDay: Comparison;
      nextOpen: Comparison;
      byYear: { year: string; n: number; qualified: number; gap: number | null }[];
      pass: PassBar;
    }
  >;
  passes: boolean;
}

export function evaluateDefinition(events: readonly EvalEvent[], d: Definition): DefinitionResult {
  const yes = (e: EvalEvent) => confirmed(e, d);
  const vol = (e: EvalEvent) => ge(e.abnormal, d.abnormalVolume);
  const cl = (e: EvalEvent) => ge(e.close, d.closeLocation);
  const byHorizon = {} as DefinitionResult['byHorizon'];
  for (const k of EVAL_HORIZONS) {
    const fwd = (e: EvalEvent) => e.fwd[k];
    const spy = (e: EvalEvent) => e.spyFwd[k];
    const main = compare(events, yes, fwd, spy);
    const legs = {
      both: summarise(
        events
          .filter((e) => vol(e) && cl(e))
          .flatMap((e) => (e.fwd[k] === null ? [] : [e.fwd[k] as number])),
      ),
      volumeOnly: summarise(
        events
          .filter((e) => vol(e) && !cl(e))
          .flatMap((e) => (e.fwd[k] === null ? [] : [e.fwd[k] as number])),
      ),
      closeOnly: summarise(
        events
          .filter((e) => !vol(e) && cl(e))
          .flatMap((e) => (e.fwd[k] === null ? [] : [e.fwd[k] as number])),
      ),
      neither: summarise(
        events
          .filter((e) => !vol(e) && !cl(e))
          .flatMap((e) => (e.fwd[k] === null ? [] : [e.fwd[k] as number])),
      ),
    };
    const years = [...new Set(events.map((e) => e.date.slice(0, 4)))].sort();
    byHorizon[k] = {
      main,
      volumeOnly: compare(events, vol, fwd, spy),
      closeOnly: compare(events, cl, fwd, spy),
      legs,
      earningsDay: compare(
        events.filter((e) => e.earningsDay),
        yes,
        fwd,
        spy,
      ),
      nonEarningsDay: compare(
        events.filter((e) => !e.earningsDay),
        yes,
        fwd,
        spy,
      ),
      reactionDay: compare(
        events.filter((e) => e.reactionDay),
        yes,
        fwd,
        spy,
      ),
      nonReactionDay: compare(
        events.filter((e) => !e.reactionDay),
        yes,
        fwd,
        spy,
      ),
      nextOpen: compare(events, yes, (e) => e.nextOpen[k]),
      byYear: years.map((year) => {
        const sub = events.filter((e) => e.date.startsWith(year) && e.fwd[k] !== null);
        const g = rawGap(sub.map((e) => ({ yes: yes(e), r: e.fwd[k] as number, date: e.date })));
        return { year, n: sub.length, qualified: sub.filter(yes).length, gap: g.gap };
      }),
      pass: passBar(k, main),
    };
  }
  return {
    definition: d,
    qualified: events.filter(yes).length,
    byHorizon,
    passes: EVAL_HORIZONS.some((k) => byHorizon[k].pass.passes),
  };
}

export function evaluate(input: EvalInput) {
  const { events, counts } = extractEvents(input);
  return {
    counts,
    definitions: DEFINITIONS.map((d) => evaluateDefinition(events, d)),
    events,
  };
}
