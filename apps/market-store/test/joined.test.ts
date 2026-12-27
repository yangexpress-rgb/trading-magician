import { tradingDays, type BarRequest } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VendorBar } from '../src/adjust';
import type { Instrument } from '../src/cloud';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { indexDays } from '../src/index-days';
import { applySources } from '../src/joined';
import { createStoreHistory } from '../src/read';
import { backfillDaily, backfillMinute, updateNightly, type RunContext } from '../src/run';
import type { IntradayVendor, MarketDataVendor, VendorAction } from '../src/vendor';

/**
 * A company that Alpaca keeps under two tickers (N880), on a real Postgres. Coterra has CTRA from
 * 2021-10-04 and was Cabot (COG) before. Asked by ticker, Alpaca gives Contura Energy's bars for
 * CTRA's earlier days; `joined` turns on what `sourcedData` in @tm/alpaca answers in their place.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_joined_${process.pid}`;
const FROM = '2021-09-01';
const JOIN = '2021-10-04';
const TO = '2021-10-14';
let joined = false;

const bar = (day: string, c: number): VendorBar => ({
  t: `${day}T04:00:00Z`,
  o: c,
  h: c + 0.5,
  l: c - 0.5,
  c,
  v: 1_000,
  n: 10,
  vw: c,
});
const series = (from: string, to: string, c: number) =>
  tradingDays(from, to).map((d, i) => bar(d, c + (i % 5) / 10));
const CONTURA = series(FROM, '2021-10-01', 50);
const CABOT = series(FROM, '2021-10-01', 21);
const COTERRA = series(JOIN, TO, 22);
const barsOf = (symbol: string): VendorBar[] =>
  symbol === 'CTRA'
    ? [...(joined ? CABOT : CONTURA), ...COTERRA]
    : symbol === 'COG'
      ? CABOT
      : symbol === 'SPY'
        ? series(FROM, TO, 430)
        : [];

/** Cabot paid a dollar under its own ticker; Alpaca lists one of Contura's under CTRA. */
const DIVIDEND = '2021-09-15';
const base = {
  otherSymbol: null,
  recordDate: null,
  payableDate: null,
  processDate: null,
  oldRate: null,
  newRate: null,
};
const ACTIONS: VendorAction[] = [
  { ...base, symbol: 'COG', exDate: DIVIDEND, cashRate: '1', vendorActionId: 'cabot' },
  { ...base, symbol: 'CTRA', exDate: '2021-09-20', cashRate: '5', vendorActionId: 'contura' },
].map((a) => ({ ...a, kind: 'cash_dividend', payload: {} }));

/** The dividend that is in a ticker's adjusted bars. */
const paid = (symbol: string) =>
  symbol === 'COG' || (symbol === 'CTRA' && joined)
    ? { ex: DIVIDEND, cash: 1 }
    : symbol === 'CTRA'
      ? { ex: '2021-09-20', cash: 5 }
      : null;

