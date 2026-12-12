import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TrackbSipAnswer } from '@tm/db';
import {
  CBOE_HISTORY_URL,
  cboeHistoryPath,
  isEarlyClose,
  isTradingDay,
  parseCboeHistory,
} from '@tm/domain';
import { CompanionApiError } from './api';
import type { CompanionClient } from './api';
import { runProcess, TRAINER_DIR } from './python';

/**
 * Track B, the intraday order-flow study (brief v0.2, N559, ADR 0153), S1:
 * pick the sample days (§3.1), fetch each day's consolidated (SIP) trades,
 * quotes and daily bar through the cloud's data requests (the admin's Alpaca
 * key never leaves the cloud), and hand each finished day to Python, which
 * writes the Parquet files and runs the §3.4 tie-out. Nothing here touches the
 * local research store or the cloud's data.
 */

export const TRACKB_POOL_FROM = '2025-11-03';
export const TRACKB_SEED = 20261203;
export const TRACKB_PER_STRATUM = 48;
export const TRACKB_CUT_PER_STRATUM = 32;
export const TRACKB_MONTH_CAP = 5;
export const TRACKB_CHECKPOINT_GB = 60;
export const TRACKB_PYARROW = '25.0.1';
export const STRATA = ['calm', 'normal', 'stressed'] as const;
export type Stratum = (typeof STRATA)[number];

export const trackbDir = (home: string) => join(home, 'trackb');
const planPath = (home: string) => join(trackbDir(home), 'plan.json');
const checkpointPath = (home: string) => join(trackbDir(home), 'checkpoint.json');
export const dataDir = (home: string, symbol: string) => join(trackbDir(home), 'data', symbol);
const rawDir = (home: string, symbol: string, day: string) =>
  join(trackbDir(home), 'raw', symbol, day);
const manifestPath = (home: string, symbol: string, day: string) =>
  join(dataDir(home, symbol), `${day}.manifest.json`);

/* ---------- §3.1 the sample ---------- */

export interface PoolDay {
  date: string;
  vix: number;
  stratum: Stratum;
}

export interface TrackbPlan {
  madeAt: string;
  seed: number;
  pool: { from: string; to: string; days: number; excludedEarlyCloses: string[]; noVix: string[] };
  vixSource: { url: string; sha256: string; file: string };
  /** VIX closes at the stratum edges: calm < calmBelow ≤ normal < stressedFrom ≤ stressed. */
  terciles: { calmMax: number; stressedMin: number };
  /** Per stratum, picks first (in pick order), then the reserves a failed day is replaced from. */
  order: Record<Stratum, string[]>;
  picked: Record<Stratum, string[]>;
  /** Per stratum, the monthly cap the picks keep: TRACKB_MONTH_CAP, or higher where topped up. */
  monthCap?: Record<Stratum, number>;
  byDate: Record<string, PoolDay>;
}

/** A small, fixed pseudo-random generator, so the sample can be drawn again exactly. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The last day of the most recent complete calendar month before `today`. */
export function poolEnd(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const end = new Date(Date.UTC(y, m - 1, 0));
  return end.toISOString().slice(0, 10);
}

function addDay(d: string): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/**
 * The pool, its VIX terciles by rank, and per stratum a seeded shuffle picked
 * greedily with at most TRACKB_MONTH_CAP days a calendar month; the rest of
 * the shuffle, in order, are the reserves.
 */
