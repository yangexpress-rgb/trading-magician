import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isTradingDay, nextTradingDay } from '@tm/domain';
import { CompanionApiError } from './api';
import { runProcess, TRAINER_DIR } from './python';
import {
  askPage,
  dataDir,
  fetchWindow,
  nyOffsetMinutes,
  pool,
  type SipPages,
  STRATA,
  type Stratum,
  trackbDir,
  TRACKB_LEAD,
  TRACKB_POOL_FROM,
  type Window,
} from './trackb';

/**
 * The extended-hours entry study (brief v0.1, N655, ADR 0177). It reuses Track B's
 * store: a study day T is a Track B study day, and its four variants need T's
 * after-hours (stored) and T+1's morning. The Track B sample is not
 * consecutive, so T+1 is often not stored; this fetches only T+1 from 04:00 to
 * 10:46 ET (10:00 + 15-minute fill window + 30-minute markout, and a minute's
 * margin) through the same paced data requests as Track B, and the daily bars
 * the study needs (T-1 and T closes for the signal-like day, T+1's open for the
 * tie-out). It never fetches while Track B's QQQ ingest is unfinished
 * (Yong, 2026-12-08: QQQ first), unless asked with --now.
 */

export const exthoursDir = (home: string) => join(trackbDir(home), 'exthours');
const morningDir = (home: string, symbol: string) => join(exthoursDir(home), 'data', symbol);
const rawDir = (home: string, symbol: string, day: string) =>
  join(exthoursDir(home), 'raw', symbol, day);
export const pairsPath = (home: string, symbol: string) =>
  join(exthoursDir(home), `pairs-${symbol}.json`);
export const barsPath = (home: string, symbol: string) =>
  join(exthoursDir(home), `bars-${symbol}.json`);

/** The trading day before `date`. */
export function previousTradingDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() - 1);
  while (!isTradingDay(d.toISOString().slice(0, 10)));
  return d.toISOString().slice(0, 10);
}

export type NextSource = 'stored' | 'morning' | null;

export interface Pair {
  T: string;
  prev: string;
  next: string;
  stratum: Stratum;
  /** Where T+1's morning is: a stored, tied-out Track B day, a fetched morning, or nowhere yet. */
  source: NextSource;
}

async function manifestStatus(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  try {
    return (JSON.parse(await readFile(path, 'utf8')) as { status?: string }).status ?? null;
  } catch {
    return null;
  }
}

/** Where T+1 is stored: a tied-out whole day first, else a fetched morning. */
export async function nextSource(home: string, symbol: string, day: string): Promise<NextSource> {
  if ((await manifestStatus(join(dataDir(home, symbol), `${day}.manifest.json`))) === 'ok')
    return 'stored';
  if (
    (await manifestStatus(join(morningDir(home, symbol), `${day}.morning.manifest.json`))) === 'ok'
  )
    return 'morning';
  return null;
}

/** The study days: Track B's final days for the symbol (selected-<SYM>.json), each with T-1 and T+1. */
export async function studyPairs(home: string, symbol: string): Promise<Pair[]> {
  const file = join(trackbDir(home), `selected-${symbol}.json`);
  if (!existsSync(file))
    throw new Error(
      `No selected-${symbol}.json: Track B's ${symbol} S1 report has not run, so its study days are not final.`,
    );
  const chosen = JSON.parse(await readFile(file, 'utf8')) as Record<Stratum, string[]>;
  const pairs: Pair[] = [];
  for (const stratum of STRATA)
    for (const T of chosen[stratum] ?? []) {
      const next = nextTradingDay(T);
      pairs.push({
        T,
        prev: previousTradingDay(T),
        next,
        stratum,
        source: await nextSource(home, symbol, next),
      });
    }
  return pairs.sort((a, b) => a.T.localeCompare(b.T));
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const justBefore = (ms: number) => `${new Date(ms - 1000).toISOString().slice(0, 19)}.999999999Z`;

/** T+1's morning, 04:00 to 10:46 ET: quotes in three windows (the first hour after the open is most of them), trades in one. */
export function morningWindows(day: string): { windows: Window[]; start: string; end: string } {
  const midnight = Date.parse(`${day}T00:00:00Z`) - nyOffsetMinutes(day) * 60_000;
  const at = (h: number, m = 0) => midnight + (h * 60 + m) * 60_000;
  const cuts = (points: number[]) =>
    points
      .slice(0, -1)
      .map((p, i) => ({ start: iso(p), end: justBefore(points[i + 1] as number) }));
  const quoteCuts = cuts([at(4), at(9, 30), at(10), at(10, 46)]);
  const tradeCuts = cuts([at(4), at(10, 46)]);
  return {
    windows: [
      ...quoteCuts.map((c, index) => ({ stream: 'quotes' as const, index, ...c })),
      ...tradeCuts.map((c, index) => ({ stream: 'trades' as const, index, ...c })),
    ],
    start: iso(at(4)),
    end: justBefore(at(10, 46)),
  };
}

/** True when Track B's QQQ ingest has finished: its S1 report wrote selected-QQQ.json. */
export const qqqFinished = (home: string) => existsSync(join(trackbDir(home), 'selected-QQQ.json'));

/** Fetches one T+1 morning (never spliced: a failed morning is fetched again from the start). */
export async function fetchMorning(options: {
  home: string;
  cloud: SipPages;
  python: string;
  symbol: string;
  day: string;
  concurrency: number;
  log: (line: string) => void;
}): Promise<{ day: string; status: 'ok' | 'problem' | 'error'; error?: string }> {
  const { home, cloud, symbol, day, log } = options;
  const dir = rawDir(home, symbol, day);
  const { windows, start, end } = morningWindows(day);
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const began = Date.now();
    try {
      const fetched = await pool(windows, options.concurrency, (w) =>
        fetchWindow(cloud, symbol, w, join(dir, `${w.stream}-${w.index}.ndjson`), log),
      );
      const fetch = {
        seconds: Math.round((Date.now() - began) / 1000),
        pages: fetched.reduce((a, f) => a + f.pages, 0),
        attempt,
      };
      await mkdir(morningDir(home, symbol), { recursive: true });
      const r = await runProcess(
        options.python,
        [
          '-m',
          'trackb.exthours_morning',
          '--symbol',
          symbol,
          '--day',
          day,
          '--raw',
          dir,
          '--out',
          morningDir(home, symbol),
          '--start',
          start,
          '--end',
          end,
          '--fetch',
          JSON.stringify(fetch),
        ],
        { cwd: TRAINER_DIR, env: { PATH: process.env.PATH, HOME: process.env.HOME }, log },
      );
      if (r.code !== 0 && r.code !== 3)
        throw new Error(r.tail.at(-1) ?? `converter exit ${r.code}`);
      await rm(dir, { recursive: true, force: true });
      if (r.code === 0) return { day, status: 'ok' };
      lastError = r.tail.at(-1) ?? 'problem';
      log(`${symbol} ${day}: attempt ${attempt} stored with problems: ${lastError}`);
    } catch (error) {
      if (error instanceof CompanionApiError && error.final) throw error;
      lastError = error instanceof Error ? error.message : String(error);
      log(`${symbol} ${day}: attempt ${attempt} failed: ${lastError}`);
    }
  }
  await rm(dir, { recursive: true, force: true });
  return { day, status: 'error', error: lastError };
}

