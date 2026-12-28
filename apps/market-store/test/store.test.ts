import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAlpacaHistory, type AlpacaClient } from '@tm/alpaca';
import { MarketStoreCoveragePush, type BarRequest } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VendorBar } from '../src/adjust';
import type { Instrument, MembershipPeriod, UniverseSource } from '../src/cloud';
import { coverageSummary } from '../src/coverage';
import {
  connect,
  currentStoreVersion,
  ensureDatabase,
  migrate,
  serverFromUrl,
  type Sql,
} from '../src/db';
import { runDrill } from '../src/drill';
import { exportCopy, exportDump, ExportRefused, importCopy } from '../src/export';
import { TAGGED_TABLES } from '../src/migrations';
import { feedDay } from '../src/factors';
import { recomputeFactors } from '../src/ingest';
import { createStoreHistory, dailyBars } from '../src/read';
import { checkGaps, gapList, unpricedEvents } from '../src/report';
import { backfillDaily, publishCoverage, updateNightly, type RunContext } from '../src/run';
import type { AuctionDay, MarketDataVendor, VendorAction } from '../src/vendor';

/**
 * The store end to end on a real Postgres 18 (TEST_DATABASE_URL), in databases of its own
 * (`tm_market_store_test_*`), against a stand-in for Alpaca and for the cloud.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_test_${process.pid}`;
const RESTORED = `tm_market_store_restore_${process.pid}`;

// --- The stand-in for Alpaca: NVDA (10:1 on 2024-06-10), KO (a dividend), SPY. -------------

const t = (day: string) => `${day}T04:00:00Z`;
const rawBars: Record<string, VendorBar[]> = {
  NVDA: [
    {
      t: t('2024-06-06'),
      o: 1240.48,
      h: 1255.87,
      l: 1183.2,
      c: 1209.98,
      v: 64910400,
      n: 1_200_000,
      vw: 1219.3,
    },
    {
      t: t('2024-06-07'),
      o: 1197.7,
      h: 1216.92,
      l: 1180.22,
      c: 1208.88,
      v: 41238580,
      n: 900_000,
      vw: 1201.01,
    },
    {
      t: t('2024-06-10'),
      o: 120.37,
      h: 123.1,
      l: 117.01,
      c: 121.79,
      v: 314162700,
      n: 2_000_000,
      vw: 120.5,
    },
    {
      t: t('2024-06-11'),
      o: 121.77,
      h: 122.87,
      l: 118.74,
      c: 120.91,
      v: 222551200,
      n: 1_800_000,
      vw: 120.6,
    },
  ],
  KO: [
    { t: t('2024-06-12'), o: 62.9, h: 63.3, l: 62.7, c: 63.01, v: 12_000_000, n: 90_000, vw: 63.0 },
    { t: t('2024-06-13'), o: 63.0, h: 63.1, l: 62.6, c: 62.83, v: 11_000_000, n: 80_000, vw: 62.9 },
    { t: t('2024-06-14'), o: 62.5, h: 62.6, l: 62.1, c: 62.4, v: 13_000_000, n: 85_000, vw: 62.3 },
  ],
  SPY: [
    {
      t: t('2024-06-10'),
      o: 533.18,
      h: 535.99,
      l: 532.57,
      c: 535.66,
      v: 35686100,
      n: 400_000,
      vw: 534.5,
    },
    {
      t: t('2024-06-11'),
      o: 534.07,
      h: 537.01,
      l: 532.05,
      c: 536.95,
      v: 36383400,
      n: 410_000,
      vw: 535.1,
    },
  ],
};
const auctionDays: Record<string, AuctionDay[]> = {
  NVDA: [
    {
      d: '2024-06-07',
      o: [
        { c: 'O', p: 1197.7, s: 2_000_000, x: 'Q' },
        { c: 'O', p: 1199, s: 5, x: 'P' },
      ],
      c: null,
    },
    { d: '2024-06-10', o: [{ c: 'Q', p: 120.4, s: 3_000_000, x: 'Q' }], c: null },
  ],
};
let actions: VendorAction[] = [
  {
    vendorActionId: 'nvda-split',
    kind: 'forward_split',
    symbol: 'NVDA',
    otherSymbol: null,
    exDate: '2024-06-10',
    recordDate: '2024-06-07',
    payableDate: '2024-06-07',
    processDate: '2024-06-10',
    oldRate: '1',
    newRate: '10',
    cashRate: null,
    payload: { id: 'nvda-split', symbol: 'NVDA', old_rate: 1, new_rate: 10, ex_date: '2024-06-10' },
  },
  {
    vendorActionId: 'ko-div',
    kind: 'cash_dividend',
    symbol: 'KO',
    otherSymbol: null,
    exDate: '2024-06-14',
    recordDate: '2024-06-14',
    payableDate: '2024-07-01',
    processDate: '2024-07-01',
    oldRate: null,
    newRate: null,
    cashRate: '0.485',
    payload: { id: 'ko-div', symbol: 'KO', rate: 0.485, ex_date: '2024-06-14' },
  },
];
/**
 * Alpaca's adjusted bars as the stand-in serves them: NVDA's 10:1 split on split and all, and
 * on all every cash dividend in `actions` under the bar's own symbol, at the close before its
 * ex-date; 4 decimals; keys in Alpaca's order (alphabetical).
 */
