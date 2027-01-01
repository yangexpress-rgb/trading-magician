import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  AlpacaRequestError,
  createAlpacaHistory,
  fetchOptionBars,
  fetchOptionContracts,
  fetchOptionOpeningVwap,
  type AlpacaClient,
} from '@tm/alpaca';
import { regularSession, type BarRequest } from '@tm/domain';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VendorBar } from '../src/adjust';
import type {
  ChainDaysPage,
  ChainMirrorPage,
  ChainMirrorSource,
  Instrument,
  MembershipPeriod,
} from '../src/cloud';
import { coveragePush } from '../src/report';
import { runCompareFive } from '../src/compare-5m';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { runDrill } from '../src/drill';
import { exportCopy, importCopy } from '../src/export';
import { missingIntraday, readTickerRows } from '../src/intraday';
import { MIGRATIONS, TAGGED_TABLES } from '../src/migrations';
import { fetchOptions, lackingOptions, listedThrough } from '../src/options-store';
import { createStoreHistory, createStoreOptionsHistory, storeTransport } from '../src/read';
import {
  backfillDaily,
  backfillMinute,
  backfillOptions,
  mirrorChains,
  nightlyOptionsDue,
  updateNightly,
  updateOptionsNightly,
  type RunContext,
} from '../src/run';
import { scopeInstruments } from '../src/universe';
import type {
  IntradayTimeframe,
  IntradayVendor,
  MarketDataVendor,
  OptionsVendor,
  VendorAction,
  VendorOptionBar,
  VendorOptionContract,
} from '../src/vendor';

/**
 * 1-minute, 5-minute and options daily bars and the chain mirror (N818) end
 * to end on Postgres 18 (TEST_DATABASE_URL), in databases of their own,
 * against a stand-in for Alpaca: the store's answers go through the app's own
 * Alpaca code and must equal what that code makes of the stand-in's answers.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_intraday_${process.pid}`;
const RESTORED = `tm_market_store_intraday_restore_${process.pid}`;

// --- The stand-in's 1-minute bars: NVDA (10:1 split on 2024-06-10) and SPY ------------------

const DAYS = [
  '2024-05-30',
  '2024-05-31',
  '2024-06-03',
  '2024-06-07',
  '2024-06-10',
  '2024-06-11',
  '2024-07-01',
  '2024-07-02',
];
// UTC (New York is UTC-4 on all these days): pre-market, the open, gaps, the close, after hours.
const MINUTES = [
  '08:00',
  '13:29',
  '13:30',
  '13:31',
  '13:33',
  '13:34',
  '13:35',
  '13:41',
  '19:58',
  '19:59',
  '20:00',
  '20:04',
  '23:59',
];
const SYMBOLS = ['NVDA', 'SPY'];

function makeMinutes(symbol: string): VendorBar[] {
  const out: VendorBar[] = [];
  DAYS.forEach((day, d) => {
    MINUTES.forEach((hhmm, k) => {
      const preSplit = symbol === 'NVDA' && day < '2024-06-10';
      const base = symbol === 'NVDA' ? (preSplit ? 1200 : 120) : 530;
      // One minute trades at a fraction of a cent, as some do.
      const p = Number((base + d * 0.5 + k * 0.25 + (hhmm === '13:33' ? 0.0049 : 0)).toFixed(4));
      out.push({
        t: `${day}T${hhmm}:00Z`,
        o: p,
        h: Number((p + 0.5).toFixed(4)),
        l: Number((p - 0.25).toFixed(4)),
        c: Number((p + 0.25).toFixed(4)),
        v: 1000 + k * 10 + d,
        n: 10 + k,
        vw: Number((p + 0.1).toFixed(2)),
      });
    });
  });
  return out;
}
const minuteBars: Record<string, VendorBar[]> = Object.fromEntries(
  SYMBOLS.map((s) => [s, makeMinutes(s)]),
);

/** Alpaca's 5Min (or 30Min) bars as the stand-in builds them: `exact` VWAP, or `trades` (off in the last digits). */
function fiveOf(list: readonly VendorBar[], mode: 'exact' | 'trades', size = 300_000): VendorBar[] {
  const buckets = new Map<number, VendorBar[]>();
  for (const b of list) {
    const k = Math.floor(Date.parse(b.t) / size) * size;
    buckets.set(k, [...(buckets.get(k) ?? []), b]);
  }
  return [...buckets.entries()].map(([k, bs]) => {
    const v = bs.reduce((a, b) => a + b.v, 0);
    const pv = bs.reduce((a, b) => a.plus(new Decimal(b.v).times(b.vw!)), new Decimal(0));
    const vw = pv.div(v).toNumber();
    return {
      t: new Date(k).toISOString().replace('.000Z', 'Z'),
      o: bs[0]!.o,
      h: Math.max(...bs.map((b) => b.h)),
      l: Math.min(...bs.map((b) => b.l)),
      c: bs.at(-1)!.c,
      v,
      n: bs.reduce((a, b) => a + (b.n ?? 0), 0),
      vw: mode === 'exact' ? vw : Number((vw + 0.0013).toFixed(4)),
    };
  });
}

let fiveMode: 'exact' | 'trades' = 'exact';
const BUCKET_MS: Record<string, number> = { '5Min': 300_000, '15Min': 900_000, '30Min': 1_800_000 };
const barsOf = (symbol: string, timeframe: IntradayTimeframe | '15Min') =>
  timeframe === '1Min'
    ? (minuteBars[symbol] ?? [])
    : fiveOf(minuteBars[symbol] ?? [], fiveMode, BUCKET_MS[timeframe]);

