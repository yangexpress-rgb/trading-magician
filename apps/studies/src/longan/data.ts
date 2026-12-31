import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import {
  loadData,
  planSeries,
  seriesKey,
  type BacktestInputs,
  type BarSource,
  type InstrumentRef,
  type LoadedData,
  type SeriesPlan,
} from '@tm/backtest';
import { type MembershipSpan } from '@tm/domain';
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
  type Sql,
} from '@tm/market-store';
import { packBars, unpackBars } from '../hmm-regime/data';
import { BACKTEST, FIRST_DAY, LAST_DAY, WINDOWS } from './definitions';
import { s00511, studyInputs } from './engine';

/**
 * The study's one read of the Mac Studio's market store (Yong's typed yes, Dec 31 2026 04:36 UTC):
 * daily bars of every S&P 500 member of 2022 to 2026 as back tests read them, SPY's and QQQ's
 * daily bars, the VIX closes and the member periods, all from one store version and nothing after
 * LAST_DAY. They go into one file in ~/tm-longan on the Studio and never leave it. Every
 * statement may only read; nothing is written to the store and nothing is fetched.
 */

export const SPY_ID = '662d5866-4dea-4398-b706-a7b05ad6230e';

export interface Universe {
  instruments: Map<string, InstrumentRef>;
  members: string[];
  memberSpans: Map<string, MembershipSpan[]>;
  leftOut: { symbol: string; reason: string }[];
}

interface MemberRow {
  symbol: string;
  appInstrumentId: string | null;
  from: string;
  to: string | null;
  appSymbol: string | null;
  assetClass: string | null;
}

/** As the app's worker resolves the S&P 500 point in time: every member period with an instrument. */
export function universeOf(rows: readonly MemberRow[]): Universe {
  const u: Universe = { instruments: new Map(), members: [], memberSpans: new Map(), leftOut: [] };
  const gone = new Set<string>();
  for (const r of rows) {
    if (!r.appInstrumentId || !r.appSymbol || !r.assetClass) {
      gone.add(r.symbol);
      continue;
    }
    u.instruments.set(r.appInstrumentId, {
      symbol: r.appSymbol,
      assetClass: r.assetClass,
      lotSize: '1',
    });
    const spans = u.memberSpans.get(r.appInstrumentId) ?? [];
    u.memberSpans.set(r.appInstrumentId, [...spans, { from: r.from, to: r.to }]);
  }
  u.members = [...u.memberSpans.keys()].sort();
  u.leftOut = [...gone].map((symbol) => ({ symbol, reason: 'no price history in the app' }));
  return u;
}

interface PackedSeries {
  key: string;
  start: Float64Array;
  end: Float64Array;
  values: Float64Array;
}

interface Snapshot {
  universe: Universe;
  /** QQQ's id and ref (SPY's is fixed). */
  qqq: { id: string; ref: InstrumentRef };
  spy: InstrumentRef;
  /** VIX closes by day, from the store's index history. */
  vix: [string, number][];
  series: PackedSeries[];
  dataVersions: string[];
  warnings: string[];
  leftOutBars: { symbol: string; reason: string }[];
}

export interface Manifest {
  loadedAt: string;
  storeVersion: number | null;
  dataThrough: string | null;
  commit: string | null;
  firstDay: string;
  lastDay: string;
  sha256: string;
  members: number;
  membersWithBars: number;
  series: number;
  bars: number;
  vix: { first: string; last: string; days: number };
  leftOut: { symbol: string; reason: string }[];
  warnings: string[];
}

const DATA_FILE = 'snapshot.v8';
const MANIFEST_FILE = 'manifest.json';
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export const dailyKey = (instrumentId: string, adjustment: string = BACKTEST.adjustment) =>
  seriesKey({ instrumentId, interval: '1d', adjustment, session: 'regular' } as Parameters<
    typeof seriesKey
  >[0]);

/** Bars from FIRST_DAY at the latest and never after LAST_DAY. */
function cutBars(source: BarSource): BarSource {
  return {
    async getBars(request) {
      const to = request.to > LAST_DAY ? LAST_DAY : request.to;
      const series = await source.getBars({ ...request, to });
      return { ...series, bars: series.bars.filter((b) => b.start.slice(0, 10) <= LAST_DAY) };
    },
  };
}

/** The plans of every run of the study: S00511's own (it reads what the Longan drafts read) plus SPY and QQQ. */
export function studyPlans(u: Universe, qqqId: string): SeriesPlan[] {
  const inputs: BacktestInputs = studyInputs(WINDOWS[0].from, LAST_DAY, '10000');
  const plans = planSeries(s00511(), inputs, u.members);
  const extra = [SPY_ID, qqqId].map((instrumentId): SeriesPlan => ({
    spec: { instrumentId, interval: '1d', adjustment: BACKTEST.adjustment, session: 'regular' },
    from: FIRST_DAY,
    to: LAST_DAY,
  }));
  return [...plans, ...extra].map((p) => ({ ...p, from: p.from < FIRST_DAY ? p.from : FIRST_DAY }));
}

async function readMembers(sql: Sql): Promise<MemberRow[]> {
  return sql<MemberRow[]>`
    SELECT p.symbol, p.app_instrument_id AS "appInstrumentId", p.from_date::text AS "from",
           p.to_date::text AS "to", i.symbol AS "appSymbol", i.asset_class AS "assetClass"
      FROM store.membership_period p
      LEFT JOIN store.instrument i ON i.app_instrument_id = p.app_instrument_id
     WHERE p.group_id = 'sp500' AND p.from_date <= ${LAST_DAY}
       AND (p.to_date IS NULL OR p.to_date > ${WINDOWS[0].from})
     ORDER BY p.symbol, p.from_date`;
}