function alpacaBar(symbol: string, b: VendorBar, adjustment: string): VendorBar {
  const day = b.t.slice(0, 10);
  let m = 1;
  let vm = 1;
  if (adjustment === 'split' || adjustment === 'all') {
    if (symbol === 'NVDA' && day < '2024-06-10') {
      m /= 10;
      vm *= 10;
    }
  }
  if (adjustment === 'all') {
    for (const a of actions) {
      if (a.kind !== 'cash_dividend' || a.symbol !== symbol || !a.exDate || day >= a.exDate)
        continue;
      const prev = (rawBars[symbol] ?? []).filter((x) => x.t.slice(0, 10) < a.exDate!).at(-1);
      if (prev) m *= 1 - Number(a.cashRate) / prev.c;
    }
  }
  const p = (x: number) => (m === 1 ? x : Number((x * m).toFixed(4)));
  return {
    c: p(b.c),
    h: p(b.h),
    l: p(b.l),
    n: b.n,
    o: p(b.o),
    t: b.t,
    v: b.v * vm,
    vw: b.vw === undefined ? undefined : p(b.vw),
  };
}

let vendorRequests = 0;
const fakeVendor: MarketDataVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment) {
    vendorRequests += 1;
    const out = new Map<string, VendorBar[]>();
    for (const s of symbols) {
      const list = (rawBars[s] ?? [])
        .filter((b) => b.t.slice(0, 10) >= from && b.t.slice(0, 10) <= to)
        .map((b) => alpacaBar(s, b, adjustment));
      if (list.length) out.set(s, list);
    }
    return { data: out, requests: 1 };
  },
  async auctions(symbols) {
    vendorRequests += 1;
    return {
      data: new Map(symbols.filter((s) => auctionDays[s]).map((s) => [s, auctionDays[s]!])),
      requests: 1,
    };
  },
  async corporateActions(symbols) {
    vendorRequests += 1;
    return { data: actions.filter((a) => symbols.includes(a.symbol)), requests: 1 };
  },
  async listings(symbols) {
    return {
      data: symbols.includes('NVDA')
        ? [
            {
              symbol: 'NVDA',
              status: 'active',
              exchange: 'NASDAQ',
              name: 'NVIDIA Corporation',
              payload: { symbol: 'NVDA' },
            },
          ]
        : [],
      requests: 2,
    };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
};

const instruments: Instrument[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    symbol: 'NVDA',
    assetClass: 'stock',
    kind: 'tradable',
    displayName: 'NVIDIA',
    venue: 'XNAS',
    currency: 'USD',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    symbol: 'KO',
    assetClass: 'stock',
    kind: 'tradable',
    displayName: 'Coca-Cola',
    venue: 'XNYS',
    currency: 'USD',
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    symbol: 'SPY',
    assetClass: 'etf',
    kind: 'tradable',
    displayName: 'SPDR S&P 500',
    venue: 'ARCX',
    currency: 'USD',
  },
];
const periods: MembershipPeriod[] = [
  {
    groupId: 'sp500',
    symbol: 'NVDA',
    instrumentId: instruments[0]!.id,
    fromDate: '2016-01-04',
    toDate: null,
  },
  {
    groupId: 'sp500',
    symbol: 'KO',
    instrumentId: instruments[1]!.id,
    fromDate: '2016-01-04',
    toDate: null,
  },
  {
    groupId: 'sp500',
    symbol: 'GONE',
    instrumentId: null,
    fromDate: '2016-01-04',
    toDate: '2019-01-01',
  },
];
const universe: UniverseSource = {
  allInstruments: async () => instruments,
  membership: async () => periods,
};

const NOW = new Date('2024-06-15T03:00:00Z'); // 23:00 New York, 2024-06-14
const rounding = { priceDecimals: 4, roundVolume: true };

let sql: Sql;
const ctx = (): RunContext => ({
  sql,
  vendor: fakeVendor,
  universe,
  now: () => NOW,
  log: () => {},
  scopeFrom: '2024-06-03',
  commit: 'test',
});

