import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  addDays,
  isRequestableOptionSymbol,
  lastClosedDay,
  nextTradingDay,
  nyDate,
} from '@tm/domain';
import type { MarketDataVendor, OptionsVendor, VendorOptionBar } from './vendor';

/**
 * 1-minute OPRA option bars downloaded to files (N927), before the store has a table for them:
 * for each underlying, the contracts that were near the money (strike within a band of the day's
 * raw close) and close to expiry (within some days) on at least one day since Alpaca's first,
 * and each contract's bars over the days it was. The files are loaded into the store later.
 *
 * One unit is an underlying's contracts of one expiry, in batches of up to 100 symbols (one bars
 * request each, paged); each batch is a gzip JSON file
 * `<dir>/<underlying>/<expiry>/<n>.json.gz`, written atomically, and a batch whose file exists is
 * not asked again, so a stopped download resumes where it was. No database is touched.
 */

/** Alpaca's first day of option bars (measured Dec 28 2026). */
export const OPTION_MINUTES_FROM = '2024-01-18';
export const MINUTE_BATCH = 100;

export interface MinuteScope {
  strikeBandPct: number;
  maxDays: number;
}

/** The days each contract was in scope, as one range (pure). */
export function contractWindow(
  contract: { expiry: string; strike: number },
  closes: readonly { day: string; c: number }[],
  scope: MinuteScope,
): { from: string; to: string } | undefined {
  const f = scope.strikeBandPct / 100;
  let from: string | undefined;
  let to: string | undefined;
  for (const { day, c } of closes) {
    if (day > contract.expiry) break;
    if (addDays(day, scope.maxDays) < contract.expiry) continue;
    if (contract.strike < c * (1 - f) || contract.strike > c * (1 + f)) continue;
    from ??= day;
    to = day;
  }
  return from && to ? { from, to } : undefined;
}

export interface MinuteBatch {
  underlying: string;
  expiry: string;
  n: number;
  from: string;
  to: string;
  symbols: string[];
}

