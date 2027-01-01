import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { addDays, nyDate, regularSession, tradingDays } from '@tm/domain';
import {
  companionHome,
  connect,
  createStoreHistory,
  currentStoreVersion,
  defaultDeps,
  indexStays,
  instanceServer,
  NotInStoreError,
  readStoreSettings,
  resolveInstance,
  STORE_DB,
  storeHome,
  type Stay,
} from '@tm/market-store';
import { minutesByDay, months } from '../intraday-momentum/data';
import type { Minute } from '../intraday-momentum/days';
import { ORB } from './definitions';
import { nameDays, type Daily, type Record } from './features';
import type { Trade } from './trade';

/**
 * The study's one read of the store (the owner's yes, 14:09 NY Jan 1 2027, "at night"): the
 * 1-minute and daily bars of every point-in-time S&P 500 member on its member days, 2016-2024,
 * split-adjusted. Each name is read, turned into its records at once, and written to its own file
 * outside the repo; the minutes themselves are not kept, except on a few sampled days for the
 * independent recomputation. Nothing is written to the store. The read can stop and go on: every
 * file names the store version it was read at, and a later session reads that same version.
 */

type PackedTrade = [number, number, number, 0 | 1, 0 | 1, 0 | 1, number, number];
/** [date, side, relVol, open, avgVolume, atr, trade] */
type PackedRecord = [
  string,
  1 | -1 | 0,
  number | null,
  number,
  number | null,
  number | null,
  PackedTrade | null,
];

export type Missing = 'noDaily' | 'noMinutes' | 'noFirstMinute' | 'notInStore' | 'unpriced';

export interface Sample {
  symbol: string;
  date: string;
  length: number;
  atr: number | null;
  /** The day's minutes as [t, o, h, l, c, v]. */
  minutes: [number, number, number, number, number, number][];
}

interface NameFile {
  symbol: string;
  storeVersion: number;
  records: PackedRecord[];
  missing: { date: string; why: Missing }[];
  samples: Sample[];
}

