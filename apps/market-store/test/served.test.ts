import { tradingDays } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VendorBar } from '../src/adjust';
import type { Instrument } from '../src/cloud';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { servedEvents, unpricedEvents } from '../src/report';
import { backfillDaily, updateNightly, type RunContext } from '../src/run';
import type { MarketDataVendor, VendorAction } from '../src/vendor';

/**
 * Factors read off Alpaca's own adjusted bars (N838), on a real Postgres. PAR spins off KID, of
 * which the store holds no bar, on the day of a dividend; Alpaca's adjusted bars carry both. WAR
 * hands out warrants Alpaca changes no price for.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_served_${process.pid}`;

const EX = '2024-04-01';
const SPIN = 0.9342;
const cents = (x: number) => Number(x.toFixed(2));
const price = (symbol: string, day: string, i: number) =>
  (symbol === 'PAR' ? (day < EX ? 100 : 92.4) : 30) * (1 + 0.01 * Math.sin(i * 1.7));

/** The later dividend is announced only after the first night. */
let later = false;
const action = (id: string, rest: Partial<VendorAction>): VendorAction => ({
  vendorActionId: id,
  kind: 'cash_dividend',
  symbol: 'PAR',
  otherSymbol: null,
  exDate: EX,
  recordDate: null,
  payableDate: null,
  processDate: null,
  oldRate: null,
  newRate: null,
  cashRate: null,
  payload: { id },
  ...rest,
});
const actions = () => [
  action('spin', { kind: 'spin_off', otherSymbol: 'KID', oldRate: '5', newRate: '1' }),
  action('div', { cashRate: '1' }),
  action('warrants', {
    kind: 'spin_off',
    symbol: 'WAR',
    otherSymbol: 'WAR.WS',
    oldRate: '10',
    newRate: '1',
  }),
  ...(later ? [action('div-2', { exDate: '2024-05-13', cashRate: '1.1' })] : []),
];

const rawBar = (symbol: string, day: string, i: number): VendorBar => {
  const c = price(symbol, day, i);
  return {
    t: `${day}T04:00:00Z`,
    o: cents(c * 0.998),
    h: cents(c * 1.011),
    l: cents(c * 0.987),
    c: cents(c),
    v: 1_000,
    n: 10,
    vw: cents(c),
  };
};
const raw = (symbol: string) =>
  tradingDays('2024-01-02', '2024-05-14').map((d, i) => rawBar(symbol, d, i));
const closeBefore = (symbol: string, day: string) =>
  raw(symbol)
    .filter((b) => b.t.slice(0, 10) < day)
    .at(-1)!.c;

function multiplier(symbol: string, day: string): number {
  if (symbol !== 'PAR') return 1;
  let m = day < EX ? SPIN * (1 - 1 / closeBefore('PAR', EX)) : 1;
  if (later && day < '2024-05-13') m *= 1 - 1.1 / closeBefore('PAR', '2024-05-13');
  return m;
}

const vendor: MarketDataVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment) {
    const data = new Map(
      symbols.map((s) => [
        s,
        raw(s)
          .filter((b) => b.t.slice(0, 10) >= from && b.t.slice(0, 10) <= to)
          .map((b) => {
            const m = adjustment === 'all' ? multiplier(s, b.t.slice(0, 10)) : 1;
            const px = (x: number) => (m === 1 ? x : cents(x * m));
            return { ...b, o: px(b.o), h: px(b.h), l: px(b.l), c: px(b.c), vw: px(b.c) };
          }),
      ]),
    );
    return { data, requests: 1 };
  },
  async auctions() {
    return { data: new Map(), requests: 1 };
  },
  async corporateActions(symbols, from, to) {
    return {
      data: actions().filter(
        (a) => symbols.includes(a.symbol) && a.exDate! >= from && a.exDate! <= to,
      ),
      requests: 1,
    };
  },
  async listings() {
    return { data: [], requests: 1 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
};

const app = (n: number, symbol: string): Instrument => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  symbol,
  assetClass: 'stock',
  kind: 'tradable',
  displayName: symbol,
  venue: 'XNYS',
  currency: 'USD',
});

let now = new Date('2024-05-11T03:00:00Z'); // 23:00 New York, Friday 2024-05-10
let sql: Sql;
const ctx = (): RunContext => ({
  sql,
  vendor,
  universe: {
    allInstruments: async () => [app(1, 'PAR'), app(2, 'WAR')],
    membership: async () => [],
  },
  now: () => now,
  log: () => {},
  scopeFrom: '2024-01-02',
  commit: 'test',
});

const factors = () =>
  sql<{ symbol: string; day: string; dv: string; sp: string; all: string; status: string }[]>`
    SELECT i.symbol, f.ex_date::text AS day, f.dividend_factor::text AS dv,
           f.spinoff_factor::text AS sp, f.cum_all::text AS "all", f.status
      FROM store.factor f
      JOIN store.factor_set s USING (instrument_id, set_no)
      JOIN store.instrument i USING (instrument_id)
     WHERE s.is_current ORDER BY i.symbol, f.ex_date`;

async function dropDb() {
  const admin = connect(server!, 'postgres', 1);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe.skipIf(!server)('factors from Alpaca’s adjusted bars (N838)', () => {
  beforeAll(async () => {
    await dropDb();
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    await backfillDaily(ctx(), {});
  });
  afterAll(async () => {
    await sql?.end();
    if (server) await dropDb();
  });

  it('gives an event with no price the factor Alpaca applied', async () => {
    const [par, war] = await factors();
    expect(par).toMatchObject({ symbol: 'PAR', day: EX, status: 'vendor_adjusted' });
    expect(Number(par!.dv)).toBeCloseTo(1 - 1 / closeBefore('PAR', EX), 12);
    expect(Math.abs(Number(par!.sp) / SPIN - 1)).toBeLessThan(5e-5);
    expect(war).toMatchObject({ symbol: 'WAR', sp: '1', status: 'vendor_adjusted' });
    expect(await unpricedEvents(sql)).toEqual([]);
    expect((await servedEvents(sql)).map((e) => [e.symbol, e.event, e.factor === 1])).toEqual([
      ['PAR', 'cash dividend and spin-off', false],
      ['WAR', 'spin-off', true],
    ]);
  });

  it('keeps that factor when a later dividend makes Alpaca round every bar again', async () => {
    const [first] = await factors();
    later = true;
    now = new Date('2024-05-15T03:00:00Z');
    await updateNightly(ctx());
    const after = await factors();
    expect(after.map((r) => [r.symbol, r.day, r.status])).toEqual([
      ['PAR', EX, 'vendor_adjusted'],
      ['PAR', '2024-05-13', 'ok'],
      ['WAR', EX, 'vendor_adjusted'],
    ]);
    expect(after[0]!.sp).toBe(first!.sp);
    // What the readers compute from raw bars is what Alpaca serves, to the cent.
    const rows = await sql<{ raw: number; served: number }[]>`
      SELECT b.c::float8 AS raw, a.c::float8 AS served FROM store.bar_1d_raw b
        JOIN store.bar_1d_adj a USING (instrument_id, day)
        JOIN store.instrument i USING (instrument_id)
       WHERE i.symbol = 'PAR' AND a.adjustment = 'all' AND b.day < ${EX}`;
    expect(rows.length).toBeGreaterThan(50);
    for (const r of rows)
      expect(Math.abs(r.raw * Number(after[0]!.all) - r.served)).toBeLessThan(0.0105);
  });
});