export function drawSample(options: {
  vix: Map<string, number>;
  from: string;
  to: string;
  seed: number;
  perStratum: number;
  /** Where the cap leaves a stratum short, raise its cap one day at a time until it is full. */
  topUp?: boolean;
}): Omit<TrackbPlan, 'madeAt' | 'vixSource'> {
  const days: { date: string; vix: number }[] = [];
  const excludedEarlyCloses: string[] = [];
  const noVix: string[] = [];
  for (let d = options.from; d <= options.to; d = addDay(d)) {
    if (!isTradingDay(d)) continue;
    if (isEarlyClose(d)) {
      excludedEarlyCloses.push(d);
      continue;
    }
    const vix = options.vix.get(d);
    if (vix === undefined) noVix.push(d);
    else days.push({ date: d, vix });
  }
  const ranked = [...days].sort((a, b) => a.vix - b.vix || a.date.localeCompare(b.date));
  const n = ranked.length;
  const byDate: Record<string, PoolDay> = {};
  ranked.forEach((d, i) => {
    const stratum: Stratum = i < n / 3 ? 'calm' : i < (2 * n) / 3 ? 'normal' : 'stressed';
    byDate[d.date] = { ...d, stratum };
  });
  const calmMax = Math.max(
    ...ranked.filter((d) => byDate[d.date]?.stratum === 'calm').map((d) => d.vix),
  );
  const stressedMin = Math.min(
    ...ranked.filter((d) => byDate[d.date]?.stratum === 'stressed').map((d) => d.vix),
  );
  const rand = mulberry32(options.seed);
  const order = {} as Record<Stratum, string[]>;
  const picked = {} as Record<Stratum, string[]>;
  const monthCap = {} as Record<Stratum, number>;
  for (const s of STRATA) {
    const list = days.filter((d) => byDate[d.date]?.stratum === s).map((d) => d.date);
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [list[i], list[j]] = [list[j] as string, list[i] as string];
    }
    const months = new Map<string, number>();
    const first: string[] = [];
    const rest: string[] = [];
    for (const d of list) {
      const m = d.slice(0, 7);
      if (first.length < options.perStratum && (months.get(m) ?? 0) < TRACKB_MONTH_CAP) {
        first.push(d);
        months.set(m, (months.get(m) ?? 0) + 1);
      } else rest.push(d);
    }
    // Top up: the cap's picks stay, and later days in the shuffle fill the gap
    // under the smallest cap that does, so a topped-up plan holds the plain one.
    let cap = TRACKB_MONTH_CAP;
    while (options.topUp && first.length < options.perStratum && rest.length > 0) {
      cap++;
      for (let i = 0; i < rest.length && first.length < options.perStratum;) {
        const d = rest[i] as string;
        const m = d.slice(0, 7);
        if ((months.get(m) ?? 0) < cap) {
          first.push(d);
          months.set(m, (months.get(m) ?? 0) + 1);
          rest.splice(i, 1);
        } else i++;
      }
    }
    order[s] = [...first, ...rest];
    picked[s] = first;
    monthCap[s] = cap;
  }
  return {
    seed: options.seed,
    pool: { from: options.from, to: options.to, days: days.length, excludedEarlyCloses, noVix },
    terciles: { calmMax, stressedMin },
    order,
    picked,
    monthCap,
    byDate,
  };
}

