import { nyDate, regularSession, tradingDays } from '@tm/domain';
import type { Bar, BarInterval } from '@tm/domain';
import type { BacktestTrade } from './results';

/**
 * Intraday data quality (N999, ADR 0260; hourly back test design v0.2, first release).
 *
 * The back test's intraday series are checked against the bars the exchange calendar says a
 * session holds: holidays and 13:00 closes from `regularSession`, and New York wall time, so a
 * daylight saving change moves the bars' UTC instants and never their count. The check reads the
 * bars as loaded and changes nothing the engine sees: it is a report, like the daily gaps (N788).
 *
 * Bar grids, the same ones the loaders build (N847, N955):
 * - 1, 5, 15 and 30 minutes: steps from the 9:30 open to the close;
 * - 1 hour: clock hours, the first one 9:30-10:00, then 10-11 up to 15-16 (7 a day, 4 on a
 *   13:00 close);
 * - 4 hours: 9:30-13:00 and 13:00 to the close (one bar on a 13:00 close).
 *
 * What each finding means:
 * - missing bar: an expected bar absent on a session the series has other bars on;
 * - missing session: a session with no bar at all, between the series' first and last bar;
 * - incomplete bar: a bar inside one expected slot that covers only part of it;
 * - duplicate: a second bar with the same start;
 * - stale: a bar with no volume (a price carried, not traded);
 * - unexpected: a bar on no expected slot (outside the session, on a closed day, past a 13:00
 *   close, or spanning two slots).
 *
 * A joined hourly or 4-hour bar that lacks one of its half hours because nothing traded in it
 * carries its full slot's times, so it cannot be told from a whole bar here; see ADR 0260.
 */

export const INTRADAY_CHECKED: readonly BarInterval[] = ['1m', '5m', '15m', '30m', '1h', '4h'];

export const INTRADAY_ISSUE_KINDS = [
  'missing_bar',
  'missing_session',
  'incomplete',
  'duplicate',
  'stale',
  'unexpected',
] as const;
export type IntradayIssueKind = (typeof INTRADAY_ISSUE_KINDS)[number];

export type IntradayCounts = Record<IntradayIssueKind, number>;

export interface IntradayIssue {
  symbol: string;
  kind: IntradayIssueKind;
  /** The slot's start (missing bar), the session's open (missing session) or the bar's start. */
  at: string;
  /** New York session day. */
  day: string;
  /**
   * The span the finding covers, matched against positions: the expected slot
   * (missing, incomplete, stale or duplicate bar), the whole session (missing
   * session) or the bar as received (unexpected bar, which has no slot).
   * Absent in reports stored before it was added.
   */
  from?: string;
  until?: string;
  /** The bar as received, for findings about a bar that arrived. */
  observed?: {
    start: string;
    end: string;
    /** N1002: of a joined bar's parts, how many never arrived. */
    partsMissing?: number;
  };
}

export interface IntradayAffectedTrade {
  cycle: number;
  symbol: string;
  entryTime: string;
  /** Null while the position was still open when the run ended. */
  exitTime: string | null;
  /** Findings on the traded stock between the entry and the exit (or the run's end). */
  issues: number;
  kinds: IntradayIssueKind[];
  first: string;
}

export interface IntradayQuality {
  interval: BarInterval;
  /** How the bars are cut, in words, shown with every comparison (design v0.2 Q1). */
  alignment: string;
  seriesChecked: number;
  sessionsChecked: number;
  expectedBars: number;
  /** Sessions that closed at 13:00: fewer bars by the calendar, not gaps. */
  earlyCloses: { sessions: number; days: string[] };
  /** Sessions checked on each side of a daylight saving change (the UTC hour moved). */
  dstChanges: string[];
  counts: IntradayCounts;
  /** Per stock with any finding, most findings first, at most `BY_SYMBOL_MAX`. */
  bySymbol: ({ symbol: string; first: string } & IntradayCounts)[];
  /** Stocks with findings beyond `bySymbol`. */
  moreSymbols: number;
  /** Earliest findings, at most `EXAMPLES_MAX`. */
  examples: IntradayIssue[];
  /** Positions held across a finding on their own stock, at most `TRADES_MAX`. */
  affectedTrades: IntradayAffectedTrade[];
  affectedTradeCount: number;
}

export const BY_SYMBOL_MAX = 50;
export const EXAMPLES_MAX = 100;
export const TRADES_MAX = 100;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FOUR_HOUR_CUT = 210 * MINUTE;
const STEP: Partial<Record<BarInterval, number>> = {
  '1m': MINUTE,
  '5m': 5 * MINUTE,
  '15m': 15 * MINUTE,
  '30m': 30 * MINUTE,
};