export interface Manifest {
  loadedAt: string;
  storeVersion: number;
  commit: string | null;
  definitions: string;
  names: number;
  unpriced: { symbol: string; from: string; to: string; days: number }[];
  files: { [symbol: string]: string };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const num = (d: { toNumber(): number }) => d.toNumber();
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');

const packTrade = (t: Trade): PackedTrade => [
  t.entryT,
  t.entry,
  t.stop,
  t.sameMinute ? 1 : 0,
  t.stopped.cautious ? 1 : 0,
  t.stopped.other ? 1 : 0,
  t.exit.cautious,
  t.exit.other,
];

export function unpack(symbol: string, r: PackedRecord): Record {
  const [date, side, relVol, open, avgVolume, atr, t] = r;
  let trade: Trade | null = null;
  if (t && side !== 0) {
    const [entryT, entry, stop, same, sc, so, xc, xo] = t;
    trade = {
      side,
      entryT,
      entry,
      stop,
      sameMinute: same === 1,
      stopped: { cautious: sc === 1, other: so === 1 },
      exit: { cautious: xc, other: xo },
      gross: { cautious: side * (xc / entry - 1), other: side * (xo / entry - 1) },
    };
  }
  return { date, symbol, side, relVol, open, avgVolume, atr, trade };
}

/** Which member-days are sampled: a fixed hash of name and day (about 1 in `sampleEvery`). */
export const sampled = (symbol: string, date: string) =>
  Number.parseInt(sha256(`${symbol}|${date}`).slice(0, 8), 16) % ORB.sampleEvery === 0;

/** The member-days of each name the store holds, and the stays with no company to price. */
export function memberDaysOf(stays: readonly Stay[]) {
  const by = new Map<string, Set<string>>();
  const unpriced: Manifest['unpriced'] = [];
  for (const s of stays) {
    if (s.group !== ORB.group) continue;
    const days = tradingDays(s.from, s.to);
    if (!s.heldAs || s.instrumentId === null) {
      unpriced.push({ symbol: s.symbol, from: s.from, to: s.to, days: days.length });
      continue;
    }
    const set = by.get(s.heldAs) ?? new Set<string>();
    for (const d of days) set.add(d);
    by.set(s.heldAs, set);
  }
  return {
    names: new Map([...by].map(([k, v]) => [k, [...v].sort()])),
    unpriced,
  };
}

export async function loadFromStore(
  dir: string,
  commit: string | null,
  say: (line: string) => void,
): Promise<Manifest> {
  const { load } = ORB;
  if (load.to >= ORB.sealedFrom) throw new Error('The read would open sealed days');
  const settings = await readStoreSettings(storeHome());
  const server = await instanceServer(resolveInstance(settings), defaultDeps(companionHome()));
  const open = async () => {
    const sql = connect(server, STORE_DB, 1);
    await sql`SELECT set_config('default_transaction_read_only', 'on', false)`;
    return sql;
  };
  const namesDir = join(dir, 'names');
  await mkdir(namesDir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, 'load-state.json');
  const first = await open();
  let version: number;
  let stays: Stay[];
  try {
    const state = await readFile(statePath, 'utf8').then(
      (t) => JSON.parse(t) as { storeVersion: number },
      () => null,
    );
    const now = (await currentStoreVersion(first))?.version;
    if (now === undefined) throw new Error('The store has no version');
    version = state?.storeVersion ?? now;
    if (!state)
      await writeFile(
        statePath,
        `${JSON.stringify({ storeVersion: version, startedAt: new Date().toISOString() })}\n`,
      );
    if (version !== now) say(`going on at store version ${version} (the store is now at ${now})`);
    stays = await indexStays(first, load.from, load.to, 'app');
  } finally {
    await first.end();
  }
  const { names, unpriced } = memberDaysOf(stays);
  const done = new Set(await readdir(namesDir));
  const todo = [...names.keys()].sort().filter((s) => !done.has(`${safe(s)}.json`));
  say(
    `${names.size} names, ${todo.length} to read, ${unpriced.length} stays with no company to price`,
  );

  let next = 0;
  let finished = names.size - todo.length;
  const worker = async () => {
    const sql = await open();
    try {
      const source = createStoreHistory(sql, {
        rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
        openingAuctions: true,
        asOfVersion: () => version,
      });
      while (next < todo.length) {
        const symbol = todo[next++] as string;
        const days = names.get(symbol) as string[];
        const file = await readName(source, symbol, days);
        const text = JSON.stringify({ ...file, storeVersion: version });
        const path = join(namesDir, `${safe(symbol)}.json`);
        await writeFile(`${path}.part`, text, { mode: 0o600 });
        await rename(`${path}.part`, path);
        finished++;
        if (finished % 25 === 0 || finished === names.size)
          say(`${finished} of ${names.size} names read`);
      }
    } finally {
      await sql.end();
    }
  };
  await Promise.all(Array.from({ length: load.atOnce }, worker));

  const files: Manifest['files'] = {};
  for (const symbol of [...names.keys()].sort()) {
    const text = await readFile(join(namesDir, `${safe(symbol)}.json`), 'utf8');
    if ((JSON.parse(text) as NameFile).storeVersion !== version)
      throw new Error(`${symbol} was read at another store version`);
    files[symbol] = sha256(text);
  }
  const manifest: Manifest = {
    loadedAt: new Date().toISOString(),
    storeVersion: version,
    commit,
    definitions: ORB.version,
    names: names.size,
    unpriced,
    files,
  };
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

type Source = ReturnType<typeof createStoreHistory>;

async function readName(
  source: Source,
  symbol: string,
  days: readonly string[],
): Promise<Omit<NameFile, 'storeVersion'>> {
  const firstDay = days[0] as string;
  const lastDay = days.at(-1) as string;
  const ask = {
    instrumentId: symbol,
    symbol,
    assetClass: 'stock',
    adjustment: ORB.adjustment,
    session: 'regular',
  } as const;
  try {
    const d = await source.getBars({
      ...ask,
      interval: '1d',
      from: addDays(firstDay, -ORB.load.dailyLeadDays),
      to: lastDay,
    });
    const daily: Daily[] = d.bars.map((b) => [
      nyDate(b.start),
      num(b.open),
      num(b.high),
      num(b.low),
      num(b.close),
      num(b.volume),
    ]);
    const minutes = new Map<string, Minute[]>();
    const need = new Set(daily.map((r) => r[0]));
    for (const [from, to] of months(addDays(firstDay, -ORB.load.minuteLeadDays), lastDay)) {
      const got = await source.getBars({ ...ask, interval: '1m', from, to });
      for (const [day, list] of minutesByDay(got.bars))
        if (day >= from && day <= to && need.has(day)) minutes.set(day, list);
    }
    const { records, missing } = nameDays(symbol, daily, minutes, days);
    const samples: Sample[] = records
      .filter((r) => sampled(symbol, r.date))
      .map((r) => ({
        symbol,
        date: r.date,
        length: lengthOf(r.date),
        atr: r.atr,
        minutes: (minutes.get(r.date) ?? []).map((m) => [m.t, m.o, m.h, m.l, m.c, m.v]),
      }));
    return {
      symbol,
      records: records.map((r) => [
        r.date,
        r.side,
        r.relVol,
        r.open,
        r.avgVolume,
        r.atr,
        r.trade ? packTrade(r.trade) : null,
      ]),
      missing,
      samples,
    };
  } catch (e) {
    if (e instanceof NotInStoreError)
      return {
        symbol,
        records: [],
        missing: days.map((date) => ({ date, why: 'notInStore' })),
        samples: [],
      };
    throw e;
  }
}

function lengthOf(date: string): number {
  const s = regularSession(date);
  return s ? Math.round((Date.parse(s.close) - Date.parse(s.open)) / 60_000) : 0;
}

export interface StudyData {
  manifest: Manifest;
  days: Map<string, Record[]>;
  missing: { symbol: string; date: string; why: Missing }[];
  samples: Sample[];
}

/** The files, refused when any file's bytes are not the ones the manifest names. */
export async function readStudyData(dir: string): Promise<StudyData> {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const days = new Map<string, Record[]>();
  const missing: StudyData['missing'] = [];
  const samples: Sample[] = [];
  for (const [symbol, hash] of Object.entries(manifest.files)) {
    const text = await readFile(join(dir, 'names', `${safe(symbol)}.json`), 'utf8');
    if (sha256(text) !== hash) throw new Error(`${symbol}'s file has changed since its load`);
    const f = JSON.parse(text) as NameFile;
    for (const p of f.records) {
      const r = unpack(symbol, p);
      const list = days.get(r.date) ?? [];
      list.push(r);
      days.set(r.date, list);
    }
    for (const m of f.missing) missing.push({ symbol, ...m });
    samples.push(...f.samples);
  }
  for (const u of manifest.unpriced)
    for (const date of tradingDays(u.from, u.to))
      missing.push({ symbol: u.symbol, date, why: 'unpriced' });
  return { manifest, days, missing, samples };
}
