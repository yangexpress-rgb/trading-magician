import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Bar } from '@tm/domain';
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
import Decimal from 'decimal.js';
import { DEFINITIONS } from './definitions';

/**
 * The study's one read of the store (Yong's yes, 09:54 NY Jan 1 2027): the NDX and VIX daily
 * histories, and the daily bars of QQQ, TQQQ and SQQQ, as one store version holds them. They
 * are kept in a file on the Studio, outside the repo, so every later step reads the same data
 * and needs no store. Nothing is written to the store. DTB3 is the one fetch, a file of its own.
 */

export const SYMBOLS = {
  NDX: { id: 'ndx-index', assetClass: 'index' },
  VIX: { id: DEFINITIONS.ids.VIX, assetClass: 'index' },
  QQQ: { id: DEFINITIONS.ids.QQQ, assetClass: 'etf' },
  TQQQ: { id: DEFINITIONS.ids.TQQQ, assetClass: 'etf' },
  SQQQ: { id: DEFINITIONS.ids.SQQQ, assetClass: 'etf' },
} as const;
export type SymbolName = keyof typeof SYMBOLS;
const FIRST: Record<SymbolName, string> = {
  NDX: '1985-01-01',
  VIX: '1990-01-01',
  QQQ: DEFINITIONS.check.from,
  TQQQ: DEFINITIONS.check.from,
  SQQQ: DEFINITIONS.check.from,
};
const LAST = DEFINITIONS.check.to;

type Packed = [string, string, string, string, string, string, string][];
const pack = (bars: readonly Bar[]): Packed =>
  bars.map(
    (b) =>
      [b.start, b.end, ...[b.open, b.high, b.low, b.close, b.volume].map(String)] as Packed[number],
  );
const unpack = (p: Packed): Bar[] =>
  p.map(([start, end, o, h, l, c, v]) => ({
    start,
    end,
    open: new Decimal(o),
    high: new Decimal(h),
    low: new Decimal(l),
    close: new Decimal(c),
    volume: new Decimal(v),
  }));

export interface Manifest {
  loadedAt: string;
  storeVersion: number | null;
  commit: string | null;
  sha256: string;
  series: Record<string, { first: string; last: string; bars: number }>;
}

const SNAPSHOT = 'snapshot.json';
const MANIFEST = 'manifest.json';
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** Reads the store once, read only, and writes the snapshot and its manifest into `dir`. */
export async function loadFromStore(dir: string, commit: string | null): Promise<Manifest> {
  const settings = await readStoreSettings(storeHome());
  // The store's own sign-in, as its back tests use; a server that is not running is not started.
  const server = await instanceServer(resolveInstance(settings), defaultDeps(companionHome()));
  // One connection, so the read-only setting below covers every statement.
  const sql = connect(server, STORE_DB, 1);
  try {
    // Every statement on these connections may only read.
    await sql`SELECT set_config('default_transaction_read_only', 'on', false)`;
    const version = (await currentStoreVersion(sql))?.version ?? null;
    const asOfVersion = () => version;
    const source = withIndexHistory(
      createStoreHistory(sql, {
        rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
        openingAuctions: true,
        asOfVersion,
      }),
      createIndexStoreHistory(sql, { asOfVersion }),
    );
    const out: Record<string, Packed> = {};
    for (const [symbol, s] of Object.entries(SYMBOLS) as [
      SymbolName,
      (typeof SYMBOLS)[SymbolName],
    ][]) {
      const got = await source.getBars({
        instrumentId: s.id,
        symbol,
        assetClass: s.assetClass,
        interval: '1d',
        adjustment: DEFINITIONS.backtest.adjustment,
        session: 'regular',
        from: FIRST[symbol],
        to: LAST,
      });
      out[symbol] = pack(got.bars);
    }
    return await writeSnapshot(dir, out, version, commit);
  } finally {
    await sql.end();
  }
}

