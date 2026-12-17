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