/** The batches of one underlying (pure): contracts in scope, by expiry, 100 a batch. */
export function planMinuteBatches(
  underlying: string,
  contracts: readonly { symbol: string; expiry: string; strike: number }[],
  closes: readonly { day: string; c: number }[],
  scope: MinuteScope,
): MinuteBatch[] {
  const byExpiry = new Map<string, { symbol: string; from: string; to: string }[]>();
  for (const c of contracts) {
    if (!isRequestableOptionSymbol(c.symbol)) continue;
    const w = contractWindow(c, closes, scope);
    if (!w) continue;
    const list = byExpiry.get(c.expiry) ?? [];
    list.push({ symbol: c.symbol, ...w });
    byExpiry.set(c.expiry, list);
  }
  const out: MinuteBatch[] = [];
  for (const [expiry, list] of [...byExpiry.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    list.sort((x, y) => (x.symbol < y.symbol ? -1 : 1));
    for (let i = 0; i < list.length; i += MINUTE_BATCH) {
      const part = list.slice(i, i + MINUTE_BATCH);
      let from = part[0]?.from ?? '';
      let to = part[0]?.to ?? '';
      for (const x of part) {
        if (x.from < from) from = x.from;
        if (x.to > to) to = x.to;
      }
      out.push({
        underlying,
        expiry,
        n: i / MINUTE_BATCH,
        from,
        to,
        symbols: part.map((x) => x.symbol),
      });
    }
  }
  return out;
}

export const batchFile = (dir: string, b: Pick<MinuteBatch, 'underlying' | 'expiry' | 'n'>) =>
  join(dir, b.underlying, b.expiry, `${b.n}.json.gz`);

export interface MinuteDownloadResult {
  underlyings: number;
  contracts: number;
  batches: number;
  skipped: number;
  requests: number;
  bars: number;
  /** True when the run stopped at `stopAt` before every batch was there. */
  stopped: boolean;
}

/**
 * Downloads the in-scope contracts' 1-minute bars of each underlying through `to` into files.
 * Batches whose files exist are skipped. Every request goes through the vendor's cap and window
 * guard.
 */
export async function downloadOptionMinutes(
  vendor: MarketDataVendor & OptionsVendor,
  underlyings: readonly string[],
  input: {
    dir: string;
    /** N940: only days from this one (a nightly update); absent = from Alpaca's first. */
    from?: string;
    to: string;
    scope: MinuteScope;
    stopAt?: number;
  },
  log: (line: string) => void = () => {},
  now: () => number = Date.now,
): Promise<MinuteDownloadResult> {
  const total: MinuteDownloadResult = {
    underlyings: 0,
    contracts: 0,
    batches: 0,
    skipped: 0,
    requests: 0,
    bars: 0,
    stopped: false,
  };
  for (const underlying of underlyings) {
    const plan = await planFor(vendor, underlying, input, total);
    log(`${underlying}: ${plan.length} batches.`);
    total.underlyings += 1;
    for (const b of plan) {
      if (input.stopAt !== undefined && now() >= input.stopAt) {
        log('Stopping at the set time; run again to resume.');
        total.stopped = true;
        return total;
      }
      total.contracts += b.symbols.length;
      const file = batchFile(input.dir, b);
      if (await exists(file)) {
        total.skipped += 1;
        continue;
      }
      const bars: Record<string, VendorOptionBar[]> = {};
      let count = 0;
      const r = await vendor.optionBars(b.symbols, '1Min', b.from, b.to, async (page) => {
        for (const [symbol, list] of page) {
          (bars[symbol] ??= []).push(...list);
          count += list.length;
        }
      });
      total.requests += r.requests;
      total.bars += count;
      total.batches += 1;
      await mkdir(join(input.dir, b.underlying, b.expiry), { recursive: true });
      const body = {
        format: 'tm-option-minutes/1',
        vendor: vendor.vendor,
        feed: vendor.optionsFeed,
        timeframe: '1Min',
        fetchedAt: new Date(now()).toISOString(),
        requests: r.requests,
        batch: b,
        bars,
      };
      await writeFile(`${file}.part`, gzipSync(JSON.stringify(body)));
      await rename(`${file}.part`, file);
      log(
        `${b.underlying} ${b.expiry} #${b.n}: ${b.symbols.length} contracts, ${count} bars, ${r.requests} requests.`,
      );
    }
  }
  return total;
}

/** An underlying's plan, kept in `<dir>/<underlying>/plan.json` so a resumed run asks the same. */
async function planFor(
  vendor: MarketDataVendor & OptionsVendor,
  underlying: string,
  input: { dir: string; from?: string; to: string; scope: MinuteScope },
  total: MinuteDownloadResult,
): Promise<MinuteBatch[]> {
  const from = input.from ?? OPTION_MINUTES_FROM;
  const path = join(input.dir, underlying, 'plan.json');
  try {
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      from?: string;
      to: string;
      scope: MinuteScope;
      batches: MinuteBatch[];
    };
    if (
      (saved.from ?? OPTION_MINUTES_FROM) === from &&
      saved.to === input.to &&
      saved.scope.strikeBandPct === input.scope.strikeBandPct &&
      saved.scope.maxDays === input.scope.maxDays
    )
      return saved.batches;
  } catch {
    // No plan yet.
  }
  const daily = await vendor.dailyBars([underlying], from, input.to, 'raw');
  total.requests += daily.requests;
  const closes = (daily.data.get(underlying) ?? [])
    .map((b) => ({ day: nyDate(new Date(Date.parse(b.t) + 12 * 3_600_000)), c: b.c }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  const contracts: { symbol: string; expiry: string; strike: number }[] = [];
  for (const status of ['inactive', 'active'] as const) {
    const r = await vendor.optionContracts(
      underlying,
      {
        status,
        expirationGte: from,
        expirationLte: addDays(input.to, input.scope.maxDays),
      },
      async (page) => {
        for (const c of page)
          if (c.expiry <= addDays(input.to, input.scope.maxDays))
            contracts.push({ symbol: c.symbol, expiry: c.expiry, strike: Number(c.strike) });
      },
    );
    total.requests += r.requests;
  }
  const batches = planMinuteBatches(underlying, contracts, closes, input.scope).map((b) => ({
    ...b,
    to: b.to > input.to ? input.to : b.to,
  }));
  await mkdir(join(input.dir, underlying), { recursive: true });
  await writeFile(path, JSON.stringify({ from, to: input.to, scope: input.scope, batches }));
  return batches;
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * N940 (Yong 2026-12-29, "Yes" to loading option prices every night): the days a nightly update
 * downloads after the last ones held, `lastTo`, through the last session closed an hour before
 * `now` (so its bars have settled). Undefined when there is no new session.
 */
export function nextMinuteRange(
  lastTo: string,
  now: number,
): { from: string; to: string } | undefined {
  const from = nextTradingDay(lastTo);
  const to = lastClosedDay(now - 3_600_000);
  return from <= to ? { from, to } : undefined;
}

/** Where nightly updates go: `<dir>/updates/<from>_<to>/`, and the last day downloaded. */
export const updatesDir = (dir: string) => join(dir, 'updates');
const lastFile = (dir: string) => join(updatesDir(dir), 'last.json');
/** A range begun and not finished: the next run finishes it before taking newer days. */
const pendingFile = (dir: string) => join(updatesDir(dir), 'pending.json');

/**
 * The underlyings of the full download (their `plan.json`), its scope, and the last day held:
 * the last nightly update's, else the full download's.
 */
export async function minuteHoldings(
  dir: string,
): Promise<{ underlyings: string[]; scope: MinuteScope; lastTo: string } | undefined> {
  const underlyings: string[] = [];
  let scope: MinuteScope | undefined;
  let lastTo: string | undefined;
  for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!d.isDirectory() || d.name === 'updates' || d.name === 'trial') continue;
    try {
      const plan = JSON.parse(await readFile(join(dir, d.name, 'plan.json'), 'utf8')) as {
        to: string;
        scope: MinuteScope;
      };
      underlyings.push(d.name);
      scope ??= plan.scope;
      if (!lastTo || plan.to < lastTo) lastTo = plan.to;
    } catch {
      // Not an underlying's folder.
    }
  }
  if (!scope || !lastTo) return undefined;
  try {
    const last = JSON.parse(await readFile(lastFile(dir), 'utf8')) as { to: string };
    if (last.to > lastTo) lastTo = last.to;
  } catch {
    // No nightly update yet.
  }
  return { underlyings: underlyings.sort(), scope, lastTo };
}

/**
 * N940: one night's download of new 1-minute option bars for the full download's underlyings and
 * scope, into `<dir>/updates/<from>_<to>/`. A run stopped at `stopAt` is finished by the next one
 * (same range and folder, its files skipped; `pending.json`) before any newer day; the last day is
 * recorded only once every batch is there.
 */
export async function downloadNewOptionMinutes(
  vendor: MarketDataVendor & OptionsVendor,
  dir: string,
  input: { now: number; stopAt?: number },
  log: (line: string) => void = () => {},
): Promise<(MinuteDownloadResult & { from: string; to: string }) | undefined> {
  const held = await minuteHoldings(dir);
  if (!held) {
    log('Option minutes: no full download to extend.');
    return undefined;
  }
  // A stopped run's range is finished first, in the same folder (its whole batch files are
  // skipped), so no two folders ever hold the same bars: the minute table's key is (contract, ts)
  // and the load copies whole files.
  const pending = await readFile(pendingFile(dir), 'utf8')
    .then((t) => JSON.parse(t) as { from: string; to: string })
    .catch(() => undefined);
  const range = pending ?? nextMinuteRange(held.lastTo, input.now);
  if (!range) {
    log(`Option minutes: nothing new after ${held.lastTo}.`);
    return undefined;
  }
  if (pending) log(`Option minutes: finishing ${range.from} to ${range.to} first.`);
  await mkdir(updatesDir(dir), { recursive: true });
  await writeFile(pendingFile(dir), JSON.stringify(range));
  const r = await downloadOptionMinutes(
    vendor,
    held.underlyings,
    {
      dir: join(updatesDir(dir), `${range.from}_${range.to}`),
      ...range,
      scope: held.scope,
      ...(input.stopAt !== undefined ? { stopAt: input.stopAt } : {}),
    },
    log,
  );
  if (!r.stopped) {
    await writeFile(lastFile(dir), JSON.stringify({ to: range.to }));
    await rm(pendingFile(dir), { force: true });
  }
  return { ...r, ...range };
}