export const ALIGNMENT_WORDS: Partial<Record<BarInterval, string>> = {
  '1m': '1-minute bars from 9:30',
  '5m': '5-minute bars from 9:30',
  '15m': '15-minute bars from 9:30',
  '30m': '30-minute bars from 9:30',
  '1h': 'clock hours, the first bar 9:30–10:00 (7 a day, 4 on a 13:00 close)',
  '4h': '9:30–13:00 and 13:00 to the close (one bar on a 13:00 close)',
};

/** The bars a regular session holds at an interval, as [start, end) in epoch ms. */
export function expectedSlots(day: string, interval: BarInterval): [number, number][] {
  const s = regularSession(day);
  if (!s) return [];
  const open = Date.parse(s.open);
  const close = Date.parse(s.close);
  const out: [number, number][] = [];
  if (interval === '4h') {
    const cut = open + FOUR_HOUR_CUT;
    out.push([open, Math.min(cut, close)]);
    if (cut < close) out.push([cut, close]);
    return out;
  }
  if (interval === '1h') {
    // Whole-hour offsets from UTC, so a UTC hour is a New York clock hour.
    let from = open;
    while (from < close) {
      const to = Math.min(Math.floor(from / HOUR) * HOUR + HOUR, close);
      out.push([from, to]);
      from = to;
    }
    return out;
  }
  const step = STEP[interval];
  if (!step) return [];
  for (let t = open; t < close; t += step) out.push([t, Math.min(t + step, close)]);
  return out;
}

const zero = (): IntradayCounts => ({
  missing_bar: 0,
  missing_session: 0,
  incomplete: 0,
  duplicate: 0,
  stale: 0,
  unexpected: 0,
});

const total = (c: IntradayCounts) => INTRADAY_ISSUE_KINDS.reduce((n, k) => n + c[k], 0);

/** UTC offset of a session's open, in hours: -4 in summer, -5 in winter. */
const openOffset = (day: string) => {
  const s = regularSession(day);
  return s ? new Date(s.open).getUTCHours() : undefined;
};

export interface IntradaySeries {
  symbol: string;
  instrumentId: string;
  bars: readonly Bar[];
}

/** The findings of one series, in time order. */
export function seriesIssues(
  series: IntradaySeries,
  interval: BarInterval,
  to: string,
): { issues: IntradayIssue[]; sessions: string[] } {
  const { bars, symbol } = series;
  const issues: IntradayIssue[] = [];
  if (bars.length === 0) return { issues, sessions: [] };
  const byDay = new Map<string, Bar[]>();
  for (const b of bars) {
    const day = nyDate(b.start);
    const list = byDay.get(day);
    if (list) list.push(b);
    else byDay.set(day, [b]);
  }
  const firstDay = nyDate((bars[0] as Bar).start);
  const lastBarDay = nyDate((bars[bars.length - 1] as Bar).start);
  const lastDay = lastBarDay < to ? lastBarDay : to;
  const sessions = firstDay <= lastDay ? tradingDays(firstDay, lastDay) : [];
  const sessionSet = new Set(sessions);
  const iso = (t: number | string) => (typeof t === 'number' ? new Date(t).toISOString() : t);
  const push = (
    kind: IntradayIssueKind,
    at: number | string,
    day: string,
    span: readonly [number | string, number | string],
    bar?: Bar,
  ) =>
    issues.push({
      symbol,
      kind,
      at: iso(at),
      day,
      from: iso(span[0]),
      until: iso(span[1]),
      ...(bar
        ? {
            observed: {
              start: iso(bar.start),
              end: iso(bar.end),
              ...(bar.partsMissing ? { partsMissing: bar.partsMissing } : {}),
            },
          }
        : {}),
    });
  // Bars on a day the exchange did not open, or past the run's last day checked.
  for (const [day, list] of byDay) {
    if (sessionSet.has(day) || day > lastDay) continue;
    if (regularSession(day)) continue;
    for (const b of list) push('unexpected', b.start, day, [b.start, b.end], b);
  }
  for (const day of sessions) {
    const slots = expectedSlots(day, interval);
    const list = byDay.get(day);
    if (!list || list.length === 0) {
      const s = regularSession(day);
      if (s) push('missing_session', s.open, day, [s.open, s.close]);
      continue;
    }
    const filled = new Set<number>();
    const seen = new Set<number>();
    for (const b of list) {
      const start = Date.parse(b.start);
      const end = Date.parse(b.end);
      const slot = slotOf(slots, start);
      const bounds = slot >= 0 ? (slots[slot] as [number, number]) : undefined;
      if (seen.has(start)) {
        push('duplicate', start, day, bounds ?? [start, end], b);
        continue;
      }
      seen.add(start);
      const inside = bounds !== undefined && end <= bounds[1] && end > start;
      if (!bounds || !inside) {
        push('unexpected', start, day, [start, end], b);
        continue;
      }
      // The expected slot, not the received bar, is what a position held
      // through it relies on: a bar missing its first half still stands for
      // the whole slot.
      // N1002: a joined bar with the slot's times but fewer parts than the slot holds.
      if (start !== bounds[0] || end !== bounds[1] || (b.partsMissing ?? 0) > 0)
        push('incomplete', start, day, bounds, b);
      if (b.volume.isZero()) push('stale', start, day, bounds, b);
      filled.add(slot);
    }
    slots.forEach((bounds, i) => {
      if (!filled.has(i)) push('missing_bar', bounds[0], day, bounds);
    });
  }
  issues.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  return { issues, sessions };
}

