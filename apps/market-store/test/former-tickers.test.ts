import { tradingDays } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaPrice, type VendorBar } from '../src/adjust';
import type { Instrument, MembershipPeriod } from '../src/cloud';
import { checkDaily } from '../src/compare-wide';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { FactorDecimal } from '../src/factors';
import { backfillDaily, updateNightly, type RunContext } from '../src/run';
import { scopeInstruments } from '../src/universe';
import type { MarketDataVendor, VendorAction } from '../src/vendor';

/**
 * The splits and dividends a company had under a former ticker (N852), on a real Postgres. NEW was
 * MID until 2024-04-01 and OLD until 2024-02-20. Alpaca lists each action under the ticker of its
 * day and answers only for the tickers asked; its bars come back whole under NEW. MID is also a
 * stock of its own in the store, as a former index member kept by its old ticker.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_former_${process.pid}`;

const FROM = '2024-01-02';
const RAW = tradingDays(FROM, '2024-05-14').map((day, i) => {
  const c = Number(((day < '2024-02-05' ? 124 : 62) * (1 + 0.01 * Math.sin(i * 1.7))).toFixed(2));
  return { day, o: c - 0.13, h: c + 0.61, l: c - 0.57, c };
});
const closeBefore = (day: string) => RAW.filter((b) => b.day < day).at(-1)!.c;

const action = (id: string, rest: Partial<VendorAction>): VendorAction => ({
  vendorActionId: id,
  kind: 'cash_dividend',
  symbol: 'NEW',
  otherSymbol: null,
  exDate: null,
  recordDate: null,
  payableDate: null,
  processDate: null,
  oldRate: null,
  newRate: null,
  cashRate: null,
  payload: { id },
  ...rest,
});
const LIST: VendorAction[] = [
  action('split', {
    symbol: 'OLD',
    kind: 'forward_split',
    exDate: '2024-02-05',
    oldRate: '1',
    newRate: '2',
  }),
  action('to-mid', {
    symbol: 'OLD',
    otherSymbol: 'MID',
    kind: 'name_change',
    exDate: '2024-02-20',
  }),
  action('mid-div', { symbol: 'MID', exDate: '2024-03-11', cashRate: '0.44' }),
  action('to-new', {
    symbol: 'MID',
    otherSymbol: 'NEW',
    kind: 'name_change',
    exDate: '2024-04-01',
  }),
  action('new-div', { exDate: '2024-05-06', cashRate: '0.45' }),
  // Another company took the ticker MID afterwards.
  action('other', { symbol: 'MID', exDate: '2024-04-22', cashRate: '3' }),
];
const asked: string[][] = [];

const vendor: MarketDataVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment) {
    const bars = RAW.filter((b) => b.day >= from && b.day <= to).map((b): VendorBar => {
      const split = new FactorDecimal(b.day < '2024-02-05' && adjustment !== 'raw' ? 0.5 : 1);
      let all = split;
      if (adjustment === 'all')
        for (const [ex, cash] of [
          ['2024-03-11', 0.44],
          ['2024-05-06', 0.45],
        ] as const)
          if (b.day < ex)
            all = all.times(
              new FactorDecimal(1).minus(new FactorDecimal(cash).div(closeBefore(ex))),
            );
      const px = (x: number) => {
        const raw = Number(x.toFixed(2));
        return all.eq(1) ? raw : alpacaPrice(raw, split, all);
      };
      const v = 1_000 / split.toNumber();
      return {
        t: `${b.day}T04:00:00Z`,
        o: px(b.o),
        h: px(b.h),
        l: px(b.l),
        c: px(b.c),
        v,
        n: 10,
        vw: px(b.c),
      };
    });
    return { data: new Map(symbols.filter((s) => s === 'NEW').map((s) => [s, bars])), requests: 1 };
  },
  async auctions() {
    return { data: new Map(), requests: 1 };
  },
  async corporateActions(symbols, from, to) {
    asked.push([...symbols].sort());
    const mine = LIST.filter(
      (a) =>
        (symbols.includes(a.symbol) || symbols.includes(a.otherSymbol ?? '')) &&
        a.exDate! >= from &&
        a.exDate! <= to,
    );
    return { data: mine, requests: 1 };
  },
  async listings() {
    return { data: [], requests: 1 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
};

const instrument: Instrument = {
  id: '00000000-0000-4000-8000-000000000001',
  symbol: 'NEW',
  assetClass: 'stock',
  kind: 'tradable',
  displayName: 'New Inc.',
  venue: 'XNYS',
  currency: 'USD',
};
const former: MembershipPeriod = {
  groupId: 'sp500',
  symbol: 'MID',
  instrumentId: null,
  fromDate: '2016-01-04',
  toDate: '2024-04-01',
};

describe.skipIf(!server)('splits and dividends under former tickers (N852)', () => {
  let sql: Sql;
  let now = new Date('2024-05-14T03:00:00Z');
  const ctx = (): RunContext => ({
    sql,
    vendor,
    universe: { allInstruments: async () => [instrument], membership: async () => [former] },
    now: () => now,
    log: () => {},
    scopeFrom: FROM,
    commit: 'test',
  });
  const rows = () => sql<{ day: string; status: string; ids: string[] }[]>`
    SELECT f.ex_date::text AS day, f.status, f.action_ids AS ids FROM store.factor f
      JOIN store.factor_set s USING (instrument_id, set_no)
      JOIN store.instrument i USING (instrument_id)
     WHERE s.is_current AND i.symbol = 'NEW' ORDER BY f.ex_date`;
  const dropDb = async () => {
    const admin = connect(server!, 'postgres', 1);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).finally(() => admin.end());
  };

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

  it('asks for each former ticker once its rename is known, two renames back', async () => {
    // MID's own stock learns of OLD in the same round.
    expect(asked).toEqual([['MID', 'NEW'], ['MID', 'OLD'], ['OLD']]);
    const history = await sql<{ symbol: string; from: string; to: string | null }[]>`
      SELECT h.symbol, h.valid_from::text AS "from", h.valid_to::text AS "to"
        FROM store.symbol_history h JOIN store.instrument i USING (instrument_id)
       WHERE i.symbol = 'NEW' AND h.vendor = 'alpaca' ORDER BY h.valid_from`;
    expect(history).toEqual([
      { symbol: 'OLD', from: '2000-01-01', to: '2024-02-19' },
      { symbol: 'MID', from: '2024-02-20', to: '2024-03-31' },
      { symbol: 'NEW', from: '2024-04-01', to: null },
    ]);
  });

  it('counts them for the company, and nothing the ticker’s next owner did', async () => {
    expect(await rows()).toEqual([
      { day: '2024-02-05', status: 'ok', ids: ['split'] },
      { day: '2024-03-11', status: 'ok', ids: ['mid-div'] },
      { day: '2024-05-06', status: 'ok', ids: ['new-div'] },
    ]);
    // The stock of the old name keeps the actions filed under its ticker.
    const filed = await sql<{ id: string; symbol: string }[]>`
      SELECT a.vendor_action_id AS id, i.symbol FROM store.corporate_action a
        JOIN store.instrument i USING (instrument_id) ORDER BY a.vendor_action_id`;
    expect(filed.map((r) => [r.id, r.symbol])).toEqual([
      ['mid-div', 'MID'],
      ['new-div', 'NEW'],
      ['other', 'MID'],
      ['split', 'MID'],
      ['to-new', 'MID'],
    ]);
    const check = await checkDaily(sql, await scopeInstruments(sql, ['NEW']), '2024-05-13');
    expect(check.mismatches).toEqual([]);
    expect(check.adjusted.bars).toBeGreaterThan(100);
  });

  it('asks for no whole history again on a later night, and changes no factor', async () => {
    const before = await rows();
    asked.length = 0;
    now = new Date('2024-05-15T03:00:00Z');
    const r = await updateNightly(ctx());
    // MID holds no bar here, so it is read as a new stock each night; NEW with its tickers after it.
    expect(asked).toEqual([
      ['MID', 'OLD'],
      ['MID', 'NEW', 'OLD'],
    ]);
    expect(r.factors.readjusted).toBe(0);
    expect(await rows()).toEqual(before);
  });
});
