import { firstFrom, lastBefore, type Day } from './days';
import { COSTS, DEFINITIONS, WINDOWS, type CostName, type WindowName } from './definitions';
import { maxDrawdown, mean, percentile, permuteWithin, rng, slope, tStat, thirds } from './stats';

/**
 * A1, late-day momentum (pure). At 30 minutes before the close (15:30, or 12:30 on a half day),
 * the signal fund's move since the previous close decides the side: up = long, down = short,
 * no move = flat. The trade fund is bought or sold at the open of its first minute from then
 * and closed at the official close. Costs are taken a side, in basis points.
 */

export interface A1Row {
  date: string;
  window: WindowName;
  /** The signal fund's return from the previous close to the last price before the decision. */
  signal: number;
  dir: -1 | 0 | 1;
  /** The trade fund's return from the entry price to the official close (the last half hour). */
  rest: number;
  /** The last minute's close against the official close, a check of the two sources. */
  closeGap: number;
  /** The previous session's VIX close (the control's thirds). */
  vix: number | null;
}

export interface A1Rows {
  rows: A1Row[];
  /** Window days left out, by reason. */
  skipped: { noDay: number; noPrevClose: number; noSignalBar: number; noEntryBar: number };
}

const windowOf = (date: string): WindowName | null => {
  for (const w of WINDOWS) {
    const { from, to } = DEFINITIONS.windows[w];
    if (date >= from && date <= to) return w;
  }
  return null;
};

/** Each window day's row, from the signal and trade funds' sessions and the VIX's closes. */
export function a1Rows(
  signalDays: ReadonlyMap<string, Day>,
  tradeDays: ReadonlyMap<string, Day>,
  vix: ReadonlyMap<string, number>,
  sessions: readonly string[],
): A1Rows {
  const rows: A1Row[] = [];
  const skipped = { noDay: 0, noPrevClose: 0, noSignalBar: 0, noEntryBar: 0 };
  let prevVix: number | null = null;
  for (const date of sessions) {
    const vixBefore = prevVix;
    prevVix = vix.get(date) ?? prevVix;
    const window = windowOf(date);
    if (!window) continue;
    const s = signalDays.get(date);
    const t = tradeDays.get(date);
    if (!s || !t) {
      skipped.noDay++;
      continue;
    }
    if (s.prevClose === null) {
      skipped.noPrevClose++;
      continue;
    }
    const k = s.length - DEFINITIONS.a1.minutesBeforeClose;
    const bar = lastBefore(s, k);
    if (!bar) {
      skipped.noSignalBar++;
      continue;
    }
    const entry = firstFrom(t, k);
    if (!entry) {
      skipped.noEntryBar++;
      continue;
    }
    const signal = bar.c / s.prevClose - 1;
    const last = lastBefore(t, t.length);
    rows.push({
      date,
      window,
      signal,
      dir: signal > 0 ? 1 : signal < 0 ? -1 : 0,
      rest: t.close / entry.o - 1,
      closeGap: last ? last.c / t.close - 1 : 0,
      vix: vixBefore,
    });
  }
  return { rows, skipped };
}

/** The day's return after costs: `dir` times the last half hour, less a cost each side traded. */
export const net = (dir: number, rest: number, bps: number) =>
  dir === 0 ? 0 : dir * rest - (2 * bps) / 1e4;

export interface A1Figures {
  days: number;
  flat: number;
  /** Mean day's return in basis points at each cost level, and its t. */
  meanBps: Record<CostName, number>;
  t: Record<CostName, number>;
  /** Compounded return over the window, in percent, and the worst fall, in percent. */
  totalPct: Record<CostName, number>;
  maxDrawdownPct: Record<CostName, number>;
  /** Share of traded days that gained before costs, in percent. */
  hitPct: number;
  /** Slope of the last half hour on the signal (review 5.1), with its t. */
  slope: { beta: number; t: number };
  /** Mean absolute gap between the last minute's close and the official close, in bps. */
  closeGapBps: number;
}