/** The slot a start falls in (slots are sorted and back to back), or -1. */
function slotOf(slots: readonly [number, number][], t: number): number {
  let lo = 0;
  let hi = slots.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, z] = slots[mid] as [number, number];
    if (t < a) hi = mid - 1;
    else if (t >= z) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** A trade's stock: the first leg's, the one its stops and exits watch. */
const tradeInstrument = (t: BacktestTrade) => t.legs[0]?.instrumentId;

export function intradayQuality(
  interval: BarInterval,
  series: readonly IntradaySeries[],
  to: string,
  trades: readonly BacktestTrade[] = [],
  runEnd?: string,
): IntradayQuality {
  const counts = zero();
  const perSymbol: ({ symbol: string; first: string } & IntradayCounts)[] = [];
  const all: IntradayIssue[] = [];
  const byInstrument = new Map<string, IntradayIssue[]>();
  const days = new Set<string>();
  let expectedBars = 0;
  for (const s of series) {
    const { issues, sessions } = seriesIssues(s, interval, to);
    for (const d of sessions) {
      days.add(d);
      expectedBars += expectedSlots(d, interval).length;
    }
    if (issues.length === 0) continue;
    const c = zero();
    for (const i of issues) {
      c[i.kind]++;
      counts[i.kind]++;
    }
    perSymbol.push({ symbol: s.symbol, first: (issues[0] as IntradayIssue).at, ...c });
    all.push(...issues);
    // Two series of one stock (say, raw and adjusted) both speak for its positions.
    byInstrument.set(s.instrumentId, [...(byInstrument.get(s.instrumentId) ?? []), ...issues]);
  }
  perSymbol.sort((a, b) => total(b) - total(a) || a.symbol.localeCompare(b.symbol));
  all.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : x.symbol.localeCompare(y.symbol)));

  const sorted = [...days].sort();
  const earlyDays = sorted.filter((d) => regularSession(d)?.earlyClose);
  const dstChanges: string[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = openOffset(sorted[i - 1] as string);
    const b = openOffset(sorted[i] as string);
    if (a !== undefined && b !== undefined && a !== b) dstChanges.push(sorted[i] as string);
  }

  const end = runEnd ?? regularSession(to)?.close ?? `${to}T23:59:59.999Z`;
  const affected: IntradayAffectedTrade[] = [];
  for (const t of trades) {
    if (t.status === 'aborted' || !t.entryTime) continue;
    const id = tradeInstrument(t);
    const issues = id ? byInstrument.get(id) : undefined;
    if (!issues) continue;
    const from = Date.parse(t.entryTime);
    const until = Date.parse(t.exitTime ?? end);
    // A finding touches the position when its span ends after the entry and starts before the exit.
    const hit = issues.filter(
      (i) => Date.parse(i.from as string) < until && Date.parse(i.until as string) > from,
    );
    if (hit.length === 0) continue;
    affected.push({
      cycle: t.cycle,
      symbol: t.legs[0]?.symbol ?? (hit[0] as IntradayIssue).symbol,
      entryTime: t.entryTime,
      exitTime: t.exitTime,
      issues: hit.length,
      kinds: INTRADAY_ISSUE_KINDS.filter((k) => hit.some((i) => i.kind === k)),
      first: (hit[0] as IntradayIssue).at,
    });
  }
  affected.sort((a, b) => a.cycle - b.cycle || a.symbol.localeCompare(b.symbol));

  return {
    interval,
    alignment: ALIGNMENT_WORDS[interval] ?? interval,
    seriesChecked: series.length,
    sessionsChecked: days.size,
    expectedBars,
    earlyCloses: { sessions: earlyDays.length, days: earlyDays.slice(0, 20) },
    dstChanges,
    counts,
    bySymbol: perSymbol.slice(0, BY_SYMBOL_MAX),
    moreSymbols: Math.max(0, perSymbol.length - BY_SYMBOL_MAX),
    examples: all.slice(0, EXAMPLES_MAX),
    affectedTrades: affected.slice(0, TRADES_MAX),
    affectedTradeCount: affected.length,
  };
}