/**
 * Alpaca's split adjustment of NVDA before 2024-06-10, every adjusted intraday price rounded as
 * its API answers (N843) and every later one untouched.
 */
const adjusted = (symbol: string, b: VendorBar): VendorBar => {
  const m = symbol === 'NVDA' && b.t < '2024-06-10' ? 10 : 1;
  const p = (x: number) => (m === 1 ? x : Math.round((x / m) * 100) / 100);
  return { t: b.t, o: p(b.o), h: p(b.h), l: p(b.l), c: p(b.c), v: b.v * m, n: b.n, vw: p(b.vw!) };
};

/** Bars in Alpaca's paging: symbols in order, oldest first, `limit` a page. */
function paged<T extends { t: string }>(
  bySymbol: [string, T[]][],
  limit: number,
  token: string | undefined,
): { bars: Record<string, T[]>; next_page_token: string | null } {
  const flat = bySymbol
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .flatMap(([s, list]) => list.map((b) => [s, b] as const));
  const at = token ? Number(token) : 0;
  const page = flat.slice(at, at + limit);
  const bars: Record<string, T[]> = {};
  for (const [s, b] of page) (bars[s] ??= []).push(b);
  return { bars, next_page_token: at + limit < flat.length ? String(at + limit) : null };
}

const vendorCalls: { timeframe: string; symbols: string[]; start: string }[] = [];
let failAfter: number | null = null;
const intradayVendor: IntradayVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async intradayBars(symbols, timeframe, start, end, onPage) {
    if (failAfter !== null && vendorCalls.length >= failAfter) throw new Error('Alpaca went away');
    vendorCalls.push({ timeframe, symbols: [...symbols], start });
    const within = (b: VendorBar) =>
      b.t >= start.replace('.000Z', 'Z') && Date.parse(b.t) <= Date.parse(end);
    let token: string | undefined;
    let requests = 0;
    do {
      const page = paged(
        symbols.map((s) => [s, barsOf(s, timeframe).filter(within)] as [string, VendorBar[]]),
        7,
        token,
      );
      requests += 1;
      await onPage(new Map(Object.entries(page.bars)));
      token = page.next_page_token ?? undefined;
    } while (token);
    return { requests };
  },
};

// --- Daily side (instruments, the NVDA split) ------------------------------------------------

