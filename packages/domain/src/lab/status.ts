import { shownPct } from '../decimals';
import { z } from 'zod';

/**
 * What the ML host tells the app about itself and its data (Pattern Lab
 * requirements v0.1 §2 A2/A4, §3 D4, N740, ADR 0205). The host pushes it
 * outbound; the cloud keeps every push as an artifact, so the Pattern Lab page
 * reads only what Railway already holds and works with the host asleep.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = (max: number) => z.string().max(max);

/** The longest check detail the app accepts; the host trims longer text to fit. */
export const LAB_CHECK_DETAIL_MAX = 400;

export const LabCheckResult = z.object({
  id: z.string().regex(/^[a-z_]{1,40}$/),
  label: text(120),
  passed: z.boolean(),
  /** One plain line: what was checked and what was found. */
  detail: text(LAB_CHECK_DETAIL_MAX),
  /** How many items the check looked at. */
  checked: z.number().int().min(0),
});
export type LabCheckResult = z.infer<typeof LabCheckResult>;

/** A drop in the ML feature store's rows beyond this share of the day before raises an alert (spec §11). */
export const ML_ROW_DROP_ALERT_PCT = 5;

/**
 * The ML feature store's last Parquet build on the host (spec §11 status row,
 * N762, ADR 0210): the day, rows written, NaN share per column, run time.
 */
export const LabMlStore = z.object({
  version: text(20),
  /** Whether the last build finished. */
  ok: z.boolean(),
  ranAt: z.iso.datetime(),
  /** The last day in the files. */
  through: day.nullable(),
  seconds: z.number().min(0).nullable(),
  error: text(400).nullable(),
  rowsLastDay: z.number().int().min(0).nullable(),
  rowsDayBefore: z.number().int().min(0).nullable(),
  /** (day before − last day) / day before, in percent; negative when rows grew. */
  rowDropPct: z.number().nullable(),
  labelsThrough: day.nullable(),
  /** Days whose market context was carried from the session before (a late feed). */
  carriedDays: z.array(day).max(10),
  /** Rank columns failing spec §12.4 on the last day, "universe:column". */
  rankFailures: z.array(text(80)).max(20),
  /** NaN share per column on the last day, highest first. */
  nan: z.array(z.object({ column: text(60), share: z.number().min(0).max(1) })).max(200),
});
export type LabMlStore = z.infer<typeof LabMlStore>;

/** Rows on the last day and the day before from a build's rows per day, and the drop in percent. */
export function mlRowDrop(rowsByDay: Record<string, number>): {
  last: number | null;
  before: number | null;
  dropPct: number | null;
} {
  const days = Object.keys(rowsByDay).sort();
  const at = (k: number) => {
    const d = days[days.length - k];
    return d === undefined ? null : (rowsByDay[d] ?? null);
  };
  const last = at(1);
  const before = at(2);
  const dropPct =
    last !== null && before ? Math.round(((before - last) / before) * 10_000) / 100 : null;
  return { last, before, dropPct };
}

/** The one-line ML feature store status. */
export function labMlLine(m: LabMlStore): string {
  if (!m.ok)
    return `ML feature store ${m.version}: the last build failed (${labDay(m.ranAt.slice(0, 10))}).`;
  if (!m.through) return `ML feature store ${m.version}: no files yet.`;
  const parts = [`ML feature store ${m.version}: files to ${labDay(m.through)}`];
  if (m.rowsLastDay !== null) parts.push(`${plural(m.rowsLastDay, 'row')} that day`);
  if (m.rowDropPct !== null && m.rowDropPct > ML_ROW_DROP_ALERT_PCT)
    parts.push(`${shownPct(m.rowDropPct)}% fewer than the day before`);
  if (m.labelsThrough) parts.push(`labels to ${labDay(m.labelsThrough)}`);
  if (m.carriedDays.length)
    parts.push(`market context carried on ${plural(m.carriedDays.length, 'day')}`);
  if (m.rankFailures.length) parts.push(`${plural(m.rankFailures.length, 'rank column')} off`);
  return `${parts.join(' · ')}.`;
}