const vendor: MarketDataVendor & IntradayVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment, on) {
    const data = new Map(
      symbols.map((s) => {
        // As of a day before the join, Cabot is COG.
        const all = on && s === 'CTRA' ? COTERRA : barsOf(s);
        const event = paid(s);
        const before = event && all.filter((b) => b.t.slice(0, 10) < event.ex).at(-1);
        return [
          s,
          all
            .filter((b) => b.t.slice(0, 10) >= from && b.t.slice(0, 10) <= to)
            .map((b) => {
              if (adjustment !== 'all' || !event || !before || b.t.slice(0, 10) >= event.ex)
                return b;
              const px = (x: number) => Number((x * (1 - event.cash / before.c)).toFixed(2));
              return { ...b, o: px(b.o), h: px(b.h), l: px(b.l), c: px(b.c), vw: px(b.c) };
            }),
        ];
      }),
    );
    return { data, requests: 1 };
  },
  async auctions() {
    return { data: new Map(), requests: 1 };
  },
  async corporateActions(symbols, from, to) {
    const data = ACTIONS.filter(
      (a) => symbols.includes(a.symbol) && a.exDate! >= from && a.exDate! <= to,
    );
    return { data, requests: 1 };
  },
  async listings() {
    return { data: [], requests: 1 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
  async intradayBars(symbols, _timeframe, start, end, onPage) {
    await onPage(
      new Map(
        symbols.map((s) => [
          s,
          barsOf(s)
            // Contura traded in a minute in which Cabot did not.
            .flatMap((b) =>
              (b.c > 40 && s === 'CTRA' ? ['14:30', '14:45'] : ['14:30', '14:31']).map((at) => ({
                ...b,
                t: `${b.t.slice(0, 10)}T${at}:00Z`,
              })),
            )
            .filter(
              (b) => Date.parse(b.t) >= Date.parse(start) && Date.parse(b.t) <= Date.parse(end),
            ),
        ]),
      ),
    );
    return { requests: 1 };
  },
};

const app = (n: number, symbol: string, assetClass = 'stock'): Instrument => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  symbol,
  assetClass,
  kind: 'tradable',
  displayName: symbol,
  venue: 'XNYS',
  currency: 'USD',
});
const instruments = [app(1, 'CTRA'), app(2, 'SPY', 'etf')];

let sql: Sql;
let now = new Date('2021-10-15T03:00:00Z');
const ctx = (): RunContext => ({
  sql,
  vendor,
  intraday: vendor,
  universe: {
    allInstruments: async () => instruments,
    membership: async () => [
      {
        groupId: 'sp500',
        symbol: 'COG',
        instrumentId: instruments[0]!.id,
        fromDate: '2016-01-04',
        toDate: JOIN,
      },
      {
        groupId: 'sp500',
        symbol: 'CTRA',
        instrumentId: instruments[0]!.id,
        fromDate: JOIN,
        toDate: null,
      },
    ],
    labTickers: [
      { symbol: 'COG', assetClass: 'stock' },
      { symbol: 'LB', assetClass: 'stock' },
    ],
  },
  now: () => now,
  log: () => {},
  scopeFrom: FROM,
  minuteFrom: FROM,
  commit: 'test',
});

async function dropDb() {
  const admin = connect(server!, 'postgres', 1);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).finally(() => admin.end());
}

async function read(interval: '1d' | '5m', adjustment: BarRequest['adjustment']) {
  const history = createStoreHistory(sql, {
    rounding: { priceDecimals: 4, roundVolume: true },
    now: () => now,
  });
  const { bars } = await history.getBars({
    instrumentId: 'x',
    symbol: 'CTRA',
    assetClass: 'stock',
    interval,
    // The first evening's hours fall in a month the store was not asked for.
    from: interval === '5m' ? '2021-09-02' : FROM,
    to: TO,
    adjustment,
    session: 'regular',
  });
  return bars.map((b) => [b.start.slice(0, 10), b.close.toNumber()] as const);
}

const holding = () => sql<
  { symbol: string; scope: boolean; first: string; last: string; n: number }[]
>`
  SELECT i.symbol, i.in_scope AS scope, min(b.day)::text AS first, max(b.day)::text AS last,
         count(*)::int AS n
    FROM store.bar_1d_raw b JOIN store.instrument i USING (instrument_id)
   WHERE i.symbol LIKE 'CTRA%' GROUP BY 1, 2 ORDER BY 1`;