export function a1Figures(rows: readonly A1Row[]): A1Figures {
  const traded = rows.filter((r) => r.dir !== 0);
  const per = (f: (bps: number) => number) =>
    Object.fromEntries(COSTS.map((c) => [c, f(DEFINITIONS.costsBps[c])])) as Record<
      CostName,
      number
    >;
  const series = (bps: number) => rows.map((r) => net(r.dir, r.rest, bps));
  return {
    days: rows.length,
    flat: rows.length - traded.length,
    meanBps: per((b) => mean(series(b)) * 1e4),
    t: per((b) => tStat(series(b))),
    totalPct: per((b) => (series(b).reduce((e, r) => e * (1 + r), 1) - 1) * 100),
    maxDrawdownPct: per((b) => maxDrawdown(series(b)) * 100),
    hitPct: traded.length
      ? (traded.filter((r) => r.dir * r.rest > 0).length / traded.length) * 100
      : 0,
    slope: slope(
      rows.map((r) => r.signal),
      rows.map((r) => r.rest),
    ),
    closeGapBps: mean(rows.map((r) => Math.abs(r.closeGap))) * 1e4,
  };
}

export interface A1Control {
  shuffles: number;
  /** The shuffled copies' mean day's return at the middle cost, in bps: centre and 95th. */
  centreBps: number;
  p95Bps: number;
}

/**
 * The sign shuffle (review 3, A1): each day keeps its last half hour; the signs are moved among
 * days of the same year and VIX third (the previous session's close, thirds over these rows),
 * 1,000 times. The figure is the mean day's return at the middle cost.
 */
export function a1Control(
  rows: readonly A1Row[],
  seed: number = DEFINITIONS.control.seed,
): A1Control {
  const third = thirds(rows.map((r) => r.vix));
  const groups = rows.map((r, i) => `${r.date.slice(0, 4)}|${third[i]}`);
  const rand = rng(seed);
  const bps = DEFINITIONS.costsBps.middle;
  const copies: number[] = [];
  for (let s = 0; s < DEFINITIONS.control.shuffles; s++) {
    const p = permuteWithin(groups, rand);
    let sum = 0;
    for (let i = 0; i < rows.length; i++)
      sum += net((rows[p[i] as number] as A1Row).dir, (rows[i] as A1Row).rest, bps);
    copies.push((sum / rows.length) * 1e4);
  }
  return {
    shuffles: copies.length,
    centreBps: mean(copies),
    p95Bps: percentile(copies, DEFINITIONS.control.percentile),
  };
}

export interface A1Result {
  name: string;
  signal: string;
  trade: string;
  skipped: A1Rows['skipped'];
  windows: Record<WindowName, A1Figures>;
  pooled: A1Figures;
  control: A1Control;
  /** Null for a description line, which has no verdict of its own. */
  verdict: { holds: boolean; reasons: string[] } | null;
}

/**
 * The verdict (list section 2.2): W1 and W2 pooled, positive at the middle cost and above the
 * sign shuffle's 95th percentile, and positive at the middle cost in W1 and in W2 taken alone.
 */
export function a1Verdict(
  pooled: A1Figures,
  windows: Record<WindowName, A1Figures>,
  control: A1Control,
): { holds: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!(pooled.meanBps.middle > 0)) reasons.push('pooled mean at the middle cost is not above 0');
  if (!(pooled.meanBps.middle > control.p95Bps))
    reasons.push("pooled mean is not above the shuffle's 95th percentile");
  for (const w of WINDOWS)
    if (!(windows[w].meanBps.middle > 0)) reasons.push(`${w} alone is not above 0`);
  return { holds: reasons.length === 0, reasons };
}

export function runA1(
  name: string,
  signal: string,
  trade: string,
  made: A1Rows,
  withVerdict: boolean,
): A1Result {
  const windows = Object.fromEntries(
    WINDOWS.map((w) => [w, a1Figures(made.rows.filter((r) => r.window === w))]),
  ) as Record<WindowName, A1Figures>;
  const pooled = a1Figures(made.rows);
  const control = a1Control(made.rows);
  return {
    name,
    signal,
    trade,
    skipped: made.skipped,
    windows,
    pooled,
    control,
    verdict: withVerdict ? a1Verdict(pooled, windows, control) : null,
  };
}