async function writeSnapshot(
  dir: string,
  series: Record<string, Packed>,
  storeVersion: number | null,
  commit: string | null,
): Promise<Manifest> {
  const text = JSON.stringify(series);
  const manifest: Manifest = {
    loadedAt: new Date().toISOString(),
    storeVersion,
    commit,
    sha256: sha256(text),
    series: Object.fromEntries(
      Object.entries(series).map(([k, p]) => [
        k,
        {
          first: p[0]?.[0].slice(0, 10) ?? '',
          last: p.at(-1)?.[0].slice(0, 10) ?? '',
          bars: p.length,
        },
      ]),
    ),
  };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, SNAPSHOT), text, { mode: 0o600 });
  await writeFile(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export interface StudyData {
  manifest: Manifest;
  bars: Record<SymbolName, Bar[]>;
  dtb3: [string, number][];
}

/** The snapshot and DTB3, refused when the snapshot's bytes are not the ones the manifest names. */
export async function readStudyData(dir: string): Promise<StudyData> {
  const manifest = JSON.parse(await readFile(join(dir, MANIFEST), 'utf8')) as Manifest;
  const text = await readFile(join(dir, SNAPSHOT), 'utf8');
  if (sha256(text) !== manifest.sha256) throw new Error('The snapshot has changed since its load');
  const packed = JSON.parse(text) as Record<SymbolName, Packed>;
  const bars = Object.fromEntries(Object.entries(packed).map(([k, p]) => [k, unpack(p)])) as Record<
    SymbolName,
    Bar[]
  >;
  const dtb3 = (JSON.parse(await readFile(join(dir, DTB3_FILE), 'utf8')) as Dtb3File).rows;
  return { manifest, bars, dtb3 };
}

const DTB3_FILE = 'dtb3.json';
interface Dtb3File {
  fetchedAt: string;
  series: string;
  realtime: string | null;
  /** [day, percent]; days FRED marks with no value are left out. */
  rows: [string, number][];
}

/** FRED's JSON observations as [day, value] rows, leaving out the "." of days with no value. */
export function fredRows(json: string): [string, number][] {
  const doc = JSON.parse(json) as { observations?: { date: string; value: string }[] };
  if (!Array.isArray(doc.observations)) throw new Error('FRED answered with no observations');
  return doc.observations
    .filter((o) => o.value !== '.' && o.value !== '')
    .map((o) => {
      const v = Number(o.value);
      if (!Number.isFinite(v)) throw new Error(`DTB3 ${o.date}: ${o.value} is no number`);
      return [o.date, v] as [string, number];
    });
}

/**
 * The one approved fetch: DTB3 from FRED's official service with the owner's key, as saved for
 * the companion (`tm-companion lab-index fred-key`). The key is read from companion.json, sent
 * only in the request and never printed or written anywhere else.
 */
export async function fetchDtb3(
  dir: string,
  fetchText = defaultFetch,
): Promise<{ rows: number; first: string; last: string }> {
  const config = JSON.parse(await readFile(join(companionHome(), 'companion.json'), 'utf8')) as {
    fredApiKey?: string;
  };
  const key = config.fredApiKey;
  if (!key || !/^[a-z0-9]{32}$/.test(key))
    throw new Error('No FRED key is saved for the companion');
  const { url, series, from } = DEFINITIONS.fred;
  const request = `${url}?series_id=${series}&observation_start=${from}&file_type=json&api_key=${encodeURIComponent(key)}`;
  let text: string;
  try {
    text = await fetchText(request);
  } catch (e) {
    // The request carries the key: say only what failed.
    throw new Error(
      `The DTB3 fetch failed (${e instanceof Error ? e.message.replaceAll(key, '***') : 'error'})`,
    );
  }
  const rows = fredRows(text);
  const file: Dtb3File = {
    fetchedAt: new Date().toISOString(),
    series,
    realtime: (JSON.parse(text) as { realtime_end?: string }).realtime_end ?? null,
    rows,
  };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, DTB3_FILE), `${JSON.stringify(file)}\n`, { mode: 0o600 });
  return { rows: rows.length, first: rows[0]?.[0] ?? '', last: rows.at(-1)?.[0] ?? '' };
}

async function defaultFetch(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'user-agent': 'tm-studies' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