export const LabStatusPush = z.object({
  madeAt: z.iso.datetime(),
  host: z.object({
    version: text(40),
    platform: text(40),
    /** Bytes the data lake takes on the host's disk, when known. */
    dataBytes: z.number().int().min(0).nullable(),
  }),
  libraryVersion: z.number().int().min(1),
  universe: z.object({
    id: z.string().regex(/^[a-z0-9_]{1,40}$/),
    label: text(80),
    /** The first day of the data lake. */
    from: day,
    /** The membership file's last date, as the cloud stored it. */
    periods: z.number().int().min(0),
    /** Every symbol that was a member at some point since `from`. */
    symbols: z.number().int().min(0),
    /** Symbols the app could match to a listing. */
    resolved: z.number().int().min(0),
    /** Symbols with bars in the data lake. */
    priced: z.number().int().min(0),
    /** Members on the last bar day, and how many of those have that day's bar. */
    membersLastDay: z.number().int().min(0),
    pricedLastDay: z.number().int().min(0),
    /** Symbols with no bars (unresolved or the feed had none), first 60 by symbol. */
    unpriced: z.array(text(40)).max(60),
  }),
  bars: z.object({
    barSize: z.enum(['1d', '1m']),
    symbols: z.number().int().min(0),
    rows: z.number().int().min(0),
    firstDay: day.nullable(),
    lastDay: day.nullable(),
    /** The last closed session: where the bars should reach. */
    expectedLastDay: day,
    /** Current members whose bars stop before `expectedLastDay`. */
    behind: z.number().int().min(0),
    /** Members missing session bars inside their membership, worst first. */
    gaps: z
      .array(z.object({ symbol: text(40), missing: z.number().int().min(1), first: day }))
      .max(20),
    /** Symbols still waiting for their first bars. */
    pending: z.number().int().min(0),
  }),
  features: z.object({
    columns: z.number().int().min(0),
    families: z
      .array(
        z.object({
          id: text(40),
          label: text(120),
          kind: z.enum(['own', 'rank', 'market']),
          columns: z.number().int().min(0),
          /** Columns equal to an app measure (F4). */
          app: z.number().int().min(0),
        }),
      )
      .max(60),
    rows: z.number().int().min(0),
    firstDay: day.nullable(),
    lastDay: day.nullable(),
    /** Symbols whose features are behind their bars. */
    pending: z.number().int().min(0),
    /** The last day with cross-sectional ranks and market context. */
    rankedTo: day.nullable(),
  }),
  market: z.array(z.object({ symbol: text(10), lastDay: day.nullable() })).max(10),
  checks: z.array(LabCheckResult).max(20),
  /** The ML feature store's last build (N762); absent from older hosts. */
  mlStore: LabMlStore.nullable().optional(),
  /**
   * Pattern Lab's daily summary (N791, ADR 0213). Checked apart with LabMlSummary when the
   * status is applied, so a summary that fails its check never refuses the status. Without
   * this key the push check dropped it before it reached the apply step.
   */
  mlSummary: z.unknown().optional(),
});
export type LabStatusPush = z.infer<typeof LabStatusPush>;

/** The host checks in every 15 minutes; after 35 minutes without one it reads offline. */
export const LAB_HOST_OFFLINE_AFTER_MS = 35 * 60_000;

export type LabHostState = 'online' | 'offline' | 'never';

export function labHostState(seenAt: Date | null, now: Date): LabHostState {
  if (!seenAt) return 'never';
  return now.getTime() - seenAt.getTime() < LAB_HOST_OFFLINE_AFTER_MS ? 'online' : 'offline';
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "Dec 16, 2026" from a date. */
export function labDay(d: string): string {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y as number, (m as number) - 1, dd)).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * The one-line data status (D4): what the lake covers, where the bars end,
 * and the gaps and failed checks, in plain words.
 */
export function labDataLine(s: LabStatusPush): string {
  const u = s.universe;
  const b = s.bars;
  if (b.rows === 0 || !b.lastDay)
    return `${u.label}: no bars yet — the first download is under way (${plural(b.pending, 'symbol')} to go).`;
  const parts = [
    `${u.label}, point in time: ${u.priced.toLocaleString('en-US')} of ${plural(u.symbols, 'member')} since ${labDay(u.from)} priced`,
    `daily bars to ${labDay(b.lastDay)}`,
  ];
  if (b.lastDay < b.expectedLastDay) parts.push(`${labDay(b.expectedLastDay)} not in yet`);
  else if (b.behind > 0) parts.push(`${plural(b.behind, 'member')} behind`);
  const gaps = b.gaps.length;
  if (gaps > 0) parts.push(`${plural(gaps, 'member')} with gaps`);
  const failed = s.checks.filter((c) => !c.passed).length;
  parts.push(
    failed === 0
      ? `all ${s.checks.length} point-in-time checks passed`
      : `${failed} of ${s.checks.length} checks failed`,
  );
  return `${parts.join(' · ')}.`;
}

/** The one-line feature status. */
export function labFeatureLine(s: LabStatusPush): string {
  const f = s.features;
  if (f.rows === 0 || !f.lastDay)
    return `Feature library v${s.libraryVersion}: ${plural(f.columns, 'feature')} registered, none computed yet.`;
  const ranked = f.rankedTo ? `, ranked across the universe to ${labDay(f.rankedTo)}` : '';
  const pending = f.pending > 0 ? ` (${plural(f.pending, 'symbol')} catching up)` : '';
  return `Feature library v${s.libraryVersion}: ${plural(f.columns, 'feature')} per bar, computed to ${labDay(f.lastDay)}${ranked}${pending}.`;
}
