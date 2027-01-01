import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { addDays, nyDate, type Bar } from '@tm/domain';
import {
  companionHome,
  connect,
  createIndexStoreHistory,
  createStoreHistory,
  currentStoreVersion,
  defaultDeps,
  instanceServer,
  readStoreSettings,
  resolveInstance,
  STORE_DB,
  storeHome,
  withIndexHistory,
} from '@tm/market-store';
import { buildDays, minuteOf, type DailyRow, type Day, type Minute } from './days';
import { DEFINITIONS, type SymbolName } from './definitions';

/**
 * The study's one read of the store (the owner's yes, 11:26 NY Jan 1 2027, VIX added 11:30):
 * SPY, QQQ, TLT and TQQQ's 1-minute and daily bars and the VIX's daily closes, as one store
 * version holds them, up to 2024-12-31 (2025 onward stays sealed and is never read). They are
 * kept in files outside the repo, one per fund, so every later step reads the same numbers and
 * needs no store. Nothing is written to the store.
 */

/** One fund's file: daily rows and, per day, its minutes as [t, o, h, l, c, v]. */
interface FundFile {
  symbol: SymbolName;
  daily: DailyRow[];
  minutes: Record<string, [number, number, number, number, number, number][]>;
}
interface VixFile {
  closes: [string, number][];
}

export interface Manifest {
  loadedAt: string;
  storeVersion: number | null;
  commit: string | null;
  definitions: string;
  files: Record<string, { sha256: string; first: string; last: string; rows: number }>;
}

const MANIFEST = 'manifest.json';
const fileOf = (name: string) => `${name.toLowerCase()}.json`;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Month starts from `from` to `to`, as [first, last] day pairs, for chunked minute reads. */
export function months(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  let start = from;
  while (start <= to) {
    const [y, m] = start.split('-').map(Number) as [number, number];
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const last = addDays(next, -1);
    out.push([start, last < to ? last : to]);
    start = next;
  }
  return out;
}

const num = (d: { toNumber(): number }) => d.toNumber();

/** Bars to the minutes of each New York day, inside the regular session only (pure). */
export function minutesByDay(bars: readonly Bar[]): Map<string, Minute[]> {
  const out = new Map<string, Minute[]>();
  for (const b of bars) {
    const date = nyDate(b.start);
    const t = minuteOf(date, b.start);
    if (t === undefined || t < 0) continue;
    const list = out.get(date) ?? [];
    list.push({
      t,
      o: num(b.open),
      h: num(b.high),
      l: num(b.low),
      c: num(b.close),
      v: num(b.volume),
    });
    out.set(date, list);
  }
  return out;
}

/** Reads the store once, read only, and writes one file per fund, the VIX and a manifest. */
export async function loadFromStore(
  dir: string,
  commit: string | null,
  say: (line: string) => void,
): Promise<Manifest> {
  const { load, symbols, vix, adjustment } = DEFINITIONS;
  if (load.to >= DEFINITIONS.sealedFrom) throw new Error('The read would open sealed days');
  const settings = await readStoreSettings(storeHome());
  const server = await instanceServer(resolveInstance(settings), defaultDeps(companionHome()));
  // One connection, so the read-only setting below covers every statement.
  const sql = connect(server, STORE_DB, 1);
  const texts: Record<string, string> = {};
  const files: Manifest['files'] = {};
  let version: number | null = null;
  try {
    await sql`SELECT set_config('default_transaction_read_only', 'on', false)`;
    version = (await currentStoreVersion(sql))?.version ?? null;
    const asOfVersion = () => version;
    const source = withIndexHistory(
      createStoreHistory(sql, {
        rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
        openingAuctions: true,
        asOfVersion,
      }),
      createIndexStoreHistory(sql, { asOfVersion }),
    );
    for (const symbol of symbols) {
      const ask = { instrumentId: symbol, symbol, assetClass: 'etf', adjustment } as const;
      const daily = await source.getBars({
        ...ask,
        interval: '1d',
        session: 'regular',
        from: load.dailyFrom,
        to: load.to,
      });
      const rows: DailyRow[] = daily.bars.map((b) => [
        nyDate(b.start),
        num(b.open),
        num(b.high),
        num(b.low),
        num(b.close),
      ]);
      const minutes: FundFile['minutes'] = {};
      let count = 0;
      for (const [from, to] of months(load.minutesFrom, load.to)) {
        const got = await source.getBars({ ...ask, interval: '1m', session: 'regular', from, to });
        for (const [day, list] of minutesByDay(got.bars)) {
          if (day < from || day > to) continue;
          minutes[day] = list.map((m) => [m.t, m.o, m.h, m.l, m.c, m.v]);
          count += list.length;
        }
      }
      const file: FundFile = { symbol, daily: rows, minutes };
      texts[symbol] = JSON.stringify(file);
      files[symbol] = {
        sha256: sha256(texts[symbol]),
        first: rows[0]?.[0] ?? '',
        last: rows.at(-1)?.[0] ?? '',
        rows: count,
      };
      say(
        `${symbol}: ${rows.length} days, ${count} minutes, ${Object.keys(minutes).length} days with minutes`,
      );
    }
    const v = await source.getBars({
      instrumentId: vix.id,
      symbol: vix.symbol,
      assetClass: 'index',
      interval: '1d',
      adjustment,
      session: 'regular',
      from: load.dailyFrom,
      to: load.to,
    });
    const vixFile: VixFile = { closes: v.bars.map((b) => [nyDate(b.start), num(b.close)]) };
    texts.VIX = JSON.stringify(vixFile);
    files.VIX = {
      sha256: sha256(texts.VIX),
      first: vixFile.closes[0]?.[0] ?? '',
      last: vixFile.closes.at(-1)?.[0] ?? '',
      rows: vixFile.closes.length,
    };
  } finally {
    await sql.end();
  }
  const manifest: Manifest = {
    loadedAt: new Date().toISOString(),
    storeVersion: version,
    commit,
    definitions: DEFINITIONS.version,
    files,
  };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(texts))
    await writeFile(join(dir, fileOf(name)), text, { mode: 0o600 });
  await writeFile(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export interface Fund {
  days: Map<string, Day>;
  /** Trading days with a daily bar but no minutes. */
  noMinutes: string[];
}
export interface StudyData {
  manifest: Manifest;
  funds: Record<SymbolName, Fund>;
  /** The VIX's close of each day. */
  vix: Map<string, number>;
}

/** The files, refused when any file's bytes are not the ones the manifest names. */
export async function readStudyData(dir: string): Promise<StudyData> {
  const manifest = JSON.parse(await readFile(join(dir, MANIFEST), 'utf8')) as Manifest;
  const read = async (name: string) => {
    const text = await readFile(join(dir, fileOf(name)), 'utf8');
    if (sha256(text) !== manifest.files[name]?.sha256)
      throw new Error(`${fileOf(name)} has changed since its load`);
    return text;
  };
  const funds = {} as Record<SymbolName, Fund>;
  for (const symbol of DEFINITIONS.symbols) {
    const f = JSON.parse(await read(symbol)) as FundFile;
    funds[symbol] = fundFrom(f.daily, f.minutes);
  }
  const v = JSON.parse(await read('VIX')) as VixFile;
  return { manifest, funds, vix: new Map(v.closes) };
}

/** A fund from its packed rows (pure; also used by the tests' synthetic funds). */
export function fundFrom(daily: DailyRow[], packed: FundFile['minutes']): Fund {
  const minutes = new Map<string, Minute[]>();
  for (const [day, list] of Object.entries(packed))
    minutes.set(
      day,
      list.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })),
    );
  return buildDays(daily, minutes);
}
