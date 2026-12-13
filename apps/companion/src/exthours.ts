import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isTradingDay, nextTradingDay } from '@tm/domain';
import { CompanionApiError } from './api';
import { EXTHOURS_DAYS } from './exthours-days';
import { runProcess, TRAINER_DIR } from './python';
import {
  askPage,
  fetchWindow,
  nyOffsetMinutes,
  pool,
  type SipPages,
  type Stratum,
  trackbDir,
  type Window,
} from './trackb';

/**
 * The extended-hours entry study (brief v0.1, N655, ADR 0177). For each study day T it needs
 * only two windows of SIP trades and quotes: T's after-hours around 16:30 and T+1's morning
 * through 10:00. Track B's whole days were deleted from the Mac on 2026-12-13, so (Yong's choice,
 * the same day) the study fetches just those windows, through Track B's paced `trackb_sip`
 * requests, and keeps them in its own folder:
 *
 *   afternoon  T    16:00–17:16 ET  (B: 16:30 + 15-minute fill window + 30-minute markout + a minute)
 *   morning    T+1  04:00–10:46 ET  (C 09:00, A 09:30, D 10:00 + the same windows)
 *
 * plus the symbol's daily bars (T−1 and T closes for the signal-like day, T+1's open for the
 * tie-out). The study days, strata and VIX closes are `EXTHOURS_DAYS` (Track B's S1 appendix).
 */

export type Part = 'afternoon' | 'morning';

export const exthoursDir = (home: string) => join(trackbDir(home), 'exthours');
export const partDir = (home: string, symbol: string) => join(exthoursDir(home), 'data', symbol);
const rawDir = (home: string, symbol: string, day: string, part: Part) =>
  join(exthoursDir(home), 'raw', symbol, `${day}.${part}`);
const manifestPath = (home: string, symbol: string, day: string, part: Part) =>
  join(partDir(home, symbol), `${day}.${part}.manifest.json`);
export const pairsPath = (home: string, symbol: string) =>
  join(exthoursDir(home), `pairs-${symbol}.json`);
export const barsPath = (home: string, symbol: string) =>
  join(exthoursDir(home), `bars-${symbol}.json`);

/** Page requests open at once, under the 16 a companion may hold (N706). */
export const EXTHOURS_OPEN_PAGES = 12;
/** Windows one part is cut into at most, fetched side by side. */
const WINDOWS_PER_PART = 4;

/** The trading day before `date`. */
export function previousTradingDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() - 1);
  while (!isTradingDay(d.toISOString().slice(0, 10)));
  return d.toISOString().slice(0, 10);
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const justBefore = (ms: number) => `${new Date(ms - 1000).toISOString().slice(0, 19)}.999999999Z`;

/** A part's windows: quotes cut where they are densest, trades in one window. */
export function partWindows(
  day: string,
  part: Part,
): { windows: Window[]; start: string; end: string } {
  const midnight = Date.parse(`${day}T00:00:00Z`) - nyOffsetMinutes(day) * 60_000;
  const at = (h: number, m = 0) => midnight + (h * 60 + m) * 60_000;
  const cuts = (points: number[]) =>
    points
      .slice(0, -1)
      .map((p, i) => ({ start: iso(p), end: justBefore(points[i + 1] as number) }));
  const quotePoints =
    part === 'morning'
      ? [at(4), at(9, 30), at(9, 50), at(10, 10), at(10, 46)]
      : [at(16), at(16, 30), at(17, 16)];
  const first = quotePoints[0] as number;
  const last = quotePoints.at(-1) as number;
  return {
    windows: [
      ...cuts(quotePoints).map((c, index) => ({ stream: 'quotes' as const, index, ...c })),
      ...cuts([first, last]).map((c, index) => ({ stream: 'trades' as const, index, ...c })),
    ],
    start: iso(first),
    end: justBefore(last),
  };
}

async function manifestStatus(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  try {
    return (JSON.parse(await readFile(path, 'utf8')) as { status?: string }).status ?? null;
  } catch {
    return null;
  }
}

export interface Pair {
  T: string;
  prev: string;
  next: string;
  stratum: Stratum;
  vix: number;
  /** T's after-hours window is stored and passed its checks. */
  afternoon: boolean;
  /** T+1's morning window is stored and passed its checks. */
  morning: boolean;
}

/** The study days with T−1, T+1 and what is stored for each. */
export async function studyPairs(home: string, symbol: string): Promise<Pair[]> {
  const pairs: Pair[] = [];
  for (const d of EXTHOURS_DAYS) {
    const next = nextTradingDay(d.day);
    pairs.push({
      T: d.day,
      prev: previousTradingDay(d.day),
      next,
      stratum: d.stratum,
      vix: d.vix,
      afternoon: (await manifestStatus(manifestPath(home, symbol, d.day, 'afternoon'))) === 'ok',
      morning: (await manifestStatus(manifestPath(home, symbol, next, 'morning'))) === 'ok',
    });
  }
  return pairs.sort((a, b) => a.T.localeCompare(b.T));
}

/** The parts still to fetch: each study day's afternoon and each next day's morning, once. */
export function partsToFetch(pairs: Pair[]): { day: string; part: Part }[] {
  const out = new Map<string, { day: string; part: Part }>();
  for (const p of pairs) {
    if (!p.afternoon) out.set(`${p.T}.afternoon`, { day: p.T, part: 'afternoon' });
    if (!p.morning) out.set(`${p.next}.morning`, { day: p.next, part: 'morning' });
  }
  return [...out.values()].sort((a, b) =>
    a.day === b.day ? a.part.localeCompare(b.part) : a.day.localeCompare(b.day),
  );
}

