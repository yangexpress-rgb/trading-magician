import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { LabSymbolBarsAnswer } from '@tm/db';
import { LAB_INTRADAY_SYMBOLS_MAX } from '@tm/db';
import { regularSession, tradingDays } from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { LAB_GROUP } from './lab';
import { tickerOn, type IntradayBar } from './lab-premarket';

/**
 * One-minute SIP bars of S&P 500 members for the volume-profile levels study
 * (spec v1.1, owner 2026-12-22). Stage 0 and the first test read 2016 to
 * 2019 only: a day on or after VP_SEALED_FROM is refused here, whatever the
 * caller asks (amendment B2: 2020 to 2024 is fetched only if the first test
 * passes, and that needs a new version of this file; 2025 on stays sealed).
 *
 * Each trading day is one gzip CSV of raw (unadjusted) bars from 04:00 to the
 * close, New York time, for every member of the day or of the next
 * VP_LOOKAHEAD_SESSIONS sessions (they need this day as their prior session
 * or for u's 20 sessions), by the ticker each traded under that day. A JSON
 * manifest beside it carries the symbols asked, row count, the session's
 * close minute and the file's sha256; the manifest is written last, so a day
 * without one is fetched again (resumable). Files stay on this computer, in
 * a folder the owner keeps out of any cloud sync or backup (amendment E2).
 */

export const VP_FETCH_FROM = '2016-01-04';
/** No day on or after this is fetched (spec v1.1 B2). */
export const VP_SEALED_FROM = '2020-01-01';
export const VP_FETCH_TO = '2019-12-31';
/** The prior session plus u's 20 sessions. */
export const VP_LOOKAHEAD_SESSIONS = 21;
/** Two requests a batch keep answers near the pre-market lane's size. */
export const VP_WINDOWS = [
  { part: 'pre', from: '04:00', to: '09:30' },
  { part: 'rth', from: '09:30', to: '16:00' },
] as const;

export const VP_CSV_HEADER = 'symbol,ticker,minute,o,h,l,c,v,vw,n';

export interface MinuteBar extends IntradayBar {
  n?: number;
}

export interface VpManifest {
  day: string;
  /** Minutes after New York midnight of the regular session's open and close. */
  openMinute: number;
  closeMinute: number;
  symbols: { symbol: string; ticker: string; rows: number }[];
  rows: number;
  sha256: string;
  file: string;
  fetchedAt: string;
}

/** Refuses any day the stage may not read. */
export function assertUnsealed(day: string): void {
  if (day >= VP_SEALED_FROM)
    throw new Error(
      `${day} is sealed: the volume-profile study fetches only days before ${VP_SEALED_FROM}`,
    );
}

/** Minutes after New York midnight of a bar's start, from the session's open instant. */
export function nyMinute(day: string, t: string): number {
  const session = regularSession(day);
  if (!session) throw new Error(`${day} is not a trading day`);
  return 570 + Math.round((Date.parse(t) - Date.parse(session.open)) / 60_000);
}

export function sessionMinutes(day: string): { openMinute: number; closeMinute: number } {
  const session = regularSession(day);
  if (!session) throw new Error(`${day} is not a trading day`);
  return {
    openMinute: 570,
    closeMinute: 570 + Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000),
  };
}

/**
 * Symbols a day's file must hold: members of the S&P 500 on that day or on
 * any of the next `lookahead` sessions (pure; `periods` from lab.membership).
 */
export function symbolsForDay(
  day: string,
  horizonEnd: string,
  periods: readonly { symbol: string; from: string; to: string | null }[],
): string[] {
  const out = new Set<string>();
  for (const p of periods)
    if (p.from <= horizonEnd && (p.to === null || p.to > day)) out.add(p.symbol);
  return [...out].sort();
}

const num = (x: number | undefined): string =>
  x === undefined || !Number.isFinite(x) ? '' : String(x);

/** CSV lines of one symbol's bars, sorted by minute, bars outside 04:00..close dropped. */
export function csvLines(
  day: string,
  symbol: string,
  ticker: string,
  bars: readonly MinuteBar[],
  closeMinute: number,
): string[] {
  const rows = bars
    .map((b) => ({ b, m: nyMinute(day, b.t) }))
    .filter(({ m }) => m >= 240 && m < closeMinute)
    .sort((a, b) => a.m - b.m);
  const seen = new Set<number>();
  const lines: string[] = [];
  for (const { b, m } of rows) {
    if (seen.has(m)) continue; // two windows never overlap; keep the first if they do
    seen.add(m);
    lines.push([symbol, ticker, m, b.o, b.h, b.l, b.c, b.v, num(b.vw), num(b.n)].join(','));
  }
  return lines;
}

export type AskMinuteBars = (request: {
  symbols: string[];
  start: string;
  end: string;
  adjustment: 'raw';
  timeframe: '1Min';
  from: string;
  to: string;
}) => Promise<LabSymbolBarsAnswer>;

export function dayPaths(dir: string, day: string): { csv: string; manifest: string } {
  const year = day.slice(0, 4);
  return { csv: join(dir, year, `${day}.csv.gz`), manifest: join(dir, year, `${day}.json`) };
}