async function dropDb(name: string) {
  const admin = connect(server!, 'postgres', 1);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe.skipIf(!server)('market store on Postgres', () => {
  beforeAll(async () => {
    await dropDb(DB);
    await dropDb(RESTORED);
    expect(await ensureDatabase(server!, DB)).toBe(true);
    expect(await ensureDatabase(server!, DB)).toBe(false);
    sql = connect(server!, DB);
    expect(await migrate(sql)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await migrate(sql)).toEqual([]);
  });
  afterAll(async () => {
    await sql?.end();
    if (server) {
      await dropDb(DB);
      await dropDb(RESTORED);
    }
  });

  it('backfills raw bars, auctions and actions, each row tagged with its batch', async () => {
    const r = await backfillDaily(ctx());
    expect(r.bars.inserted).toBe(9);
    expect(r.auctions.inserted).toBe(2);
    expect(r.coverage).toMatchObject({ instruments: 4, misses: 1 });
    for (const table of TAGGED_TABLES) {
      const [bad] = await sql.unsafe<{ n: string }[]>(
        `SELECT count(*) AS n FROM ${table} x LEFT JOIN store.fetch_batch b ON b.batch_id = x.batch_id
          WHERE b.batch_id IS NULL OR b.vendor <> x.vendor OR b.feed <> x.feed
             OR x.vendor IS NULL OR x.fetched_at IS NULL`,
      );
      expect(Number(bad!.n), table).toBe(0);
    }
    const tags = await sql<{ vendor: string; n: string }[]>`
      SELECT vendor, count(*) AS n FROM store.bar_1d_raw GROUP BY vendor`;
    expect(tags.map((x) => [x.vendor, Number(x.n)])).toEqual([['alpaca', 9]]);
    const listing = await sql<
      { status: string; vendor: string }[]
    >`SELECT status, vendor FROM store.vendor_listing`;
    expect(listing).toEqual([{ status: 'active', vendor: 'alpaca' }]);
    const [inst] = await sql<{ vendor: string }[]>`SELECT DISTINCT vendor FROM store.instrument`;
    expect(inst!.vendor).toBe('tm-cloud');
    // Raw numbers are kept as the vendor sent them.
    const [nv] = await sql<{ c: string; t: string }[]>`
      SELECT c::text AS c, t FROM store.bar_1d_raw WHERE symbol = 'NVDA' AND day = '2024-06-07'`;
    expect(nv).toEqual({ c: '1208.88', t: '2024-06-07T04:00:00Z' });
    // The newest day at least half the trading instruments hold (KO alone has 2024-06-14).
    expect(await currentStoreVersion(sql)).toMatchObject({ dataThrough: '2024-06-11' });
    const summary = await coverageSummary(sql, NOW);
    expect(summary.misses).toEqual([
      { symbol: 'GONE', reason: 'no bars from the vendor for this symbol in scope' },
    ]);
  });

  it('serves bars exactly as the app’s Alpaca history code would from Alpaca', async () => {
    // A stand-in for Alpaca answering raw and split-adjusted bars, the latter rounded to 4
    // decimals, and the auctions, as the real API would.
    const alpaca = {
      async data(path: string, q: Record<string, string>) {
        const symbols = q.symbols!.split(',');
        if (path === '/v2/stocks/auctions')
          return {
            auctions: Object.fromEntries(
              symbols.filter((s) => auctionDays[s]).map((s) => [s, auctionDays[s]]),
            ),
            next_page_token: null,
          };
        return {
          bars: Object.fromEntries(
            symbols.map((s) => [
              s,
              (rawBars[s] ?? []).map((b) => alpacaBar(s, b, q.adjustment ?? 'raw')),
            ]),
          ),
          next_page_token: null,
        };
      },
    } as unknown as AlpacaClient;
    const railway = createAlpacaHistory(alpaca, { now: () => NOW, openingAuctions: true });
    const studio = createStoreHistory(sql, { rounding, now: () => NOW, openingAuctions: true });
    for (const adjustment of ['none', 'split_only'] as const) {
      const req: BarRequest = {
        instrumentId: 'x',
        symbol: 'NVDA',
        assetClass: 'stock',
        interval: '1d',
        from: '2024-06-06',
        to: '2024-06-11',
        adjustment,
        session: 'regular',
      };
      const a = await railway.getBars(req);
      const b = await studio.getBars(req);
      expect(b.bars.length).toBe(4);
      expect(b.dataVersion).toBe(a.dataVersion);
      expect(b.warnings).toEqual(a.warnings);
      expect(JSON.stringify(b.bars)).toBe(JSON.stringify(a.bars));
    }
    const split = await dailyBars(sql, ['NVDA', 'SPY'], '2024-06-06', '2024-06-11', 'split_only', {
      rounding,
      now: () => NOW,
    });
    const nv = split.get('NVDA');
    if (!nv || nv instanceof Error) throw nv ?? new Error('no NVDA');
    expect(nv.bars.map((x) => x.close.toString())).toEqual([
      '120.998',
      '120.888',
      '121.79',
      '120.91',
    ]);
    expect(nv.bars[1]!.volume.toString()).toBe('412385800');
    // The official open replaces the first trade (N663), adjusted like the bar.
    expect(nv.bars[1]!.open.toString()).toBe('119.77');
    expect(nv.bars[2]!.open.toString()).toBe('120.4');
  });

  it('refuses adjusted bars it holds only raw, never computing them (N823)', async () => {
    const [nv] = await sql<{ id: string }[]>`
      SELECT instrument_id AS id FROM store.instrument WHERE symbol = 'NVDA'`;
    const kept = await sql`
      DELETE FROM store.bar_1d_adj WHERE instrument_id = ${nv!.id} AND adjustment = 'split'
      RETURNING *`;
    try {
      const r = await dailyBars(sql, ['NVDA'], '2024-06-06', '2024-06-11', 'split_only', {
        rounding,
        now: () => NOW,
      });
      const got = r.get('NVDA');
      expect(got).toBeInstanceOf(Error);
      // Refused (404, as for intraday bars not held), so the run fails instead of reading prices.
      expect(String(got)).toMatch(/NVDA/);
    } finally {
      await sql`INSERT INTO store.bar_1d_adj ${sql(kept as unknown as Record<string, unknown>[])}`;
    }
  });

  it('refuses a symbol it does not hold instead of answering empty', async () => {
    const r = await dailyBars(sql, ['NVDA', 'NOPE'], '2024-06-06', '2024-06-11', 'none', {
      rounding,
      now: () => NOW,
    });
    expect(r.get('NVDA')).not.toBeInstanceOf(Error);
    // The store's own words, not "Alpaca has no bars": Alpaca was not asked (N834).
    expect(String(r.get('NOPE'))).toMatch(/Mac Studio's market store does not hold NOPE yet/);
  });

  it('applies dividends on split_and_dividend', async () => {
    const r = await dailyBars(sql, ['KO'], '2024-06-12', '2024-06-14', 'split_and_dividend', {
      rounding,
      now: () => new Date('2024-06-15T03:00:00Z'),
    });
    const ko = r.get('KO');
    if (!ko || ko instanceof Error) throw ko ?? new Error('no KO');
    const f = 1 - 0.485 / 62.83;
    expect(ko.bars.map((b) => b.close.toNumber())).toEqual([
      Number((63.01 * f).toFixed(4)),
      Number((62.83 * f).toFixed(4)),
      62.4,
    ]);
  });

  it('records a dated re-adjustment when a factor set changes', async () => {
    actions = [
      ...actions,
      {
        vendorActionId: 'ko-div-2',
        kind: 'cash_dividend',
        symbol: 'KO',
        otherSymbol: null,
        exDate: '2024-06-13',
        recordDate: null,
        payableDate: null,
        processDate: null,
        oldRate: null,
        newRate: null,
        cashRate: '0.1',
        payload: { id: 'ko-div-2', rate: 0.1 },
      },
    ];
    const before = vendorRequests;
    const r = await updateNightly(ctx());
    expect(vendorRequests).toBeGreaterThan(before);
    expect(r.factors.readjusted).toBe(1);
    // Alpaca re-adjusted KO's split-and-dividend series: the store read its whole history again.
    expect(r.adjusted?.readjusted).toBe(1);
    const ko = await dailyBars(sql, ['KO'], '2024-06-12', '2024-06-14', 'split_and_dividend', {
      rounding,
      now: () => NOW,
    });
    const series = ko.get('KO');
    if (!series || series instanceof Error) throw series ?? new Error('no KO');
    expect(series.bars.map((b) => b.close.toNumber())).toEqual(
      rawBars.KO!.map((b) => alpacaBar('KO', b, 'all').c),
    );
    const rows = await sql<
      { from_set: number; to_set: number; affects_before: string; reason: string }[]
    >`
      SELECT r.from_set, r.to_set, r.affects_before::text AS affects_before, r.reason
        FROM store.readjustment r JOIN store.instrument i USING (instrument_id)
       WHERE i.symbol = 'KO' ORDER BY r.readjustment_id`;
    expect(rows.map((x) => [x.from_set, x.to_set])).toEqual([
      [null, 1],
      [1, 2],
    ]);
    expect(rows[1]!.affects_before).toBe('2024-06-13');
    // The old set is kept.
    const [sets] = await sql<{ n: string }[]>`
      SELECT count(*) AS n FROM store.factor_set s JOIN store.instrument i USING (instrument_id) WHERE i.symbol = 'KO'`;
    expect(Number(sets!.n)).toBe(2);
    const versions = await sql<{ kind: string; status: string }[]>`
      SELECT kind, status FROM store.store_version ORDER BY version`;
    expect(versions).toEqual([
      { kind: 'backfill', status: 'done' },
      { kind: 'update', status: 'done' },
    ]);
  });

  it('lists its gaps and unpriced events, checks the gaps and sends the summary (N835)', async () => {
    const restore = async () => {
      await sql`UPDATE store.coverage c SET gaps = '[]' FROM store.instrument i
                 WHERE i.instrument_id = c.instrument_id AND i.symbol = 'NVDA' AND c.series = 'bar_1d'`;
      await sql`UPDATE store.factor SET status = 'ok' WHERE status = 'unpriced'`;
    };
    await sql`UPDATE store.coverage c SET gaps = ${sql.json([['2024-06-07', '2024-06-12']])}
                FROM store.instrument i
               WHERE i.instrument_id = c.instrument_id AND i.symbol = 'NVDA' AND c.series = 'bar_1d'`;
    await sql`UPDATE store.factor f SET status = 'unpriced' FROM store.instrument i
               WHERE i.instrument_id = f.instrument_id AND i.symbol = 'NVDA'`;
    const kept = rawBars.NVDA!;
    try {
      const gaps = await gapList(sql);
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toMatchObject({
        symbol: 'NVDA',
        days: ['2024-06-07', '2024-06-10', '2024-06-11', '2024-06-12'],
      });

      // Alpaca now holds only one of the four days; another has an auction print and no bar.
      rawBars.NVDA = kept.filter((b) => b.t.startsWith('2024-06-10'));
      const checked = await checkGaps(fakeVendor, gaps);
      expect(checked.requests).toBe(2);
      expect(checked.checked[0]).toMatchObject({
        vendorHas: ['2024-06-10'],
        auctionOnly: ['2024-06-07'],
      });

      const known = await unpricedEvents(sql);
      expect(known).toEqual([
        {
          symbol: 'NVDA',
          day: '2024-06-10',
          event: 'forward split',
          reason: 'no usable close for the spun-off company',
          affectsBars: true,
        },
      ]);

      const sent: MarketStoreCoveragePush[] = [];
      const send = { publish: async (p: MarketStoreCoveragePush) => void sent.push(p) };
      expect(await publishCoverage({ ...ctx(), coverage: send })).toBeNull();
      const push = MarketStoreCoveragePush.parse(sent[0]);
      expect(push.datasets.find((d) => d.id === 'daily_bars')).toMatchObject({
        gapCount: 1,
        gapSample: [{ symbol: 'NVDA', from: '2024-06-07', to: '2024-06-12', days: 4 }],
      });
      expect(push.datasets.find((d) => d.id === 'adjustment_factors')).toMatchObject({
        knownCount: 1,
        known,
      });

      // A summary the app does not take fails no update: it is named, not thrown.
      const refuse = { publish: async () => Promise.reject(new Error('the app is away')) };
      expect(await publishCoverage({ ...ctx(), coverage: refuse })).toMatch(/the app is away/);
    } finally {
      rawBars.NVDA = kept;
      await restore();
    }
    expect(await gapList(sql)).toEqual([]);
    expect(await unpricedEvents(sql)).toEqual([]);
  });

  it('keeps a ticker renamed away to its own series: no successor actions (N822)', async () => {
    // KO is renamed to KOX on 2024-06-14 in Alpaca's actions, and KOX pays a large dividend that
    // day. The store's KO keeps reading KO's own series, so KOX's action is not KO's.
    actions = [
      ...actions,
      {
        vendorActionId: 'ko-rename',
        kind: 'name_change',
        symbol: 'KO',
        otherSymbol: 'KOX',
        exDate: '2024-06-14',
        recordDate: null,
        payableDate: null,
        processDate: '2024-06-14',
        oldRate: null,
        newRate: null,
        cashRate: null,
        payload: { id: 'ko-rename', old_symbol: 'KO', new_symbol: 'KOX' },
      },
      {
        vendorActionId: 'kox-div',
        kind: 'cash_dividend',
        symbol: 'KOX',
        otherSymbol: null,
        exDate: '2024-06-14',
        recordDate: null,
        payableDate: null,
        processDate: null,
        oldRate: null,
        newRate: null,
        cashRate: '5',
        payload: { id: 'kox-div', rate: 5 },
      },
    ];
    // A successor row as the first live backfill wrote it, before this fix: ignored, not deleted.
    const [batch] = await sql<{ batch_id: string }[]>`
      SELECT batch_id FROM store.fetch_batch ORDER BY batch_id LIMIT 1`;
    await sql`
      INSERT INTO store.symbol_history
        (instrument_id, symbol, valid_from, valid_to, vendor, feed, fetched_at, batch_id)
      SELECT instrument_id, 'KOX', '2024-06-14', NULL, 'alpaca', 'sip', now(), ${batch!.batch_id}
        FROM store.instrument WHERE symbol = 'KO'`;
    // And a successor's dividend the first backfill attached to KO: never applied.
    await sql`
      INSERT INTO store.corporate_action
        (vendor_action_id, kind, instrument_id, symbol, ex_date, cash_rate, payload,
         vendor, feed, fetched_at, batch_id)
      SELECT 'kox-div-old', 'cash_dividend', instrument_id, 'KOX', '2024-06-13', 3, '{}'::jsonb,
             'alpaca', 'sip', now(), ${batch!.batch_id}
        FROM store.instrument WHERE symbol = 'KO'`;
    const before = await dailyBars(sql, ['KO'], '2024-06-12', '2024-06-14', 'split_and_dividend', {
      rounding,
      now: () => NOW,
    });
    const r = await updateNightly(ctx());
    expect(r.factors.readjusted).toBe(0);
    const [last] = await sql<{ v: number }[]>`SELECT max(version) AS v FROM store.store_version`;
    const all = await recomputeFactors(sql, {
      version: last!.v,
      vendor: 'alpaca',
      feed: 'sip',
      asOf: '2024-06-14',
    });
    expect(all.readjusted).toBe(0);
    const after = await dailyBars(sql, ['KO'], '2024-06-12', '2024-06-14', 'split_and_dividend', {
      rounding,
      now: () => NOW,
    });
    const closes = (m: typeof before) => {
      const s = m.get('KO');
      if (!s || s instanceof Error) throw s ?? new Error('no KO');
      return s.bars.map((b) => b.close.toNumber());
    };
    expect(closes(after)).toEqual(closes(before));
    // No rename recorded for KO, and KOX was never asked for.
    const history = await sql<{ symbol: string }[]>`
      SELECT h.symbol FROM store.symbol_history h JOIN store.instrument i USING (instrument_id)
       WHERE i.symbol = 'KO' ORDER BY h.symbol`;
    expect(history.map((h) => h.symbol)).toEqual(['KO', 'KOX']);
    const kox = await sql`SELECT 1 FROM store.corporate_action WHERE vendor_action_id = 'kox-div'`;
    expect(kox).toHaveLength(0);
  });

  it('exports to COPY files and restores them exactly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-export-'));
    const r = await exportCopy(sql, dir, { now: NOW });
    expect(r.path).toContain('market_store-');
    await ensureDatabase(server!, RESTORED);
    const restored = connect(server!, RESTORED);
    try {
      await migrate(restored);
      const loaded = await importCopy(restored, r.path);
      for (const { table, rows } of loaded) {
        const [a] = await sql.unsafe<{ n: string }[]>(`SELECT count(*) AS n FROM ${table}`);
        expect(rows, table).toBe(Number(a!.n));
      }
      const read = await dailyBars(restored, ['NVDA'], '2024-06-06', '2024-06-11', 'split_only', {
        rounding,
        now: () => NOW,
      });
      const orig = await dailyBars(sql, ['NVDA'], '2024-06-06', '2024-06-11', 'split_only', {
        rounding,
        now: () => NOW,
      });
      expect(JSON.stringify(read.get('NVDA'))).toBe(JSON.stringify(orig.get('NVDA')));
    } finally {
      await restored.end();
    }
    await expect(exportCopy(sql, join('/Users/x/Dropbox', 'y'))).rejects.toBeInstanceOf(
      ExportRefused,
    );
    // pg_dump older than the server's 18 is refused (CI has 16 on the runner).
    await expect(
      exportDump(server!, DB, dir, { pgDump: '/nonexistent/pg_dump' }),
    ).rejects.toBeInstanceOf(ExportRefused);
  });

  it('runs the deletion drill on a copy, then for real', async () => {
    const exportDir = await mkdtemp(join(tmpdir(), 'ms-drill-'));
    await writeFile(join(exportDir, 'market_store-20240612T030000Z.dump'), 'x');
    await writeFile(join(exportDir, 'unrelated.txt'), 'kept');
    // A second, older export folder: the drill lists and wipes every folder the store used.
    const olderDir = await mkdtemp(join(tmpdir(), 'ms-drill-old-'));
    await writeFile(join(olderDir, 'market_store-20240101T030000Z.dump'), 'x');
    await sql.end();
    const copy = await runDrill(server!, {
      database: DB,
      vendor: 'alpaca',
      live: false,
      exportDirs: [exportDir, olderDir],
      now: () => NOW,
    });
    expect(copy.live).toBe(false);
    expect(copy.copyDropped).toBe(true);
    expect(copy.remaining.filter((r) => r.vendor === 'alpaca')).toEqual([]);
    expect(copy.remaining.map((r) => `${r.table}/${r.vendor}`).sort()).toEqual([
      'store.fetch_batch/tm-cloud',
      'store.instrument/tm-cloud',
      'store.membership_period/tm-cloud',
      'store.symbol_history/tm-cloud',
    ]);
    expect(copy.tables.find((x) => x.table === 'store.bar_1d_raw')).toMatchObject({
      before: 9,
      vendorBefore: 9,
      after: 0,
    });
    expect(copy.exportFolders).toEqual([
      { dir: exportDir, files: ['market_store-20240612T030000Z.dump'] },
      { dir: olderDir, files: ['market_store-20240101T030000Z.dump'] },
    ]);
    expect(copy.exportsWiped).toBe(false);
    // The store itself is untouched by a drill on a copy.
    sql = connect(server!, DB);
    const [held] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.bar_1d_raw`;
    expect(Number(held!.n)).toBe(9);
    expect(await readdir(exportDir)).toHaveLength(2);
    await sql.end();

    const live = await runDrill(server!, {
      database: DB,
      vendor: 'alpaca',
      live: true,
      exportDirs: [exportDir, olderDir],
    });
    expect(live.remaining.filter((r) => r.vendor === 'alpaca')).toEqual([]);
    expect(live.exportsWiped).toBe(true);
    expect(await readdir(exportDir)).toEqual(['unrelated.txt']);
    expect(await readdir(olderDir)).toEqual([]);
    sql = connect(server!, DB);
    const [gone] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.bar_1d_raw`;
    expect(Number(gone!.n)).toBe(0);
    // Instruments and membership (the app's, not the vendor's) stay.
    const [kept] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.instrument`;
    expect(Number(kept!.n)).toBe(4);
  });
});

/**
 * N825 (ADR 0223 decision 3, the reviewer's conditions on N823): a dividend whose ex-date falls
 * between two fetches. The nightly update must leave the adjusted series exactly as a fresh full
 * fetch would, never one new bar appended to a series adjusted on the older basis; and the
 * values it replaces stay readable as of the store version a back test recorded.
 */
describe.skipIf(!server)('adjusted series across an ex-date between fetches (N825)', () => {
  const NIGHTLY = `tm_market_store_n825_${process.pid}`;
  const FRESH = `tm_market_store_n825f_${process.pid}`;
  const pep: Instrument = {
    id: '00000000-0000-4000-8000-000000000009',
    symbol: 'PEP',
    assetClass: 'stock',
    kind: 'tradable',
    displayName: 'PepsiCo',
    venue: 'XNAS',
    currency: 'USD',
  };
  const pepUniverse: UniverseSource = {
    allInstruments: async () => [pep],
    membership: async () => [
      {
        groupId: 'sp500',
        symbol: 'PEP',
        instrumentId: pep.id,
        fromDate: '2016-01-04',
        toDate: null,
      },
    ],
  };
  const bar = (day: string, c: number): VendorBar => ({
    t: t(day),
    o: c - 0.5,
    h: c + 1,
    l: c - 1,
    c,
    v: 5_000_000,
    n: 40_000,
    vw: c - 0.1,
  });
  let now = new Date('2024-06-15T03:00:00Z'); // after the close of Friday 2024-06-14
  let nightly: Sql;
  let fresh: Sql;
  const pepCtx = (db: Sql): RunContext => ({
    sql: db,
    vendor: fakeVendor,
    universe: pepUniverse,
    now: () => now,
    log: () => {},
    scopeFrom: '2024-06-03',
    commit: 'test',
  });
  type Row = {
    adjustment: string;
    day: string;
    o: string;
    h: string;
    l: string;
    c: string;
    v: string;
    n: string;
    vw: string;
  };
  const stored = (db: Sql) =>
    db<Row[]>`
      SELECT a.adjustment, a.day::text AS day, a.o::text AS o, a.h::text AS h, a.l::text AS l,
             a.c::text AS c, a.v::text AS v, a.n::text AS n, a.vw::text AS vw
        FROM store.bar_1d_adj a JOIN store.instrument i USING (instrument_id)
       WHERE i.symbol = 'PEP' ORDER BY a.adjustment, a.day`;
  const closes = async (asOfVersion?: number) => {
    const got = await dailyBars(
      nightly,
      ['PEP'],
      '2024-06-10',
      '2024-06-17',
      'split_and_dividend',
      {
        rounding,
        now: () => now,
        ...(asOfVersion === undefined ? {} : { asOfVersion: () => asOfVersion }),
      },
    );
    const s = got.get('PEP');
    if (!s || s instanceof Error) throw s ?? new Error('no PEP');
    return s.bars.map((b) => b.close.toNumber());
  };

  beforeAll(async () => {
    rawBars.PEP = ['2024-06-10', '2024-06-11', '2024-06-12', '2024-06-13', '2024-06-14'].map(
      (d, i) => bar(d, 170 + i),
    );
    for (const name of [NIGHTLY, FRESH]) {
      await dropDb(name);
      await ensureDatabase(server!, name);
    }
    nightly = connect(server!, NIGHTLY);
    fresh = connect(server!, FRESH);
    await migrate(nightly);
    await migrate(fresh);
  });
  afterAll(async () => {
    delete rawBars.PEP;
    actions = actions.filter((a) => a.symbol !== 'PEP');
    await nightly?.end();
    await fresh?.end();
    if (server) for (const name of [NIGHTLY, FRESH]) await dropDb(name);
  });

  it('comes out of the nightly update the same as a fresh full fetch', async () => {
    // Fetch 1: Friday's close, no dividend yet.
    await backfillDaily(pepCtx(nightly));
    const v1 = (await currentStoreVersion(nightly))!.version;
    const before = await closes();
    expect(before).toEqual([170, 171, 172, 173, 174]);

    // Monday 2024-06-17 is the ex-date of a $2 dividend: Alpaca re-adjusts every earlier bar.
    rawBars.PEP!.push(bar('2024-06-17', 173));
    actions = [
      ...actions,
      {
        vendorActionId: 'pep-div',
        kind: 'cash_dividend',
        symbol: 'PEP',
        otherSymbol: null,
        exDate: '2024-06-17',
        recordDate: '2024-06-17',
        payableDate: '2024-06-28',
        processDate: '2024-06-28',
        oldRate: null,
        newRate: null,
        cashRate: '2',
        payload: { id: 'pep-div', rate: 2 },
      },
    ];
    now = new Date('2024-06-18T03:00:00Z');
    const r = await updateNightly(pepCtx(nightly));
    expect(r.adjusted?.readjusted).toBe(1);
    const v2 = (await currentStoreVersion(nightly))!.version;
    expect(v2).toBeGreaterThan(v1);

    // A fresh store fetching everything once, after the dividend.
    await backfillDaily(pepCtx(fresh));
    const afterNightly = await stored(nightly);
    expect(afterNightly).toEqual(await stored(fresh));
    expect(afterNightly).toHaveLength(12);
    // ... and both are Alpaca's own adjusted series, with no jump at the ex-date.
    const m = 1 - 2 / 174;
    expect(await closes()).toEqual([
      ...[170, 171, 172, 173, 174].map((c) => Number((c * m).toFixed(4))),
      173,
    ]);

    // Condition 3: the replaced values stay readable as of the version that read them.
    expect(await closes(v1)).toEqual(before);
    expect(await closes(v2)).toEqual(await closes());
    const prior = await nightly<{ n: string; version: string; replaced_in: string }[]>`
      SELECT count(*) AS n, min(version)::text AS version, min(replaced_in)::text AS replaced_in
        FROM store.bar_1d_adj_prior WHERE adjustment = 'all'`;
    expect(prior[0]).toEqual({ n: '5', version: String(v1), replaced_in: String(v2) });
    // The split-adjusted series did not change, so nothing of it was kept twice.
    const [split] = await nightly<{ n: string }[]>`
      SELECT count(*) AS n FROM store.bar_1d_adj_prior WHERE adjustment = 'split'`;
    expect(split!.n).toBe('0');
  });

  it("takes a dividend off the night before its ex-date, once the feed's date has come (N926)", async () => {
    // Thursday 2024-06-20, 23:00 New York: June 21 in UTC, so Alpaca's bars have Friday's off.
    rawBars.PEP!.push(bar('2024-06-18', 172), bar('2024-06-20', 175));
    actions = [
      ...actions,
      { ...actions.at(-1)!, vendorActionId: 'pep-div-2', exDate: '2024-06-21', cashRate: '1' },
    ];
    now = new Date('2024-06-21T03:00:00Z');
    const r = await updateNightly(pepCtx(nightly));
    expect(r.prices.check).toMatchObject({
      differing: 0,
      daily: { bars: 16 },
      known: { tolerance: { passed: true } },
    });
    const status = () =>
      nightly<{ ex_date: string; status: string }[]>`
        SELECT f.ex_date::text, f.status FROM store.factor f
          JOIN store.factor_set s USING (instrument_id, set_no)
         WHERE s.is_current AND f.ex_date = '2024-06-21'`;
    expect((await status()).map((x) => x.status)).toEqual(['ok']);

    // Before 8 pm in summer both dates are still the same, and the dividend waits.
    now = new Date('2024-06-20T23:30:00Z');
    await recomputeFactors(nightly, {
      version: (await currentStoreVersion(nightly))!.version,
      vendor: 'alpaca',
      feed: 'sip',
      asOf: feedDay(now),
    });
    expect((await status()).map((x) => x.status)).toEqual(['pending']);
  });
});