describe.skipIf(!server)('a company under two tickers gets its own days (N880)', () => {
  beforeAll(async () => {
    await dropDb();
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    await backfillDaily(ctx());
    await backfillMinute(ctx());
  });
  afterAll(async () => {
    await sql?.end();
    if (server) await dropDb();
  });

  const days = () => indexDays(sql, vendor, { from: FROM, to: TO, by: 'app' });

  it('the index test names the days that are another company’s', async () => {
    const r = await days();
    expect(r.ranges).toMatchObject([
      { symbol: 'COG', heldAs: 'CTRA', finding: 'other prices', from: FROM, to: '2021-10-01' },
    ]);
    expect((await read('1d', 'none'))[0]).toEqual([FROM, 50]);
  });

  it('moves the other company’s days aside and reads the company’s, minutes included', async () => {
    joined = true;
    const r = await applySources(ctx(), ['CTRA', 'DAY']);
    expect(new Map(r.companies.map((c) => [c.symbol, c.moved]))).toEqual(
      new Map([
        ['CTRA', { symbol: 'CTRA.2021', dailyBars: CONTURA.length }],
        ['DAY', null],
      ]),
    );
    expect(r.everyStock.open).toEqual([]);
    expect(await holding()).toEqual([
      { symbol: 'CTRA', scope: true, first: FROM, last: TO, n: CABOT.length + COTERRA.length },
      { symbol: 'CTRA.2021', scope: false, first: FROM, last: '2021-10-01', n: CONTURA.length },
    ]);
    const daily = await read('1d', 'none');
    expect(daily[0]).toEqual([FROM, 21]);
    expect(daily).toHaveLength(CABOT.length + COTERRA.length);
    // Cabot's dividend counts, the one Alpaca lists under CTRA for that month does not.
    const adjusted = await read('1d', 'split_and_dividend');
    expect(adjusted[0]![1]).toBeCloseTo(21 * (1 - 1 / 21.4), 1);
    expect(adjusted.find(([d]) => d === '2021-09-16')![1]).toBe(
      daily.find(([d]) => d === '2021-09-16')![1],
    );
    // One 5-minute bar a day: none of Contura's quarter to eleven is left.
    const minutes = await read('5m', 'none');
    expect(minutes).toHaveLength(daily.length - 1);
    expect(minutes[0]![1]).toBe(21.1);
    expect((await days()).ranges).toEqual([]);
  });

  it('gives a ticker’s former company its own days under that ticker (N910)', async () => {
    const id = async () =>
      (
        await sql<{ id: string }[]>`
          SELECT instrument_id AS id FROM store.instrument WHERE symbol = 'LB' AND ticker_of IS NULL`
      )[0]!.id;
    const holder = await id();
    await sql`INSERT INTO store.bar_1d_raw
      SELECT (jsonb_populate_record(b, jsonb_build_object('instrument_id', ${holder}::bigint))).*
        FROM store.bar_1d_raw b JOIN store.instrument i USING (instrument_id) WHERE i.symbol = 'SPY'`;
    const r = await applySources(ctx(), ['LB']);
    expect(r.companies[0]!.moved).toEqual({
      symbol: 'LB',
      dailyBars: tradingDays(FROM, TO).length,
    });
    expect(await id()).toBe(holder);
    const former = await sql`
      SELECT i.symbol, i.ticker_of AS holder, i.ticker_until::text AS until, i.in_scope AS scope,
             count(*)::int AS n
        FROM store.instrument i JOIN store.bar_1d_raw b USING (instrument_id)
       WHERE i.symbol = 'LB' GROUP BY i.instrument_id`;
    expect([...former]).toEqual([
      { symbol: 'LB', holder, until: '2024-06-27', scope: false, n: tradingDays(FROM, TO).length },
    ]);
    expect((await applySources(ctx(), ['LB'])).companies[0]!.moved).toBeNull();
  });

  it('run again, and after a night’s update, nothing moves', async () => {
    const again = await applySources(ctx(), ['CTRA']);
    expect(again.companies[0]!.moved).toBeNull();
    const before = await holding();
    now = new Date('2021-10-16T03:00:00Z');
    await updateNightly(ctx());
    expect(await holding()).toEqual(before);
    expect((await days()).ranges).toEqual([]);
    const history = await sql`
      SELECT h.symbol, h.valid_to::text AS until FROM store.symbol_history h
        JOIN store.instrument i USING (instrument_id)
       WHERE i.symbol = 'DAY' AND h.symbol <> 'DAY'`;
    expect([...history]).toEqual([{ symbol: 'CDAY', until: '2024-01-31' }]);
  });
});