async function readInstrument(
  sql: Sql,
  symbol: string,
): Promise<{ id: string; ref: InstrumentRef }> {
  const rows = await sql<{ id: string; symbol: string; assetClass: string }[]>`
    SELECT app_instrument_id AS id, symbol, asset_class AS "assetClass"
      FROM store.instrument WHERE symbol = ${symbol} AND app_instrument_id IS NOT NULL`;
  const [row] = rows;
  if (!row || rows.length > 1)
    throw new Error(`The store has ${rows.length} instruments ${symbol}`);
  return { id: row.id, ref: { symbol: row.symbol, assetClass: row.assetClass, lotSize: '1' } };
}

async function readVix(sql: Sql, version: number | null): Promise<[string, number][]> {
  const rows = await sql<{ day: string; close: string }[]>`
    SELECT d->>0 AS day, d->>4 AS close
      FROM (SELECT days FROM store.index_history
             WHERE symbol = 'VIX' ${version === null ? sql`` : sql`AND version <= ${version}`}
             ORDER BY version DESC LIMIT 1) h, jsonb_array_elements(h.days) d
     WHERE d->>0 >= ${FIRST_DAY} AND d->>0 <= ${LAST_DAY}
     ORDER BY 1`;
  return rows.map((r) => {
    const close = Number(r.close);
    if (!(close > 0)) throw new Error(`VIX has no close on ${r.day}`);
    return [r.day, close];
  });
}

/** Reads the store once, at its newest finished version, and writes the snapshot into `dir`. */
export async function loadFromStore(dir: string, commit: string | null): Promise<Manifest> {
  const settings = await readStoreSettings(storeHome());
  const server = await instanceServer(resolveInstance(settings), defaultDeps(companionHome()));
  const sql = connect(server, STORE_DB, 4);
  try {
    await sql`SELECT set_config('default_transaction_read_only', 'on', false)`;
    const current = await currentStoreVersion(sql);
    const version = current?.version ?? null;
    const asOfVersion = () => version;
    const universe = universeOf(await readMembers(sql));
    const spy = await readInstrument(sql, 'SPY');
    if (spy.id !== SPY_ID) throw new Error(`SPY is ${spy.id} in the store`);
    const qqq = await readInstrument(sql, 'QQQ');
    const instruments = new Map([...universe.instruments, [SPY_ID, spy.ref], [qqq.id, qqq.ref]]);
    const source = withIndexHistory(
      createStoreHistory(sql, {
        rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
        openingAuctions: true,
        asOfVersion,
      }),
      createIndexStoreHistory(sql, { asOfVersion }),
    );
    const data = await loadData(
      cutBars(source),
      studyPlans(universe, qqq.id),
      instruments,
      undefined,
      new Set(universe.members),
    );
    const snapshot: Snapshot = {
      universe,
      qqq,
      spy: spy.ref,
      vix: await readVix(sql, version),
      series: [...data.series].map(([key, bars]) => packBars(key, bars)),
      dataVersions: data.dataVersions,
      warnings: data.warnings,
      leftOutBars: data.leftOut ?? [],
    };
    const bytes = serialize(snapshot);
    const withBars = new Set(
      snapshot.series.filter((s) => s.start.length > 0).map((s) => s.key.split('|')[0]),
    );
    const manifest: Manifest = {
      loadedAt: new Date().toISOString(),
      storeVersion: version,
      dataThrough: current?.dataThrough ?? null,
      commit,
      firstDay: FIRST_DAY,
      lastDay: LAST_DAY,
      sha256: sha256(bytes),
      members: universe.members.length,
      membersWithBars: universe.members.filter((m) => withBars.has(m)).length,
      series: snapshot.series.length,
      bars: snapshot.series.reduce((n, s) => n + s.start.length, 0),
      vix: {
        first: snapshot.vix[0]?.[0] ?? '',
        last: snapshot.vix.at(-1)?.[0] ?? '',
        days: snapshot.vix.length,
      },
      leftOut: [...universe.leftOut, ...snapshot.leftOutBars],
      warnings: snapshot.warnings,
    };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, DATA_FILE), bytes, { mode: 0o600 });
    await writeFile(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    await sql.end();
  }
}

export interface StudyData {
  manifest: Manifest;
  universe: Universe;
  spy: InstrumentRef;
  qqq: { id: string; ref: InstrumentRef };
  vix: Map<string, number>;
  data: LoadedData;
}

/** The snapshot, refused when its bytes are not the ones the manifest names. */
export async function readSnapshot(dir: string): Promise<StudyData> {
  const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')) as Manifest;
  const bytes = await readFile(join(dir, DATA_FILE));
  if (sha256(bytes) !== manifest.sha256) throw new Error('The snapshot has changed since its load');
  const s = deserialize(bytes) as Snapshot;
  return {
    manifest,
    universe: s.universe,
    spy: s.spy,
    qqq: s.qqq,
    vix: new Map(s.vix),
    data: {
      series: new Map(s.series.map((p) => [p.key, unpackBars(p)])),
      dataVersions: s.dataVersions,
      warnings: s.warnings,
    },
  };
}
