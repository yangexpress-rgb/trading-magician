import type { BarRequest, HistoricalDataProvider } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IndexMirrorPage, IndexMirrorSource, MirrorIndexHistory } from '../src/cloud';
import { closeVersion, connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { runDrill } from '../src/drill';
import { createIndexStoreHistory, indicesBehind, withIndexHistory } from '../src/index-history';
import {
  indexCopyWait,
  mirrorIndices,
  nightlyDue,
  nightlyIndicesDue,
  type RunContext,
} from '../src/run';

/**
 * The indices' histories copied from Railway (N834) on a real Postgres
 * (TEST_DATABASE_URL), in a database of its own.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_index_${process.pid}`;

type FileHistory = Extract<MirrorIndexHistory, { kind: 'file' }>;
const vix = (days: FileHistory['days'], patch: Partial<FileHistory> = {}): FileHistory => ({
  kind: 'file',
  symbol: 'VIX',
  source: 'cboe',
  digest: `d${days.length}`,
  skipped: 0,
  closeOnly: false,
  fredByDesign: false,
  days,
  ...patch,
});
const JUN: FileHistory['days'] = [
  ['2024-06-11', '13.03', '13.33', '12.68', '12.85'],
  ['2024-06-12', '12.90', '12.92', '11.88', '12.04'],
  ['2024-06-13', '12.12', '12.50', '11.86', '11.94'],
];
const JUN14: FileHistory['days'][number] = ['2024-06-14', '12.05', '13.17', '12.03', '12.66'];
const spx: FileHistory = {
  ...vix(JUN.map(([d], i) => [d, `${5400 + i}`, `${5400 + i}`, `${5400 + i}`, `${5400 + i}`])),
  symbol: 'SPX',
  digest: 'spx1',
  closeOnly: true,
};
const ndx: FileHistory = {
  ...spx,
  symbol: 'NDX',
  digest: 'ndx1',
  source: 'fred',
  fredByDesign: true,
};
const fng: MirrorIndexHistory = {
  kind: 'platform',
  symbol: 'FNG',
  days: [
    { date: '2024-06-12', score: '45', rating: 'neutral', knownAt: '2024-06-12T22:00:00.000Z' },
    { date: '2024-06-13', score: '41', rating: 'fear', knownAt: '2024-06-13T22:00:00.000Z' },
  ],
};

let rows: MirrorIndexHistory[] = [];
const source: IndexMirrorSource = {
  async indexPage({ cursor }): Promise<IndexMirrorPage> {
    const at = cursor ? rows.findIndex((r) => r.symbol === cursor) + 1 : 0;
    const row = rows[at]!;
    return {
      dataset: 'index_history',
      next: at + 1 < rows.length ? row.symbol : null,
      rows: [row],
    };
  },
};

const NOW = new Date('2024-06-15T03:00:00Z'); // 23:00 New York, 2024-06-14
let sql: Sql;
const ctx = (): RunContext => ({
  sql,
  vendor: null as never,
  universe: null,
  indices: source,
  now: () => NOW,
  log: () => {},
  scopeFrom: '2024-06-03',
  commit: 'test',
});
const request = (patch: Partial<BarRequest> = {}): BarRequest => ({
  instrumentId: 'x',
  symbol: 'VIX',
  assetClass: 'index',
  interval: '1d',
  from: '2024-06-12',
  to: '2024-06-14',
  adjustment: 'split_and_dividend',
  session: 'regular',
  ...patch,
});

async function dropDb() {
  const admin = connect(server!, 'postgres', 1);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe.skipIf(!server)('index histories in the store (N834)', () => {
  let first = 0;
  let second = 0;
  beforeAll(async () => {
    await dropDb();
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
  });
  afterAll(async () => {
    await sql?.end();
    if (server) await dropDb();
  });

  it('refuses an index it was not given yet, naming the store', async () => {
    await expect(createIndexStoreHistory(sql).getBars(request())).rejects.toThrow(
      /Mac Studio's market store does not hold VIX/,
    );
    expect(await indicesBehind(sql, '2024-06-14')).toEqual(['VIX', 'SPX', 'NDX']);
  });

  it('copies every index and serves the bars, notes and data version Railway gives', async () => {
    rows = [vix(JUN), spx, ndx, fng];
    const r = await mirrorIndices(ctx());
    first = r.version;
    expect(r.failed).toEqual([]);
    expect(r.held.map((h) => [h.symbol, h.lastDay, h.changed])).toEqual([
      ['VIX', '2024-06-13', true],
      ['SPX', '2024-06-13', true],
      ['NDX', '2024-06-13', true],
      ['FNG', '2024-06-13', true],
    ]);
    const history = createIndexStoreHistory(sql, { now: () => NOW });
    const v = await history.getBars(request({ to: '2024-06-13' }));
    expect(v.bars.map((b) => [b.start, b.high.toString(), b.close.toString()])).toEqual([
      ['2024-06-12T13:30:00.000Z', '12.92', '12.04'],
      ['2024-06-13T13:30:00.000Z', '12.5', '11.94'],
    ]);
    expect(v.dataVersion).toBe('cboe-d3');
    expect(v.warnings).toEqual([
      "VIX is CBOE's end-of-day value, aligned to NYSE trading days (Source: Cboe Global Markets)",
    ]);
    const n = await history.getBars(request({ symbol: 'NDX', to: '2024-06-13' }));
    expect(n.dataVersion).toBe('fred-ndx1');
    expect(n.warnings[1]).toMatch(/comes from FRED \(NASDAQ100\), closes only/);
    const f = await history.getBars(request({ symbol: 'FNG', to: '2024-06-13' }));
    expect(f.dataVersion).toBe('cnn-2024-06-13-2');
    expect(f.bars.map((b) => b.end)).toEqual([
      '2024-06-12T22:00:00.000Z',
      '2024-06-13T22:00:00.000Z',
    ]);
    await expect(history.getBars(request({ interval: '5m' }))).rejects.toThrow(/daily bars only/);
  });

  it('says so when a run goes past the copy, and keeps a copy Railway could not refresh', async () => {
    const behind = await createIndexStoreHistory(sql, { now: () => NOW }).getBars(request());
    expect(behind.warnings.at(-1)).toMatch(/copy of VIX ends on 2024-06-13/);
    rows = [
      vix([...JUN, JUN14]),
      spx,
      { kind: 'error', symbol: 'NDX', error: 'FRED could not be reached for NDX' },
      fng,
    ];
    const r = await mirrorIndices(ctx());
    second = r.version;
    expect(r.failed).toEqual([{ symbol: 'NDX', error: 'FRED could not be reached for NDX' }]);
    expect(r.held.filter((h) => h.changed).map((h) => h.symbol)).toEqual(['VIX']);
    const now = createIndexStoreHistory(sql, { now: () => NOW });
    expect((await now.getBars(request())).bars).toHaveLength(3);
    expect((await now.getBars(request({ symbol: 'NDX' }))).bars).toHaveLength(2);
    expect(await indicesBehind(sql, '2024-06-14')).toEqual(['SPX', 'NDX']);
  });

  it('reads a run’s own store version after a newer copy came in', async () => {
    const at = (version: number) =>
      createIndexStoreHistory(sql, { now: () => NOW, asOfVersion: () => version });
    expect((await at(first).getBars(request())).dataVersion).toBe('cboe-d3');
    expect((await at(second).getBars(request())).dataVersion).toBe('cboe-d4');
    await expect(at(first - 1).getBars(request())).rejects.toThrow(/does not hold VIX/);
  });

  it('takes indices from the copies and everything else from the stocks, in order', async () => {
    const asked: string[] = [];
    const stocks: HistoricalDataProvider = {
      id: 'alpaca',
      intervals: ['1d'],
      getBars: async (r) => ({ bars: [], dataVersion: r.symbol, warnings: [] }),
      getBarsMany: async (rs) => {
        asked.push(...rs.map((r) => r.symbol));
        return rs.map((r) => ({ bars: [], dataVersion: r.symbol, warnings: [] }));
      },
    };
    const both = withIndexHistory(stocks, createIndexStoreHistory(sql, { now: () => NOW }));
    const got = await both.getBarsMany!([
      request({ symbol: 'SPY', assetClass: 'etf' }),
      request(),
      request({ symbol: 'KO', assetClass: 'stock' }),
      request({ symbol: 'NOPE' }),
    ]);
    expect(asked).toEqual(['SPY', 'KO']);
    expect(got.map((x) => (x instanceof Error ? x.message : x.dataVersion))).toEqual([
      'SPY',
      'cboe-d4',
      'KO',
      'CBOE has no index history for NOPE',
    ]);
  });

  it('copies again the same night only after the update, and never counts as the update', async () => {
    const night = new Date(Date.now());
    night.setUTCHours(3, 30, 0, 0); // 22:30 or 23:30 New York
    if (night.getTime() > Date.now()) night.setUTCDate(night.getUTCDate() - 1);
    await sql`UPDATE store.store_version SET started_at = ${night}`;
    const inWindow = Date.now() - night.getTime() < 20 * 3600_000;
    expect((await nightlyDue(sql, night)).due).toBe(true);
    expect(await nightlyIndicesDue(sql, night)).toEqual([]);
    const [v] = await sql<{ version: string }[]>`
      INSERT INTO store.store_version (kind, detail) VALUES ('update', '{}') RETURNING version`;
    await closeVersion(sql, Number(v!.version), 'done');
    await sql`UPDATE store.store_version SET started_at = ${night} WHERE version = ${v!.version}`;
    if (!inWindow) return;
    expect((await nightlyDue(sql, night)).due).toBe(false);
    expect(await nightlyIndicesDue(sql, night)).toEqual(['VIX', 'SPX', 'NDX']);
    expect(await nightlyIndicesDue(sql, new Date('2024-06-14T17:00:00Z'))).toEqual([]);
  });

  it('waits 30 minutes after a failed try before the next', async () => {
    const night = new Date(Date.now());
    night.setUTCHours(3, 30, 0, 0); // 22:30 or 23:30 New York
    if (night.getTime() > Date.now()) night.setUTCDate(night.getUTCDate() - 1);
    if (Date.now() - night.getTime() > 19 * 3600_000) return; // only inside the 20-hour lookback
    await sql`UPDATE store.store_version SET status = 'stopped' WHERE kind = 'update'`;
    const [v] = await sql<{ version: string }[]>`
      INSERT INTO store.store_version (kind, detail) VALUES ('update', '{}') RETURNING version`;
    const ended = new Date(night.getTime() + 10 * 60_000);
    await sql`UPDATE store.store_version SET started_at = ${night}, finished_at = ${ended},
      status = 'failed' WHERE version = ${v!.version}`;
    const soon = await nightlyDue(sql, new Date(ended.getTime() + 20 * 60_000));
    expect(soon.due).toBe(false);
    expect(soon.why).toContain('waiting 30 minutes');
    const later = await nightlyDue(sql, new Date(ended.getTime() + 30 * 60_000));
    expect(later).toEqual({ due: true, why: 'retry 2' });
    await sql`UPDATE store.store_version SET status = 'stopped' WHERE version = ${v!.version}`;
  });

  it('copies the index histories again only 30 minutes after the last copy of the night', async () => {
    const night = new Date(Date.now());
    night.setUTCHours(3, 30, 0, 0); // 22:30 or 23:30 New York
    if (night.getTime() > Date.now()) night.setUTCDate(night.getUTCDate() - 1);
    if (Date.now() - night.getTime() > 19 * 3600_000) return; // only inside the 20-hour lookback
    await sql`UPDATE store.store_version SET status = 'stopped'
      WHERE kind = 'update' AND detail->>'dataset' = 'index_history'`;
    expect(await indexCopyWait(sql, night)).toBe(0); // the first copy goes at once
    const [v] = await sql<{ version: string }[]>`
      INSERT INTO store.store_version (kind, detail)
      VALUES ('update', '{"dataset":"index_history"}') RETURNING version`;
    const ended = new Date(night.getTime() + 5 * 60_000);
    await sql`UPDATE store.store_version SET started_at = ${night}, finished_at = ${ended},
      status = 'failed' WHERE version = ${v!.version}`;
    expect(await indexCopyWait(sql, new Date(ended.getTime() + 10 * 60_000))).toBe(20);
    expect(await indexCopyWait(sql, new Date(ended.getTime() + 30 * 60_000))).toBe(0);
    await sql`UPDATE store.store_version SET status = 'done' WHERE version = ${v!.version}`;
    expect(await indexCopyWait(sql, new Date(ended.getTime() + 29 * 60_000))).toBe(1);
  });

  it('lets one owner’s data be deleted alone', async () => {
    await sql.end();
    const drill = await runDrill(server!, {
      database: DB,
      vendor: 'cboe',
      live: false,
      exportDirs: [],
    });
    expect(drill.tables.find((x) => x.table === 'store.index_history')).toMatchObject({
      vendorBefore: 3,
      after: 2,
    });
    sql = connect(server!, DB);
  });
});