const split: VendorAction = {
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
  payload: { id: 'nvda-split' },
};
const dailyVendor: MarketDataVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, _from, _to, adjustment) {
    const out = new Map<string, VendorBar[]>();
    for (const s of symbols)
      if (minuteBars[s])
        out.set(
          s,
          DAYS.map((d) => ({ t: `${d}T04:00:00Z`, o: 1, h: 1, l: 1, c: 1, v: 1, n: 1, vw: 1 })).map(
            (b) => (adjustment === 'raw' ? b : adjusted(s, b)),
          ),
        );
    return { data: out, requests: 1 };
  },
  async auctions() {
    return { data: new Map(), requests: 1 };
  },
  async corporateActions(symbols) {
    return { data: symbols.includes('NVDA') ? [split] : [], requests: 1 };
  },
  async listings() {
    return { data: [], requests: 0 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
};
const instruments: Instrument[] = ['NVDA', 'SPY', 'KO'].map((symbol, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i + 1}`,
  symbol,
  assetClass: symbol === 'SPY' ? 'etf' : 'stock',
  kind: 'tradable',
  displayName: symbol,
  venue: 'XNAS',
  currency: 'USD',
}));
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
    instrumentId: instruments[2]!.id,
    fromDate: '2016-01-04',
    toDate: null,
  },
];

// --- Options: SPY contracts (three expired, two active) and their bars -----------------------

const NOW = new Date('2024-07-03T02:00:00Z'); // 22:00 New York, 2024-07-02
const ASOF = '2024-07-02';
const contractList: VendorOptionContract[] = [
  ['SPY240315C00500000', '2024-03-15', 'call', '500'],
  ['SPY240315P00500000', '2024-03-15', 'put', '500'],
  ['SPY240419C00510000', '2024-04-19', 'call', '510'],
  ['SPY250117C00550000', '2025-01-17', 'call', '550'],
  ['SPY250117P00450000', '2025-01-17', 'put', '450'],
].map(([symbol, expiry, right, strike]) => ({
  symbol: symbol!,
  underlying: 'SPY',
  rootSymbol: 'SPY',
  expiry: expiry!,
  right: right as 'call' | 'put',
  strike: strike!,
  status: expiry! < ASOF ? 'inactive' : 'active',
  payload: {
    symbol,
    expiration_date: expiry,
    type: right,
    strike_price: strike,
    underlying_symbol: 'SPY',
    root_symbol: 'SPY',
    status: expiry! < ASOF ? 'inactive' : 'active',
  },
}));
const ob = (t: string, p: number): VendorOptionBar => ({
  t,
  o: p,
  h: p + 0.2,
  l: p - 0.1,
  c: p + 0.1,
  v: 12,
  n: 3,
  vw: p + 0.05,
});
const optionDaily: Record<string, VendorOptionBar[]> = {
  SPY240315C00500000: [ob('2024-03-01T05:00:00Z', 9.5), ob('2024-03-04T05:00:00Z', 10.25)],
  SPY240419C00510000: [ob('2024-04-01T04:00:00Z', 3.4)],
  SPY250117C00550000: [ob('2024-06-03T04:00:00Z', 7.1), ob('2024-07-01T04:00:00Z', 8.15)],
  SPY250117P00450000: [ob('2024-07-02T04:00:00Z', 2.05)],
};
const option30: Record<string, VendorOptionBar[]> = {
  SPY240315C00500000: [ob('2024-03-01T14:30:00Z', 9.5), ob('2024-03-01T15:00:00Z', 9.6)],
  SPY250117C00550000: [ob('2024-06-03T13:30:00Z', 7.1), ob('2024-06-03T14:00:00Z', 7.2)],
};
const dayOf = (t: string) => t.slice(0, 10);

const optionCalls: string[] = [];
const optionsVendor: OptionsVendor = {
  vendor: 'alpaca',
  optionsFeed: 'opra',
  async optionContracts(underlying, q, onPage) {
    optionCalls.push(`contracts ${underlying} ${q.status}`);
    if (underlying === 'BK')
      throw new AlpacaRequestError(422, 42210000, 'invalid underlying symbols: BK');
    if (underlying === 'ERR') throw new AlpacaRequestError(400, undefined, 'limit is invalid');
    const list = contractList.filter(
      (c) =>
        c.underlying === underlying &&
        c.status === q.status &&
        c.expiry >= q.expirationGte &&
        c.expiry <= q.expirationLte,
    );
    let requests = 0;
    for (let i = 0; i === 0 || i < list.length; i += 2) {
      requests += 1;
      await onPage(list.slice(i, i + 2));
    }
    return { requests };
  },
  async optionBars(symbols, timeframe, from, to, onPage) {
    optionCalls.push(`bars ${timeframe} ${symbols.length}`);
    const src = timeframe === '1Day' ? optionDaily : option30;
    const flat = symbols.flatMap((s) =>
      (src[s] ?? [])
        .filter((b) => dayOf(b.t) >= from && dayOf(b.t) <= to)
        .map((b) => [s, b] as const),
    );
    let requests = 0;
    for (let i = 0; i === 0 || i < flat.length; i += 3) {
      requests += 1;
      const m = new Map<string, VendorOptionBar[]>();
      for (const [s, b] of flat.slice(i, i + 3)) m.set(s, [...(m.get(s) ?? []), b]);
      await onPage(m);
    }
    return { requests };
  },
};

/** A stock bar with its keys in the order Alpaca's bars endpoint writes them (alphabetical). */
const alpacaKeys = (b: VendorBar): VendorBar => ({
  c: b.c,
  h: b.h,
  l: b.l,
  n: b.n,
  o: b.o,
  t: b.t,
  v: b.v,
  vw: b.vw,
});

/** The stand-in as Railway's AlpacaClient sees it: stock bars, auctions, option data. */
const railwayAlpaca = {
  async data(path: string, q: Record<string, string | number | undefined>) {
    if (path === '/v2/stocks/auctions') return { auctions: {}, next_page_token: null };
    if (path === '/v1beta1/options/bars') {
      const src = q.timeframe === '1Day' ? optionDaily : option30;
      const start = Date.parse(String(q.start));
      const end = Date.parse(String(q.end));
      const bars: Record<string, VendorOptionBar[]> = {};
      for (const s of String(q.symbols).split(',')) {
        const list = (src[s] ?? []).filter(
          (b) => Date.parse(b.t) >= start && Date.parse(b.t) <= end,
        );
        if (list.length) bars[s] = list;
      }
      return { bars, next_page_token: null };
    }
    const tf = String(q.timeframe) as IntradayTimeframe | '15Min';
    const start = Date.parse(String(q.start));
    const end = Date.parse(String(q.end));
    return paged(
      String(q.symbols)
        .split(',')
        .map((s) => [
          s,
          barsOf(s, tf)
            .filter((b) => Date.parse(b.t) >= start && Date.parse(b.t) <= end)
            .map((b) => (q.adjustment === 'split' ? adjusted(s, b) : b))
            .map(alpacaKeys),
        ]),
      Number(q.limit ?? 1000),
      q.page_token === undefined ? undefined : String(q.page_token),
    );
  },
  async trading(_method: string, path: string, opts: { query?: Record<string, unknown> }) {
    if (path !== '/v2/options/contracts') throw new Error(path);
    const q = opts.query ?? {};
    const list = contractList
      .filter(
        (c) =>
          c.underlying === q.underlying_symbols &&
          c.status === q.status &&
          c.expiry >= String(q.expiration_date_gte) &&
          c.expiry <= String(q.expiration_date_lte) &&
          (q.strike_price_gte === undefined || Number(c.strike) >= Number(q.strike_price_gte)) &&
          (q.strike_price_lte === undefined || Number(c.strike) <= Number(q.strike_price_lte)),
      )
      .map((c) => c.payload);
    return { option_contracts: list, next_page_token: null };
  },
} as unknown as AlpacaClient;

// --- The chain mirror's stand-in: two pages of recorded chains --------------------------------

const UNDER = '00000000-0000-4000-8000-000000000003';
const chainDay = (day: string, feed: string, bid: string) => ({
  underlyingId: UNDER,
  symbol: 'SPY',
  asOfDate: day,
  source: 'alpaca',
  feed,
  underlyingClose: '545.1',
  fileTimestamp: `${day}T20:00:00.000000Z`,
  fetchedAt: `${day}T21:30:00.000000Z`,
  dataVersion: `v-${day}`,
  contracts: [
    [
      'SPY250117C00550000',
      '2025-01-17',
      '550',
      'call',
      bid,
      '8.2',
      '8.15',
      12,
      100,
      day,
      '0.2',
      '0.5',
      '0.01',
      '0.3',
      '-0.02',
      '0.1',
      '8.1',
      null,
      null,
      null,
    ],
    [
      'SPY250117P00450000',
      '2025-01-17',
      '450',
      'put',
      '2',
      '2.1',
      '2.05',
      4,
      50,
      day,
      '0.25',
      '-0.2',
      '0.01',
      '0.2',
      '-0.01',
      '-0.05',
      '2.05',
      '0.24',
      '-0.21',
      '0.011',
    ],
  ] as ChainMirrorPage['rows'][number]['contracts'],
});
let chainPages: ChainMirrorPage[] = [];
const chainRequests: { cursor?: string; updatedSince?: string }[] = [];
let chainDays: ChainDaysPage['rows'] = [];
const daysAsked: [string, string][][] = [];
const chains: ChainMirrorSource = {
  async chainDaysPage() {
    return { dataset: 'option_chain_days', next: null, rows: chainDays };
  },
  async chainPage(request) {
    if (request.days) {
      daysAsked.push(request.days);
      return chainPage(
        request.days.map(([day]) => chainDay(day, 'cboe', '9.9')),
        null,
        'full',
      );
    }
    chainRequests.push({
      ...(request.cursor ? { cursor: request.cursor } : {}),
      ...(request.updatedSince ? { updatedSince: request.updatedSince } : {}),
    });
    const i = request.cursor ? Number(request.cursor) : 0;
    return chainPages[i]!;
  },
};
const chainPage = (
  rows: ChainMirrorPage['rows'],
  next: string | null,
  mode: 'full' | 'changed',
): ChainMirrorPage => ({
  dataset: 'option_chains',
  format: 1,
  mode,
  updatedSince: null,
  asOf: '2024-07-03T02:00:00.000Z',
  nextUpdatedSince: '2024-07-03T01:45:00.000Z',
  next,
  count: rows.length,
  digest: 'x',
  rows,
});

let sql: Sql;
const ctx = (): RunContext => ({
  sql,
  vendor: dailyVendor,
  intraday: intradayVendor,
  options: optionsVendor,
  chains,
  universe: { allInstruments: async () => instruments, membership: async () => periods },
  now: () => NOW,
  log: () => {},
  scopeFrom: '2024-05-30',
  minuteFrom: '2024-05-30',
  commit: 'test',
  concurrency: 2,
});
const rounding = { priceDecimals: 4, roundVolume: true };

async function dropDb(name: string) {
  const admin = connect(server!, 'postgres', 1);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe.skipIf(!server)('intraday, options and the chain mirror on Postgres (N818)', () => {
  beforeAll(async () => {
    await dropDb(DB);
    await dropDb(RESTORED);
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    expect(await migrate(sql)).toEqual(MIGRATIONS.map((m) => m.id));
    await backfillDaily(ctx(), { to: ASOF });
  });
  afterAll(async () => {
    await sql?.end();
    if (server) {
      await dropDb(DB);
      await dropDb(RESTORED);
    }
  });

  it('backfills 1-minute bars by symbol-month, resumes after a failure and asks nothing twice', async () => {
    failAfter = 1;
    await expect(backfillMinute(ctx(), { symbols: ['NVDA', 'SPY'], to: ASOF })).rejects.toThrow(
      'Alpaca went away',
    );
    const [failed] = await sql<{ status: string }[]>`
      SELECT status FROM store.store_version ORDER BY version DESC LIMIT 1`;
    expect(failed!.status).toBe('failed');
    const doneFirst = await sql<{ month: string }[]>`
      SELECT DISTINCT to_char(month, 'YYYY-MM') AS month FROM store.intraday_progress`;
    expect(doneFirst.length).toBe(1);
    failAfter = null;
    vendorCalls.length = 0;
    const r = await backfillMinute(ctx(), { symbols: ['NVDA', 'SPY'], to: ASOF });
    // Only the months not done were asked for.
    const asked = vendorCalls.map((c) => c.start.slice(0, 7)).sort();
    expect(asked).toHaveLength(2);
    expect(asked).not.toContain(doneFirst[0]!.month);
    expect(r).toMatchObject({ bar_1m: { units: 2 } });
    const [n] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.bar_1m_raw`;
    expect(Number(n!.n)).toBe(2 * DAYS.length * MINUTES.length);
    // Every row tagged with its batch, which names the same vendor and feed.
    for (const table of TAGGED_TABLES) {
      const [bad] = await sql.unsafe<{ n: string }[]>(
        `SELECT count(*) AS n FROM ${table} x LEFT JOIN store.fetch_batch b ON b.batch_id = x.batch_id
          WHERE b.batch_id IS NULL OR b.vendor <> x.vendor OR b.feed <> x.feed`,
      );
      expect(Number(bad!.n), table).toBe(0);
    }
    // A bar on 2024-05-31 20:04 New York lands in June's UTC partition (2024-06-01 00:04Z: no;
    // 23:59Z is still May 31): the partitions are by the bar's UTC month.
    const [parts] = await sql<{ n: string }[]>`
      SELECT count(*) AS n FROM store.bar_1m_raw_p202405`;
    expect(Number(parts!.n)).toBe(2 * 2 * MINUTES.length);
    // Idempotent: a third run asks for nothing and changes nothing.
    vendorCalls.length = 0;
    const again = await backfillMinute(ctx(), { symbols: ['NVDA', 'SPY'], to: ASOF });
    expect(vendorCalls).toEqual([]);
    expect(again).toMatchObject({ bar_1m: { units: 0, inserted: 0, changed: 0 } });
    const [cov] = await sql<{ rows: number; first_day: string; gaps: unknown[] }[]>`
      SELECT c.rows, c.first_day::text AS first_day, c.gaps FROM store.coverage c
        JOIN store.instrument i USING (instrument_id) WHERE i.symbol = 'SPY' AND c.series = 'bar_1m'`;
    expect(cov).toMatchObject({ rows: DAYS.length * MINUTES.length, first_day: '2024-05-30' });
    expect(cov!.gaps.length).toBeGreaterThan(0);
  });

  it('serves 1-minute bars in Alpaca’s shape and paging', async () => {
    const store = storeTransport(sql, { rounding, now: () => NOW });
    const q = {
      symbols: 'SPY,NVDA',
      timeframe: '1Min',
      start: '2024-06-07T00:00:00Z',
      end: '2024-06-12T00:00:00Z',
      adjustment: 'split',
      feed: 'sip',
      limit: 5,
      sort: 'asc',
    };
    const walk = async (client: Pick<AlpacaClient, 'data'>) => {
      const out: Record<string, unknown[]> = {};
      let token: string | undefined;
      let pages = 0;
      do {
        const r = await client.data<{
          bars: Record<string, unknown[]>;
          next_page_token: string | null;
        }>('/v2/stocks/bars', { ...q, page_token: token });
        pages += 1;
        for (const [s, list] of Object.entries(r.bars)) out[s] = [...(out[s] ?? []), ...list];
        token = r.next_page_token ?? undefined;
      } while (token);
      return { out, pages };
    };
    const a = await walk(railwayAlpaca);
    const b = await walk(store);
    expect(JSON.stringify(b.out)).toBe(JSON.stringify(a.out));
    expect(b.out.NVDA!.length).toBe(3 * MINUTES.length);
    expect(b.pages).toBeGreaterThanOrEqual(a.pages);
    // N844: hourly bars, built from the minutes, over the same small pages.
    fiveMode = 'exact';
    q.timeframe = '30Min';
    const hours = await walk(store);
    expect(JSON.stringify(hours.out)).toBe(JSON.stringify((await walk(railwayAlpaca)).out));
    expect(hours.pages).toBeGreaterThan(1);
  });

  // N955: 15- and 30-minute and 4-hour bars too, from the same minutes.
  it.each(['1m', '5m', '15m', '30m', '1h', '4h'] as const)(
    'serves %s bars from the stored 1-minute bars exactly as the app reads Alpaca’s',
    async (interval) => {
      fiveMode = 'exact';
      const railway = createAlpacaHistory(railwayAlpaca, { now: () => NOW, openingAuctions: true });
      const studio = createStoreHistory(sql, { rounding, now: () => NOW, openingAuctions: true });
      for (const adjustment of ['none', 'split_only'] as const) {
        const reqs: BarRequest[] = SYMBOLS.map((symbol) => ({
          instrumentId: symbol,
          symbol,
          assetClass: 'stock',
          interval,
          from: '2024-06-03',
          to: '2024-06-11',
          adjustment,
          session: 'regular',
        }));
        const a = await railway.getBarsMany!(reqs);
        const b = await studio.getBarsMany!(reqs);
        for (const [i, x] of a.entries()) {
          const y = b[i]!;
          if (x instanceof Error || y instanceof Error) throw x instanceof Error ? x : y;
          expect(y.bars.length).toBeGreaterThan(0);
          expect(JSON.stringify(y.bars)).toBe(JSON.stringify(x.bars));
          expect(y.dataVersion).toBe(x.dataVersion);
          expect(y.warnings).toEqual(x.warnings);
        }
      }
    },
  );

  it('refuses intraday bars it was not filled with instead of answering empty', async () => {
    const studio = createStoreHistory(sql, { rounding, now: () => NOW });
    const req: BarRequest = {
      instrumentId: 'x',
      symbol: 'SPY',
      assetClass: 'etf',
      interval: '5m',
      from: '2024-04-01',
      to: '2024-06-11',
      adjustment: 'none',
      session: 'regular',
    };
    await expect(studio.getBars(req)).rejects.toThrow();
    await expect(studio.getBars({ ...req, symbol: 'KO', from: '2024-06-03' })).rejects.toThrow();
    const store = storeTransport(sql, { rounding, now: () => NOW });
    await expect(
      store.data('/v2/stocks/bars', {
        symbols: 'KO',
        timeframe: '1Min',
        start: '2024-06-03T00:00:00Z',
        end: '2024-06-04T00:00:00Z',
      }),
    ).rejects.toThrow(/Not held by the market store: 1-minute bars for KO 2024-06/);
  });

  it('lacks nothing before Alpaca’s first day, which a warm-up may reach back over (N893)', async () => {
    expect(await missingIntraday(sql, 'bar_1m', [1], '2015-11-20', '2015-12-31')).toEqual([]);
    expect(await missingIntraday(sql, 'bar_1m', [1], '2015-11-20', '2016-02-10')).toEqual([
      { instrumentId: 1, month: '2016-01' },
      { instrumentId: 1, month: '2016-02' },
    ]);
  });

  it('compare-5m finds Alpaca’s 5Min bars differ; stored 5Min bars then match exactly', async () => {
    fiveMode = 'trades';
    const sample = await scopeInstruments(sql, SYMBOLS);
    const study = await runCompareFive(sql, intradayVendor, sample, {
      from: '2024-06-03',
      to: '2024-06-11',
    });
    expect(study.compared).toBeGreaterThan(0);
    expect(study.differing.vw).toBe(study.compared);
    expect(study.differing.o + study.differing.c + study.differing.v + study.differing.n).toBe(0);
    expect(study.recommended).toBe('stored');
    // N844: hourly bars measured the same way, all their prices equal.
    const hourly = await runCompareFive(
      sql,
      intradayVendor,
      sample,
      { from: '2024-06-03', to: '2024-06-11' },
      '30Min',
    );
    expect(hourly.compared).toBeGreaterThan(0);
    expect(hourly.compared).toBeLessThan(study.compared);
    expect(hourly.onlyAlpaca + hourly.onlyStore).toBe(0);
    expect(hourly.differing).toMatchObject({ o: 0, h: 0, l: 0, c: 0, v: 0, n: 0 });
    // The built bars carry the same prices; only the data version (a digest with VWAP) differs.
    const railway = createAlpacaHistory(railwayAlpaca, { now: () => NOW });
    const built = createStoreHistory(sql, { rounding, now: () => NOW, fiveMinute: 'aggregate' });
    const req: BarRequest = {
      instrumentId: 'x',
      symbol: 'NVDA',
      assetClass: 'stock',
      interval: '5m',
      from: '2024-06-07',
      to: '2024-06-10',
      adjustment: 'split_only',
      session: 'regular',
    };
    const a = await railway.getBars(req);
    const b = await built.getBars(req);
    expect(JSON.stringify(b.bars)).toBe(JSON.stringify(a.bars));
    expect(b.dataVersion).not.toBe(a.dataVersion);
    // Not filled with Alpaca's 5Min bars yet: `stored` refuses.
    const stored = createStoreHistory(sql, { rounding, now: () => NOW, fiveMinute: 'stored' });
    await expect(stored.getBars(req)).rejects.toThrow();
    await backfillMinute(ctx(), { symbols: SYMBOLS, to: ASOF, series: ['bar_5m'] });
    const c = await stored.getBars(req);
    expect(JSON.stringify(c.bars)).toBe(JSON.stringify(a.bars));
    expect(c.dataVersion).toBe(a.dataVersion);
    fiveMode = 'exact';
  });

  it('lists option contracts with paging and serves options history as Railway reads Alpaca', async () => {
    optionCalls.length = 0;
    const r = await backfillOptions(ctx(), { underlyings: ['SPY'], to: ASOF });
    expect(r).toMatchObject({ contracts: { contracts: 5, underlyings: 1 } });
    // Paging: three expired contracts in two pages, two active ones in one.
    const [pages] = await sql<{ requests: number }[]>`
      SELECT requests FROM store.fetch_batch WHERE endpoint = '/v2/options/contracts'`;
    expect(pages!.requests).toBe(3);
    const [held] = await sql<{ d: string; o: string }[]>`
      SELECT (SELECT count(*) FROM store.option_bar_1d_raw)::text AS d,
             (SELECT count(*) FROM store.option_bar_open30_raw)::text AS o`;
    expect(held).toEqual({ d: '6', o: '2' });
    const railway = {
      contracts: (q: Parameters<typeof fetchOptionContracts>[1]) =>
        fetchOptionContracts(railwayAlpaca, q),
      bars: (s: readonly string[], f: string, t: string) => fetchOptionBars(railwayAlpaca, s, f, t),
      openingVwap: (s: readonly string[], f: string, t: string) =>
        fetchOptionOpeningVwap(railwayAlpaca, s, f, t, (d) => regularSession(d)?.open),
    };
    const studio = createStoreOptionsHistory(sql, { now: () => NOW });
    for (const q of [
      { underlying: 'SPY', expirationGte: '2024-02-01', expirationLte: '2026-01-01' },
      {
        underlying: 'SPY',
        expirationGte: '2024-04-01',
        expirationLte: '2026-01-01',
        strikeGte: 480,
        strikeLte: 560,
      },
    ]) {
      expect(await studio.contracts(q)).toEqual(await railway.contracts(q));
    }
    const symbols = contractList.map((c) => c.symbol);
    expect(await studio.bars(symbols, '2024-02-23', ASOF)).toEqual(
      await railway.bars(symbols, '2024-02-23', ASOF),
    );
    const vwap = await studio.openingVwap(symbols, '2024-02-23', ASOF);
    expect(vwap).toEqual(await railway.openingVwap(symbols, '2024-02-23', ASOF));
    expect(vwap.get('SPY250117C00550000')?.get('2024-06-03')).toBeCloseTo(7.15, 10);
    // An underlying never listed is refused.
    await expect(
      studio.contracts({
        underlying: 'QQQ',
        expirationGte: '2024-02-01',
        expirationLte: '2025-01-01',
      }),
    ).rejects.toThrow(/Not held/);
    // Resumable: run again, no bar is asked for again (expired months are done).
    optionCalls.length = 0;
    await backfillOptions(ctx(), { underlyings: ['SPY'], to: ASOF });
    expect(optionCalls.filter((c) => c.startsWith('bars'))).toEqual([]);
  });

  it('leaves out a name Alpaca lists no options for, and goes on with the others (N869)', async () => {
    const lines: string[] = [];
    const r = await backfillOptions(
      { ...ctx(), log: (l) => lines.push(l) },
      { underlyings: ['BK', 'SPY'], to: ASOF },
    );
    expect(r.refused).toEqual(['BK']);
    expect(lines).toContain('Contracts BK: left out, Alpaca lists no options under this name.');
    const [v] = await sql<{ status: string; refused: string[] }[]>`
      SELECT status, detail->'contracts'->'refused' AS refused FROM store.store_version
       WHERE version = ${r.version}`;
    expect(v).toEqual({ status: 'done', refused: ['BK'] });
    // Not marked as listed: a back test on it is told the store lacks its options, and why.
    expect((await listedThrough(sql)).has('BK')).toBe(false);
    expect(await lackingOptions(sql, [{ underlying: 'BK', to: ASOF }], ASOF)).toEqual(['BK']);
    await expect(
      fetchOptions(sql, optionsVendor, ['BK'], { today: ASOF, to: ASOF, version: r.version }),
    ).rejects.toThrow('invalid underlying symbols: BK');
    // Any other refusal still stops the backfill.
    await expect(backfillOptions(ctx(), { underlyings: ['ERR', 'SPY'], to: ASOF })).rejects.toThrow(
      'limit is invalid',
    );
  });

  it('mirrors Railway’s recorded chains page by page, then only what changed', async () => {
    chainPages = [
      chainPage([chainDay('2024-07-01', 'opra', '8.1')], '1', 'full'),
      chainPage([chainDay('2024-07-02', 'cboe', '8.3')], null, 'full'),
    ];
    // Each page waits for the outlook windows first (N835).
    let waits = 0;
    const quiet = async () => {
      expect(chainRequests).toHaveLength(waits);
      waits += 1;
    };
    const r = await mirrorChains({ ...ctx(), quiet });
    expect(waits).toBe(2);
    expect(r).toMatchObject({ mode: 'full', pages: 2, days: 2, rows: 4 });
    expect(chainRequests).toEqual([{}, { cursor: '1' }]);
    chainPages = [chainPage([chainDay('2024-07-02', 'cboe', '8.4')], null, 'changed')];
    chainRequests.length = 0;
    const c = await mirrorChains(ctx());
    expect(c).toMatchObject({ mode: 'changed', days: 1 });
    expect(chainRequests).toEqual([{ updatedSince: '2024-07-03T01:45:00.000Z' }]);
    const rows = await sql<{ day: string; bid: string; origin_vendor: string; vendor: string }[]>`
      SELECT as_of_date::text AS day, bid::text AS bid, origin_vendor, vendor
        FROM store.option_chain_mirror WHERE option_right = 'call' ORDER BY as_of_date`;
    expect(rows).toEqual([
      { day: '2024-07-01', bid: '8.1', origin_vendor: 'alpaca', vendor: 'tm-cloud' },
      { day: '2024-07-02', bid: '8.4', origin_vendor: 'cboe', vendor: 'tm-cloud' },
    ]);
  });

  it('counts the chains per day, pulls only the days that differ, and keeps what Railway deleted (N991)', async () => {
    chainPages = [chainPage([], null, 'changed')];
    daysAsked.length = 0;
    // Railway no longer has July 1, holds July 2 as the store does, and has a July 3 the store lacks.
    chainDays = [
      ['2024-07-02', UNDER, 2, '2024-07-02T21:30:00.000000Z'],
      ['2024-07-03', UNDER, 2, '2024-07-03T21:30:00.000000Z'],
    ];
    const r = await mirrorChains(ctx(), { check: true });
    expect(r.check).toEqual({ compared: 2, copied: 1, rows: 2, kept: 1 });
    expect(daysAsked).toEqual([[['2024-07-03', UNDER]]]);
    const bids = async () =>
      (
        await sql<{ day: string; bid: string }[]>`
          SELECT as_of_date::text AS day, bid::text AS bid FROM store.option_chain_mirror
           WHERE option_right = 'call' ORDER BY as_of_date`
      ).map((x) => `${x.day} ${x.bid}`);
    expect(await bids()).toEqual(['2024-07-01 8.1', '2024-07-02 8.4', '2024-07-03 9.9']);
    // The same again: nothing differs. Another count or another recording time does.
    daysAsked.length = 0;
    expect((await mirrorChains(ctx(), { check: true })).check).toMatchObject({
      copied: 0,
      kept: 1,
    });
    expect(daysAsked).toEqual([]);
    chainDays = [
      ['2024-07-02', UNDER, 3, '2024-07-02T21:30:00.000000Z'],
      ['2024-07-03', UNDER, 2, '2024-07-03T22:00:00.000000Z'],
    ];
    expect((await mirrorChains(ctx(), { check: true })).check).toMatchObject({ copied: 2 });
    // A whole pull by hand takes nothing away either.
    chainPages = [chainPage([chainDay('2024-07-03', 'cboe', '9.9')], null, 'full')];
    await mirrorChains(ctx(), { full: true });
    expect(await bids()).toHaveLength(3);
    await sql`DELETE FROM store.option_chain_mirror WHERE as_of_date = '2024-07-03'`;
    chainDays = [];
  });

  it('extends every started dataset in the night’s two parts (N992)', async () => {
    vendorCalls.length = 0;
    optionCalls.length = 0;
    chainRequests.length = 0;
    chainPages = [chainPage([], null, 'changed')];
    const r = await updateNightly(ctx());
    expect(r.errors).toEqual([]);
    expect(r).toHaveProperty('bar_1m');
    expect(r).toHaveProperty('bar_5m');
    // The prices' version is finished before anything of the options is asked for.
    expect(r).not.toHaveProperty('options');
    expect(optionCalls).toEqual([]);
    expect(chainRequests).toEqual([]);
    const o = await updateOptionsNightly(ctx());
    expect(o.errors).toEqual([]);
    expect(o.version).toBeGreaterThan(r.version);
    expect(o).toHaveProperty('options');
    expect(o).toHaveProperty('option_chains');
    // Counted this week already.
    expect(o).not.toHaveProperty('option_chain_days');
    const [v] = await sql<{ kind: string; status: string }[]>`
      SELECT kind, status FROM store.store_version WHERE version = ${o.version}`;
    // Not an 'update': Pattern Lab's copy waits while one runs.
    expect(v).toEqual({ kind: 'backfill', status: 'done' });
    // KO, in scope with no 1-minute history, gets it; the others only the last days again.
    const ko = vendorCalls.filter((c) => c.symbols.includes('KO'));
    expect(ko.length).toBeGreaterThan(0);
    const held = vendorCalls.filter((c) => c.symbols.includes('NVDA') && c.timeframe === '1Min');
    expect(held.every((c) => c.start >= '2024-06-2')).toBe(true);
  });

  it('a failed options part is tried again alone, and the prices’ version stands (N992)', async () => {
    const lost: ChainMirrorSource = {
      ...chains,
      chainPage: () => Promise.reject(new Error('not answered in time')),
    };
    const o = await updateOptionsNightly({ ...ctx(), chains: lost });
    expect(o.errors).toEqual(['option_chains: not answered in time']);
    expect(o).toHaveProperty('options');
    const push = await coveragePush(sql, { now: NOW, commit: null });
    expect(push.nightOptions).toMatchObject({
      ok: false,
      error: 'option_chains: not answered in time',
    });
    // 22:30 New York of a night in the last day, its tries set by hand.
    const night = new Date(Date.now());
    night.setUTCHours(3, 30, 0, 0);
    if (night.getTime() > Date.now()) night.setUTCDate(night.getUTCDate() - 1);
    if (Date.now() - night.getTime() > 19 * 3600_000) return; // only inside the 20-hour lookback
    const at = (min: number) => new Date(night.getTime() + min * 60_000);
    await sql`UPDATE store.store_version SET started_at = ${at(-3000)}
      WHERE detail->>'dataset' = 'night-options'`;
    expect(await nightlyOptionsDue(sql, night)).toEqual({ due: true, why: 'first try tonight' });
    await sql`UPDATE store.store_version SET started_at = ${at(0)}, finished_at = ${at(5)}
      WHERE version = ${o.version}`;
    expect((await nightlyOptionsDue(sql, at(20))).why).toContain('waiting 30 minutes');
    expect(await nightlyOptionsDue(sql, at(40))).toEqual({ due: true, why: 'retry 2' });
    await sql`UPDATE store.store_version SET status = 'done' WHERE version = ${o.version}`;
    expect(await nightlyOptionsDue(sql, at(40))).toMatchObject({ due: false, settled: true });
    expect((await nightlyOptionsDue(sql, new Date('2024-06-14T17:00:00Z'))).due).toBe(false);
  });

  it('reads a page of hourly bars that covers hundreds of thousands of minutes (N863)', async () => {
    const undo = new Error('undo');
    await expect(
      sql.begin(async (tx) => {
        const [spy] = await tx<{ id: string }[]>`
          SELECT instrument_id AS id FROM store.instrument WHERE symbol = 'SPY'`;
        await tx`
          INSERT INTO store.bar_1m_raw
                 (instrument_id, ts, o, h, l, c, v, n, vw, vendor, feed, fetched_at, batch_id)
          SELECT ${spy!.id}, g, 1, 1, 1, 1, 1, 1, 1, b.vendor, b.feed, now(), b.batch_id
            FROM generate_series('2021-01-04T00:00Z'::timestamptz, '2021-07-31T23:59Z', '1 minute') g,
                 (SELECT vendor, feed, batch_id FROM store.fetch_batch LIMIT 1) b`;
        const rows = await readTickerRows(
          tx as unknown as Sql,
          'bar_1m',
          [Number(spy!.id)],
          Date.parse('2021-01-04T00:00Z'),
          Date.parse('2021-07-31T23:59Z'),
          300_030,
          true,
        );
        expect(rows).toHaveLength(300_030);
        expect(rows[0]?.ts).toBe(Date.parse('2021-01-04T00:00Z'));
        throw undo;
      }),
    ).rejects.toBe(undo);
  });

  it('exports and restores the new tables, and the drill removes Alpaca’s rows from them', async () => {
    const dir = await mkdtemp(`${tmpdir()}/ms-intraday-`);
    const e = await exportCopy(sql, dir, { now: NOW });
    await ensureDatabase(server!, RESTORED);
    const restored = connect(server!, RESTORED);
    try {
      await migrate(restored);
      const loaded = await importCopy(restored, e.path);
      for (const table of [
        'store.bar_1m_raw',
        'store.option_bar_1d_raw',
        'store.option_chain_mirror',
      ]) {
        const got = loaded.find((x) => x.table === table);
        const [a] = await sql.unsafe<{ n: string }[]>(`SELECT count(*) AS n FROM ${table}`);
        expect(got?.rows, table).toBe(Number(a!.n));
        expect(got!.rows, table).toBeGreaterThan(0);
      }
    } finally {
      await restored.end();
    }
    await sql.end();
    const drill = await runDrill(server!, {
      database: DB,
      vendor: 'alpaca',
      live: false,
      exportDirs: [],
    });
    for (const table of [
      'store.bar_1m_raw',
      'store.bar_5m_raw',
      'store.intraday_day',
      'store.intraday_progress',
      'store.option_contract',
      'store.option_bar_1d_raw',
      'store.option_bar_open30_raw',
      'store.option_progress',
    ]) {
      const t = drill.tables.find((x) => x.table === table);
      expect(t?.vendorBefore, table).toBeGreaterThan(0);
      expect(t?.after, table).toBe(0);
    }
    // The Alpaca-sourced recorded chain goes with Alpaca; CBOE's stays, tagged as the cloud's.
    const chain = drill.tables.find((x) => x.table === 'store.option_chain_mirror');
    expect(chain).toMatchObject({ before: 4, vendorBefore: 2, after: 2 });
    expect(drill.remaining.filter((x) => x.vendor === 'alpaca' || x.origin === 'alpaca')).toEqual(
      [],
    );
    expect(drill.remaining.find((x) => x.table === 'store.option_chain_mirror')).toEqual({
      table: 'store.option_chain_mirror',
      vendor: 'tm-cloud',
      origin: 'cboe',
      rows: 2,
    });
    sql = connect(server!, DB);
  });
});