/** The study's daily bars: one page covers the whole window. */
export async function fetchBars(
  cloud: SipPages,
  symbol: string,
  to: string,
  log: (line: string) => void,
): Promise<unknown[]> {
  const from = previousTradingDay(TRACKB_POOL_FROM);
  const end = nextTradingDay(to);
  const r = await askPage(
    cloud,
    { symbol, stream: 'bars', start: `${from}T00:00:00Z`, end: `${end}T23:59:59Z` },
    log,
  );
  return JSON.parse(r.rows) as unknown[];
}

/** Writes the pairs file for a symbol and fetches what it still lacks: T+1 mornings and the bars. */
export async function runMornings(options: {
  home: string;
  cloud: SipPages;
  python: string;
  symbol: string;
  concurrency: number;
  now: boolean;
  log: (line: string) => void;
}): Promise<{ fetched: number; failed: string[] }> {
  const { home, symbol, log } = options;
  if (!options.now && !qqqFinished(home))
    throw new Error(
      "Track B's QQQ ingest has not finished (no selected-QQQ.json). Yong chose QQQ first; pass --now to override.",
    );
  await mkdir(exthoursDir(home), { recursive: true });
  const pairs = await studyPairs(home, symbol);
  const missing = [...new Set(pairs.filter((p) => p.source === null).map((p) => p.next))].sort();
  log(`${symbol}: ${pairs.length} study days; ${missing.length} next-day mornings to fetch`);
  const runs = join(exthoursDir(home), 'runs.jsonl');
  await appendFile(
    runs,
    `${JSON.stringify({ symbol, event: 'start', at: new Date().toISOString(), missing: missing.length })}\n`,
  );
  const failed: string[] = [];
  let fetched = 0;
  for (const day of missing) {
    const r = await fetchMorning({ ...options, day });
    log(`${symbol} ${day} morning: ${r.status}${r.error ? ` ${r.error}` : ''}`);
    if (r.status === 'ok') fetched++;
    else failed.push(day);
  }
  const last = pairs.at(-1)?.T ?? TRACKB_POOL_FROM;
  await writeFile(
    barsPath(home, symbol),
    JSON.stringify(await fetchBars(options.cloud, symbol, last, log)),
  );
  await writePairs(home, symbol);
  await appendFile(
    runs,
    `${JSON.stringify({ symbol, event: 'end', at: new Date().toISOString(), fetched, failed })}\n`,
  );
  return { fetched, failed };
}

/** Writes pairs-<SYM>.json as the store stands (the Python run reads it). */
export async function writePairs(home: string, symbol: string): Promise<Pair[]> {
  const pairs = await studyPairs(home, symbol);
  await mkdir(exthoursDir(home), { recursive: true });
  await writeFile(
    pairsPath(home, symbol),
    JSON.stringify({ symbol, lead: TRACKB_LEAD, madeAt: new Date().toISOString(), pairs }, null, 2),
  );
  return pairs;
}