export async function makePlan(
  home: string,
  today: string,
  force = false,
  topUp = false,
): Promise<TrackbPlan> {
  if (!force && existsSync(planPath(home)))
    return JSON.parse(await readFile(planPath(home), 'utf8')) as TrackbPlan;
  const url = `${CBOE_HISTORY_URL}${cboeHistoryPath('VIX')}`;
  const res = await fetch(url, {
    headers: { accept: 'text/csv,text/plain', 'user-agent': 'TradingMagician/1.0' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Cboe answered ${res.status} for the VIX history`);
  const csv = await res.text();
  const { days } = parseCboeHistory(csv);
  const vix = new Map(days.map((d) => [d.date, Number(d.close)]));
  await mkdir(trackbDir(home), { recursive: true });
  const file = join(trackbDir(home), `VIX_History-${today}.csv`);
  await writeFile(file, csv);
  const plan: TrackbPlan = {
    madeAt: new Date().toISOString(),
    vixSource: { url, sha256: createHash('sha256').update(csv).digest('hex'), file },
    ...drawSample({
      vix,
      from: TRACKB_POOL_FROM,
      to: poolEnd(today),
      seed: TRACKB_SEED,
      perStratum: TRACKB_PER_STRATUM,
      topUp,
    }),
  };
  await writeFile(planPath(home), JSON.stringify(plan, null, 2));
  return plan;
}

/* ---------- the day's windows ---------- */

/** New York's offset from UTC on a day, in minutes (−300 in winter, −240 in summer). */
export function nyOffsetMinutes(day: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(`${day}T12:00:00Z`));
  return (Number(parts.find((p) => p.type === 'hour')?.value) - 12) * 60;
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
/** One nanosecond before an instant, as RFC 3339 (Alpaca's start and end are both inclusive). */
const justBefore = (ms: number) => `${new Date(ms - 1000).toISOString().slice(0, 19)}.999999999Z`;

export interface Window {
  stream: 'trades' | 'quotes';
  index: number;
  start: string;
  end: string;
}

/**
 * The New York day cut into back-to-back windows that are fetched side by
 * side: quotes by the hour through the session (they are most of the data),
 * trades in two halves. Together they cover the day once, with no overlap.
 */
export function dayWindows(day: string): { windows: Window[]; start: string; end: string } {
  const midnight = Date.parse(`${day}T00:00:00Z`) - nyOffsetMinutes(day) * 60_000;
  const at = (h: number, m = 0) => midnight + (h * 60 + m) * 60_000;
  const cuts = (points: number[]) =>
    points
      .slice(0, -1)
      .map((p, i) => ({ start: iso(p), end: justBefore(points[i + 1] as number) }));
  const quoteCuts = cuts([
    at(0),
    at(9, 30),
    at(10, 30),
    at(11, 30),
    at(12, 30),
    at(13, 30),
    at(14, 30),
    at(15, 30),
    at(16),
    at(24),
  ]);
  const tradeCuts = cuts([at(0), at(12, 30), at(24)]);
  return {
    windows: [
      ...quoteCuts.map((c, index) => ({ stream: 'quotes' as const, index, ...c })),
      ...tradeCuts.map((c, index) => ({ stream: 'trades' as const, index, ...c })),
    ],
    start: iso(at(0)),
    end: justBefore(at(24)),
  };
}

/* ---------- fetching ---------- */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Calls to the cloud a minute, kept under an admin pairing's 1,200 so the
 * running companion keeps room (N706, ADR 0195; was 90 under a cap of 120).
 */
export const TRACKB_CALLS_PER_MINUTE = 1_000;
/** Day windows fetched side by side, under the 16 open study pages a companion may hold (N706). */
export const TRACKB_CONCURRENCY = 12;
/** The worker answers back-to-back while busy (N706), so the first look comes soon. */
const FIRST_LOOK_MS = 1_000;
const LOOK_EVERY_MS = 750;

/** Spaces calls so a minute never holds more than `perMinute` (a sliding window). */
export class CallPacer {
  private readonly times: number[] = [];
  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {}

  async take(): Promise<void> {
    for (;;) {
      const t = this.now();
      while (this.times.length && (this.times[0] as number) <= t - 60_000) this.times.shift();
      if (this.times.length < this.perMinute) {
        this.times.push(t);
        return;
      }
      await this.wait((this.times[0] as number) + 60_000 - t + 5);
    }
  }
}

/** The SIP pages, asked and read back through the companion's data requests. */
export interface SipPages {
  ask(request: Record<string, string>): Promise<TrackbSipAnswer>;
}

const isLimit = (e: unknown): e is CompanionApiError =>
  e instanceof CompanionApiError && (e.status === 429 || e.code === 'too_many_open');

/**
 * One page: ask once, then keep reading that same request until it is
 * answered. A refused call (rate limit, open-request limit, a network blip)
 * is waited out and repeated, never re-asked, so no unread answer is left
 * holding one of the companion's four open slots.
 */
export function sipPages(
  client: Pick<CompanionClient, 'fetch' | 'fetchState'>,
  pacer: CallPacer,
  options: {
    firstLookMs?: number;
    lookEveryMs?: number;
    wait?: (ms: number) => Promise<void>;
  } = {},
): SipPages {
  const wait = options.wait ?? sleep;
  const call = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let blips = 0; ;) {
      await pacer.take();
      try {
        return await fn();
      } catch (error) {
        if (isLimit(error)) {
          await wait(Math.max(1, error.retryAfterSeconds ?? 2) * 1000);
          continue;
        }
        if (error instanceof CompanionApiError || ++blips > 5) throw error;
        await wait(2_000 * blips);
      }
    }
  };
  return {
    async ask(request) {
      const id = await call(() => client.fetch('trackb_sip', request));
      await wait(options.firstLookMs ?? FIRST_LOOK_MS);
      for (;;) {
        const state = await call(() => client.fetchState(id));
        if (state.status === 'done') return state.answer as TrackbSipAnswer;
        if (state.status === 'failed') throw new Error(state.error);
        await wait(options.lookEveryMs ?? LOOK_EVERY_MS);
      }
    },
  };
}

/** Asks for one SIP page, retrying a failed answer (an Alpaca hiccup) a few times. */
export async function askPage(
  cloud: SipPages,
  request: Record<string, string>,
  log: (line: string) => void,
): Promise<TrackbSipAnswer> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await cloud.ask(request);
    } catch (error) {
      if (error instanceof CompanionApiError && error.final) throw error;
      if (attempt >= 6) throw error;
      const wait = 5_000 * 2 ** attempt;
      log(
        `page request failed (${error instanceof Error ? error.message : String(error)}); retrying in ${wait / 1000}s`,
      );
      await sleep(wait);
    }
  }
}

/** Fetches one window page by page into an NDJSON file (one row a line). */
export async function fetchWindow(
  cloud: SipPages,
  symbol: string,
  w: Window,
  file: string,
  log: (line: string) => void,
): Promise<{ pages: number; rows: number }> {
  let token: string | undefined;
  let pages = 0;
  let rows = 0;
  await writeFile(file, '');
  do {
    const r = await askPage(
      cloud,
      {
        symbol,
        stream: w.stream,
        start: w.start,
        end: w.end,
        ...(token ? { pageToken: token } : {}),
      },
      log,
    );
    const list = JSON.parse(r.rows) as unknown[];
    if (list.length) await appendFile(file, `${list.map((x) => JSON.stringify(x)).join('\n')}\n`);
    pages++;
    rows += list.length;
    token = r.next ?? undefined;
  } while (token);
  return { pages, rows };
}

/** Runs tasks with at most `limit` at once. */
export async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (t: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

export interface DayResult {
  day: string;
  status: 'ok' | 'tie_failed' | 'error';
  manifest?: Record<string, unknown>;
  error?: string;
}

/** Fetches a whole day (never spliced: a failed day is fetched again from the start) and converts it. */
export async function ingestDay(options: {
  home: string;
  cloud: SipPages;
  python: string;
  symbol: string;
  day: string;
  stratum: Stratum;
  concurrency: number;
  log: (line: string) => void;
}): Promise<DayResult> {
  const { home, cloud, symbol, day, log } = options;
  const dir = rawDir(home, symbol, day);
  const { windows, start, end } = dayWindows(day);
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const began = Date.now();
    try {
      const fetched = await pool(windows, options.concurrency, (w) =>
        fetchWindow(cloud, symbol, w, join(dir, `${w.stream}-${w.index}.ndjson`), log),
      );
      const bar = await askPage(cloud, { symbol, stream: 'bars', start, end }, log);
      await writeFile(join(dir, 'bar.json'), bar.rows);
      const fetch = {
        seconds: Math.round((Date.now() - began) / 1000),
        pages: fetched.reduce((a, f) => a + f.pages, 0) + 1,
        attempt,
      };
      await mkdir(dataDir(home, symbol), { recursive: true });
      const r = await runProcess(
        options.python,
        [
          '-m',
          'trackb.ingest_day',
          '--symbol',
          symbol,
          '--day',
          day,
          '--stratum',
          options.stratum,
          '--raw',
          dir,
          '--out',
          dataDir(home, symbol),
          '--fetch',
          JSON.stringify(fetch),
        ],
        { cwd: TRAINER_DIR, env: { PATH: process.env.PATH, HOME: process.env.HOME }, log },
      );
      if (r.code !== 0 && r.code !== 3)
        throw new Error(r.tail.at(-1) ?? `converter exit ${r.code}`);
      const manifest = JSON.parse(
        await readFile(manifestPath(home, symbol, day), 'utf8'),
      ) as Record<string, unknown>;
      await rm(dir, { recursive: true, force: true });
      return { day, status: r.code === 0 ? 'ok' : 'tie_failed', manifest };
    } catch (error) {
      if (error instanceof CompanionApiError && error.final) throw error;
      lastError = error instanceof Error ? error.message : String(error);
      log(`${symbol} ${day}: attempt ${attempt} failed: ${lastError}`);
    }
  }
  await rm(dir, { recursive: true, force: true });
  return { day, status: 'error', error: lastError };
}

/* ---------- the run ---------- */

export interface Checkpoint {
  at: string;
  days: number;
  bytes: number;
  gbPerDay: number;
  projectedGb: number;
  limitGb: number;
  cut: boolean;
  perStratum: number;
}

async function readManifest(home: string, symbol: string, day: string) {
  try {
    return JSON.parse(await readFile(manifestPath(home, symbol, day), 'utf8')) as {
      status: string;
      bytes?: { total?: number };
    };
  } catch {
    return null;
  }
}

/** Bytes on disk of a day's files. */
async function dayBytes(home: string, symbol: string, day: string): Promise<number> {
  let total = 0;
  for (const f of await readdir(dataDir(home, symbol)).catch(() => [] as string[]))
    if (f.startsWith(`${day}.`)) total += (await stat(join(dataDir(home, symbol), f))).size;
  return total;
}

/** pyarrow in the companion's Python environment, once (brief v0.2 §2). */
export async function ensurePyarrow(python: string, home: string, log: (l: string) => void) {
  const marker = join(home, 'python', `.tm-trackb-pyarrow-${TRACKB_PYARROW}`);
  if (existsSync(marker)) return;
  const r = await runProcess(
    python,
    ['-m', 'pip', 'install', '--disable-pip-version-check', `pyarrow==${TRACKB_PYARROW}`],
    { log },
  );
  if (r.code !== 0) throw new Error(`Could not install pyarrow: ${r.tail.at(-1) ?? 'failed'}`);
  await writeFile(marker, new Date().toISOString());
}

/**
 * S1 for one symbol: every picked day in stratum order (calm, normal,
 * stressed), resumable (a day with a manifest is done), a failed tie-out
 * replaced from the same stratum's reserves, and the §3.1 storage checkpoint
 * after the first stratum.
 */
/** The symbol whose study days the other one follows (brief §3.1: the same days for both). */
export const TRACKB_LEAD = 'SPY';

/**
 * Per stratum, the order days are tried in. The lead symbol follows the plan.
 * The other symbol takes the lead's study days first (selected-SPY.json, from
 * its S1 report), so the two stay paired, then the plan's order for any
 * replacement it needs itself.
 */
export async function ingestOrder(
  home: string,
  plan: TrackbPlan,
  symbol: string,
): Promise<Record<Stratum, string[]>> {
  const lead = join(trackbDir(home), `selected-${TRACKB_LEAD}.json`);
  if (symbol === TRACKB_LEAD || !existsSync(lead)) return plan.order;
  const chosen = JSON.parse(await readFile(lead, 'utf8')) as Record<Stratum, string[]>;
  const out = {} as Record<Stratum, string[]>;
  for (const s of STRATA) {
    const first = chosen[s] ?? [];
    out[s] = [...first, ...plan.order[s].filter((d) => !first.includes(d))];
  }
  return out;
}

export async function runIngest(options: {
  home: string;
  cloud: SipPages;
  python: string;
  symbol: string;
  concurrency: number;
  log: (line: string) => void;
}): Promise<void> {
  const { home, symbol, log } = options;
  const plan = JSON.parse(await readFile(planPath(home), 'utf8')) as TrackbPlan;
  const order = await ingestOrder(home, plan, symbol);
  if (order !== plan.order) log(`${symbol} follows ${TRACKB_LEAD}'s study days first`);
  const runs = join(trackbDir(home), 'runs.jsonl');
  const started = new Date().toISOString();
  await appendFile(runs, `${JSON.stringify({ symbol, event: 'start', at: started })}\n`);
  let checkpoint: Checkpoint | null = existsSync(checkpointPath(home))
    ? (JSON.parse(await readFile(checkpointPath(home), 'utf8')) as Checkpoint)
    : null;
  for (const [si, s] of STRATA.entries()) {
    const want = checkpoint?.cut ? TRACKB_CUT_PER_STRATUM : TRACKB_PER_STRATUM;
    // Picks come first in the order; a reserve is reached only once picks have failed.
    const months = new Map<string, number>();
    let ok = 0;
    for (const day of order[s]) {
      if (ok >= want) break;
      const m = day.slice(0, 7);
      if ((months.get(m) ?? 0) >= (plan.monthCap?.[s] ?? TRACKB_MONTH_CAP)) continue;
      let manifest = await readManifest(home, symbol, day);
      if (!manifest) {
        const r = await ingestDay({ ...options, day, stratum: s });
        log(`${symbol} ${day} (${s}): ${r.status}${r.error ? ` ${r.error}` : ''}`);
        manifest = r.manifest ? (r.manifest as { status: string }) : { status: r.status };
        if (r.status === 'error')
          await writeFile(
            manifestPath(home, symbol, day),
            JSON.stringify({ symbol, day, stratum: s, status: 'error', error: r.error }, null, 2),
          );
      }
      if (manifest.status === 'ok') {
        ok++;
        months.set(m, (months.get(m) ?? 0) + 1);
      }
    }
    log(`${symbol} ${s}: ${ok} of ${want} days ingested and tied out`);
    if (si === 0 && !checkpoint) {
      let bytes = 0;
      let days = 0;
      for (const day of order[s]) {
        const mf = await readManifest(home, symbol, day);
        if (mf?.status !== 'ok') continue;
        bytes += await dayBytes(home, symbol, day);
        days++;
      }
      const gbPerDay = bytes / days / 1e9;
      const projectedGb = gbPerDay * TRACKB_PER_STRATUM * STRATA.length * 2;
      checkpoint = {
        at: new Date().toISOString(),
        days,
        bytes,
        gbPerDay,
        projectedGb,
        limitGb: TRACKB_CHECKPOINT_GB,
        cut: projectedGb > TRACKB_CHECKPOINT_GB,
        perStratum:
          projectedGb > TRACKB_CHECKPOINT_GB ? TRACKB_CUT_PER_STRATUM : TRACKB_PER_STRATUM,
      };
      await writeFile(checkpointPath(home), JSON.stringify(checkpoint, null, 2));
      log(`storage checkpoint: ${JSON.stringify(checkpoint)}`);
    }
  }
  await appendFile(
    runs,
    `${JSON.stringify({ symbol, event: 'end', at: new Date().toISOString(), started })}\n`,
  );
}