/** Fetches one day's file and manifest. */
export async function fetchMinuteDay(
  dir: string,
  ask: AskMinuteBars,
  day: string,
  symbols: readonly string[],
  now: () => Date = () => new Date(),
): Promise<VpManifest> {
  assertUnsealed(day);
  const { openMinute, closeMinute } = sessionMinutes(day);
  const members = symbols.map((symbol) => ({ symbol, ticker: tickerOn(symbol, day) }));
  const lines: string[] = [VP_CSV_HEADER];
  const counts: VpManifest['symbols'] = [];
  for (let i = 0; i < members.length; i += LAB_INTRADAY_SYMBOLS_MAX) {
    const batch = members.slice(i, i + LAB_INTRADAY_SYMBOLS_MAX);
    const tickers = [...new Set(batch.map((m) => m.ticker))];
    const got = new Map<string, MinuteBar[]>();
    for (const w of VP_WINDOWS) {
      const answer = await ask({
        symbols: tickers,
        start: day,
        end: day,
        adjustment: 'raw',
        timeframe: '1Min',
        from: w.from,
        to: w.to,
      });
      for (const t of tickers)
        got.set(t, [...(got.get(t) ?? []), ...(JSON.parse(answer.bars[t] ?? '[]') as MinuteBar[])]);
    }
    for (const m of batch) {
      const rows = csvLines(day, m.symbol, m.ticker, got.get(m.ticker) ?? [], closeMinute);
      lines.push(...rows);
      counts.push({ symbol: m.symbol, ticker: m.ticker, rows: rows.length });
    }
  }
  const body = gzipSync(Buffer.from(`${lines.join('\n')}\n`));
  const paths = dayPaths(dir, day);
  await mkdir(join(dir, day.slice(0, 4)), { recursive: true });
  await writeFile(`${paths.csv}.part`, body);
  await rename(`${paths.csv}.part`, paths.csv);
  const manifest: VpManifest = {
    day,
    openMinute,
    closeMinute,
    symbols: counts,
    rows: lines.length - 1,
    sha256: createHash('sha256').update(body).digest('hex'),
    file: `${day}.csv.gz`,
    fetchedAt: now().toISOString(),
  };
  await writeFile(`${paths.manifest}.part`, `${JSON.stringify(manifest, null, 1)}\n`);
  await rename(`${paths.manifest}.part`, paths.manifest);
  return manifest;
}

/** Paths a cloud-synced folder lives under; the store refuses them (amendment E2). */
const CLOUD_SYNCED = /(iCloud|Mobile Documents|CloudStorage|Google Drive|Dropbox|OneDrive|Box)/i;

export function assertLocalFolder(dir: string): void {
  if (CLOUD_SYNCED.test(dir))
    throw new Error(`${dir} looks cloud-synced; keep the minute store in a local folder`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Is a stored day complete (manifest present and the file's sha256 matches)? */
export async function dayStored(dir: string, day: string): Promise<boolean> {
  const paths = dayPaths(dir, day);
  if (!(await exists(paths.manifest)) || !(await exists(paths.csv))) return false;
  const manifest = JSON.parse(await readFile(paths.manifest, 'utf8')) as VpManifest;
  const sha = createHash('sha256')
    .update(await readFile(paths.csv))
    .digest('hex');
  return sha === manifest.sha256;
}

/**
 * Fetches every trading day from `from` to `to` not yet stored, `concurrency`
 * days at a time. Days on or after VP_SEALED_FROM are refused before anything is asked.
 */
export async function fetchMinutes(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'ask'>,
  options: {
    dir: string;
    from?: string;
    to?: string;
    concurrency?: number;
    log?: (line: string) => void;
  },
): Promise<number> {
  assertLocalFolder(options.dir);
  const from = options.from ?? VP_FETCH_FROM;
  const to = options.to ?? VP_FETCH_TO;
  assertUnsealed(to);
  assertUnsealed(from);
  const periods = (
    await sql<{ symbol: string; from: string; to: string | null }[]>`
      select symbol, from_date::text as from, to_date::text as to
        from lab.membership where group_id = ${LAB_GROUP}`
  ).map((r) => ({ symbol: r.symbol, from: r.from, to: r.to }));
  const all = tradingDays(from, VP_FETCH_TO);
  const days = all.filter((d) => d <= to);
  const todo: string[] = [];
  for (const d of days) if (!(await dayStored(options.dir, d))) todo.push(d);
  options.log?.(`${days.length - todo.length} of ${days.length} day(s) already stored`);
  const ask: AskMinuteBars = (request) =>
    cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request);
  let next = 0;
  let stored = 0;
  const worker = async () => {
    for (;;) {
      const day = todo[next++];
      if (day === undefined) return;
      const k = all.indexOf(day);
      const horizonEnd = all[Math.min(all.length - 1, k + VP_LOOKAHEAD_SESSIONS)] ?? day;
      const m = await fetchMinuteDay(
        options.dir,
        ask,
        day,
        symbolsForDay(day, horizonEnd, periods),
      );
      stored += 1;
      const empty = m.symbols.filter((s) => s.rows === 0).length;
      options.log?.(
        `${day}: ${m.rows} bars, ${m.symbols.length} symbols (${empty} without bars) (${stored}/${todo.length})`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
  return stored;
}