/** Fetches one part (never spliced: a failed part is fetched again from the start). */
export async function fetchPart(options: {
  home: string;
  cloud: SipPages;
  python: string;
  symbol: string;
  day: string;
  part: Part;
  log: (line: string) => void;
}): Promise<{ status: 'ok' | 'error'; error?: string }> {
  const { home, cloud, symbol, day, part, log } = options;
  const dir = rawDir(home, symbol, day, part);
  const { windows, start, end } = partWindows(day, part);
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const began = Date.now();
    try {
      const fetched = await pool(windows, WINDOWS_PER_PART, (w) =>
        fetchWindow(cloud, symbol, w, join(dir, `${w.stream}-${w.index}.ndjson`), log),
      );
      const fetch = {
        seconds: Math.round((Date.now() - began) / 1000),
        pages: fetched.reduce((a, f) => a + f.pages, 0),
        attempt,
      };
      await mkdir(partDir(home, symbol), { recursive: true });
      const r = await runProcess(
        options.python,
        [
          '-m',
          'trackb.exthours_window',
          '--symbol',
          symbol,
          '--day',
          day,
          '--part',
          part,
          '--raw',
          dir,
          '--out',
          partDir(home, symbol),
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
      if (r.code === 0) return { status: 'ok' };
      lastError = r.tail.at(-1) ?? 'problem';
      log(`${symbol} ${day} ${part}: attempt ${attempt} stored with problems: ${lastError}`);
    } catch (error) {
      if (error instanceof CompanionApiError && error.final) throw error;
      lastError = error instanceof Error ? error.message : String(error);
      log(`${symbol} ${day} ${part}: attempt ${attempt} failed: ${lastError}`);
    }
  }
  await rm(dir, { recursive: true, force: true });
  return { status: 'error', error: lastError };
}

/** The study's daily bars: one page covers the whole window. */
export async function fetchBars(
  cloud: SipPages,
  symbol: string,
  log: (line: string) => void,
): Promise<unknown[]> {
  const days = EXTHOURS_DAYS.map((d) => d.day).sort();
  const from = previousTradingDay(days[0] as string);
  const to = nextTradingDay(days.at(-1) as string);
  const r = await askPage(
    cloud,
    { symbol, stream: 'bars', start: `${from}T00:00:00Z`, end: `${to}T23:59:59Z` },
    log,
  );
  return JSON.parse(r.rows) as unknown[];
}

/**
 * Fetches what a symbol still lacks (parts and bars), several parts at once, and writes the
 * pairs file. Resumable: a stored part with an ok manifest is skipped, and a failed part leaves
 * no manifest, so the next run fetches it again. A run stops after `maxFailures` failed parts in
 * a row (an outage), so parts are not burned while a service is down.
 */
export async function runFetch(options: {
  home: string;
  cloud: SipPages;
  python: string;
  symbol: string;
  openPages: number;
  maxFailures?: number;
  log: (line: string) => void;
}): Promise<{ fetched: number; failed: string[]; stopped: boolean }> {
  const { home, symbol, log } = options;
  await mkdir(exthoursDir(home), { recursive: true });
  const todo = partsToFetch(await studyPairs(home, symbol));
  const lanes = Math.max(1, Math.floor(options.openPages / WINDOWS_PER_PART));
  log(`${symbol}: ${todo.length} windows to fetch, ${lanes} at a time`);
  const runs = join(exthoursDir(home), 'runs.jsonl');
  await appendFile(
    runs,
    `${JSON.stringify({ symbol, event: 'start', at: new Date().toISOString(), todo: todo.length })}\n`,
  );
  const failed: string[] = [];
  let fetched = 0;
  let inARow = 0;
  let stopped = false;
  const maxFailures = options.maxFailures ?? 3;
  await pool(todo, lanes, async ({ day, part }) => {
    if (stopped) return;
    const r = await fetchPart({ ...options, day, part });
    log(`${symbol} ${day} ${part}: ${r.status}${r.error ? ` ${r.error}` : ''}`);
    if (r.status === 'ok') {
      fetched++;
      inARow = 0;
    } else {
      failed.push(`${day}.${part}`);
      if (++inARow >= maxFailures) {
        stopped = true;
        log(
          `${symbol}: ${inARow} failures in a row; stopping (run again once the service is back)`,
        );
      }
    }
  });
  if (!stopped)
    await writeFile(
      barsPath(home, symbol),
      JSON.stringify(await fetchBars(options.cloud, symbol, log)),
    );
  await writePairs(home, symbol);
  await appendFile(
    runs,
    `${JSON.stringify({ symbol, event: 'end', at: new Date().toISOString(), fetched, failed, stopped })}\n`,
  );
  return { fetched, failed, stopped };
}

/** Writes pairs-<SYM>.json as the store stands (the Python run reads it). */
export async function writePairs(home: string, symbol: string): Promise<Pair[]> {
  const pairs = await studyPairs(home, symbol);
  await mkdir(exthoursDir(home), { recursive: true });
  await writeFile(
    pairsPath(home, symbol),
    JSON.stringify({ symbol, madeAt: new Date().toISOString(), pairs }, null, 2),
  );
  return pairs;
}
