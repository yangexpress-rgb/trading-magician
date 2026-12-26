import { tradingDays, type BarRequest } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { VendorBar } from '../src/adjust';
import type { Instrument, UniverseSource } from '../src/cloud';
import { checkDaily } from '../src/compare-wide';
import { recomputeFactors } from '../src/ingest';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { createStoreHistory } from '../src/read';
import { gapList } from '../src/report';
import {
  backfillDaily,
  backfillMinute,
  checkEveryStock,
  updateNightly,
  type RunContext,
} from '../src/run';
import { checkTickers, splitReusedTickers } from '../src/tickers';
import type * as served from '../src/served';
import { scopeInstruments } from '../src/universe';
import type { IntradayVendor, MarketDataVendor, VendorAction, VendorListing } from '../src/vendor';

/** When on, every set of factors worked out is wrong by a half, as a fault in the code would be. */
const fault = vi.hoisted(() => ({ on: false }));
vi.mock('../src/served', async (original) => {
  const real = await original<typeof served>();
  return {
    ...real,
    rowsAsServed: (input: Parameters<typeof real.rowsAsServed>[0]) => {
      const read = real.rowsAsServed(input);
      if (!fault.on) return read;
      const half = (x: string) => String(Number(x) / 2);
      return {
        ...read,
        rows: read.rows.map((r) => ({ ...r, splitRatio: half(r.splitRatio) })),
      };
    },
  };
});

/**
 * A ticker two companies had (N837), on a real Postgres against a stand-in for Alpaca that, like
 * Alpaca, answers by ticker and adjusts the whole series for every event under it.
 *
 * REUSE: a company to 2024-01-31 (dividend 2024-01-16), bars carried without a trade to
 * 2024-02-20, another company from 2024-06-03 (2-for-1 split 2024-06-10). HALT: one company that
 * did not trade for as long; nothing says it was another.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_tickers_${process.pid}`;

const FIRST = '2024-06-03';
const bar = (day: string, c: number, v = 1_000): VendorBar => ({
  t: `${day}T05:00:00Z`,
  o: c,
  h: c + 1,
  l: c - 1,
  c,
  v,
  n: v ? 10 : 0,
  vw: c,
});
const days = (from: string, to: string) => tradingDays(from, to);
const raw: Record<string, VendorBar[]> = {
  REUSE: [
    ...days('2024-01-02', '2024-01-31').map((d, i) => bar(d, 40 + i)),
    ...days('2024-02-01', '2024-02-20').map((d) => bar(d, 60, 0)),
    ...days(FIRST, '2024-06-13').map((d, i) => bar(d, 200 + 2 * i)),
  ],
  HALT: [
    ...days('2024-01-02', '2024-01-31').map((d) => bar(d, 10)),
    ...days(FIRST, '2024-06-13').map((d) => bar(d, 11)),
  ],
  SPY: days('2024-01-02', '2024-06-13').map((d) => bar(d, 500)),
};
const base = {
  otherSymbol: null,
  recordDate: null,
  payableDate: null,
  processDate: null,
  oldRate: null,
  newRate: null,
  cashRate: null,
};
const act = (
  id: string,
  kind: VendorAction['kind'],
  exDate: string,
  rest: Partial<VendorAction> = {},
): VendorAction => ({
  ...base,
  vendorActionId: id,
  kind,
  symbol: 'REUSE',
  exDate,
  payload: { id },
  ...rest,
});
let actions: VendorAction[] = [
  act('old-div', 'cash_dividend', '2024-01-16', { cashRate: '2' }),
  act('merger', 'cash_merger', '2024-02-01', { otherSymbol: 'OXY' }),
  act('new-split', 'forward_split', '2024-06-10', { oldRate: '1', newRate: '2' }),
];
const listings: VendorListing[] = [
  ['REUSE', 'Newcomer Inc', 'active'],
  ['REUSE', 'Old Petroleum Corp', 'inactive'],
  ['HALT', 'Halted plc', 'active'],
].map(([symbol, name, status]) => ({
  symbol: symbol!,
  name: name!,
  status: status!,
  exchange: 'NYSE',
  payload: { symbol, name, status },
}));

/** Events listed under another ticker that Alpaca applied to this one's bars all the same. */
const inBars = new Set<string>();
/** Every event under the ticker applies to every bar before it, whoever's bar it is. */
function multiplier(symbol: string, day: string, adjustment: string): { p: number; v: number } {
  let p = 1;
  let v = 1;
  for (const a of actions) {
    if ((a.symbol !== symbol && !inBars.has(a.vendorActionId)) || !a.exDate || day >= a.exDate)
      continue;
    if (a.kind === 'forward_split' || a.kind === 'reverse_split') {
      p *= Number(a.oldRate) / Number(a.newRate);
      v *= Number(a.newRate) / Number(a.oldRate);
    }
    if (a.kind === 'cash_dividend' && adjustment === 'all') {
      const before = raw[symbol]!.filter((b) => b.t.slice(0, 10) < a.exDate!).at(-1)!;
      p *= 1 - Number(a.cashRate) / before.c;
    }
  }
  return { p, v };
}

const minutes = (symbol: string): VendorBar[] =>
  raw[symbol]!.filter((b) => b.v > 0).flatMap((b) =>
    ['14:30:00Z', '14:31:00Z'].map((at) => ({ ...b, t: `${b.t.slice(0, 10)}T${at}` })),
  );

const vendor: MarketDataVendor & IntradayVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment) {
    const data = new Map(
      symbols.map((s) => [
        s,
        (raw[s] ?? [])
          .filter((b) => b.t.slice(0, 10) >= from && b.t.slice(0, 10) <= to)
          .map((b) => {
            if (adjustment === 'raw') return b;
            const m = multiplier(s, b.t.slice(0, 10), adjustment);
            const px = (x: number) => Number((x * m.p).toFixed(2));
            return {
              ...b,
              o: px(b.o),
              h: px(b.h),
              l: px(b.l),
              c: px(b.c),
              v: b.v * m.v,
              vw: px(b.c),
            };
          }),
      ]),
    );
    return { data, requests: 1 };
  },
  async auctions(symbols, from, to) {
    return {
      data: new Map(
        symbols.map((s) => [
          s,
          (raw[s] ?? [])
            .filter((b) => b.v > 0 && b.t.slice(0, 10) >= from && b.t.slice(0, 10) <= to)
            .map((b) => ({
              d: b.t.slice(0, 10),
              o: [{ c: 'O', p: b.o, s: 100, x: 'N' }],
              c: null,
            })),
        ]),
      ),
      requests: 1,
    };
  },
  async corporateActions(symbols, from, to) {
    return {
      data: actions.filter(
        (a) =>
          (symbols.includes(a.symbol) ||
            (a.kind === 'name_change' && symbols.includes(a.otherSymbol!))) &&
          a.exDate! >= from &&
          a.exDate! <= to,
      ),
      requests: 1,
    };
  },
  async listings(symbols) {
    return { data: listings.filter((l) => symbols.includes(l.symbol)), requests: 2 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
  async intradayBars(symbols, _timeframe, start, end, onPage) {
    await onPage(
      new Map(
        symbols.map((s) => [
          s,
          minutes(s).filter(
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
const instruments = [app(1, 'REUSE'), app(2, 'HALT'), app(3, 'SPY', 'etf')];
const universe: UniverseSource = {
  allInstruments: async () => instruments,
  membership: async () => [
    {
      groupId: 'sp500',
      symbol: 'REUSE',
      instrumentId: instruments[0]!.id,
      fromDate: '2016-01-04',
      toDate: '2024-02-01',
    },
  ],
};

let now = new Date('2024-06-14T03:00:00Z'); // 23:00 New York, 2024-06-13
let sql: Sql;
const ctx = (): RunContext => ({
  sql,
  vendor,
  intraday: vendor,
  universe,
  now: () => now,
  log: () => {},
  scopeFrom: '2024-01-02',
  minuteFrom: '2024-01-02',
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

/** What a back test reads by ticker: every adjustment of the daily bars, and 5-minute bars. */
async function byTicker() {
  const history = createStoreHistory(sql, {
    rounding: { priceDecimals: 4, roundVolume: true },
    now: () => now,
    openingAuctions: true,
  });
  const request: BarRequest = {
    instrumentId: 'x',
    symbol: 'REUSE',
    assetClass: 'stock',
    interval: '1d',
    from: '2024-01-02',
    to: '2024-06-14',
    adjustment: 'none',
    session: 'regular',
  };
  const out: string[] = [];
  for (const interval of ['1d', '5m'] as const)
    for (const adjustment of ['none', 'split_only', 'split_and_dividend'] as const) {
      const r = await history.getBars({ ...request, interval, adjustment });
      expect(r.bars.length).toBeGreaterThan(20);
      out.push(JSON.stringify([interval, adjustment, r.dataVersion, r.bars, r.warnings]));
    }
  return out;
}

const held = (table: string) =>
  sql.unsafe<{ name: string; first: string; last: string; n: number }[]>(
    `SELECT coalesce(i.name, '') AS name, min(b.day)::text AS first, max(b.day)::text AS last,
            count(*)::int AS n
       FROM ${table} b JOIN store.instrument i USING (instrument_id)
      WHERE i.symbol = 'REUSE' GROUP BY 1 ORDER BY 2`,
  );

describe.skipIf(!server)('a ticker two companies had (N837)', () => {
  let before: string[];
  beforeAll(async () => {
    await dropDb(DB);
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    await backfillDaily(ctx());
    await backfillMinute(ctx());
    before = await byTicker();
  });
  afterAll(async () => {
    await sql?.end();
    if (server) await dropDb(DB);
  });

  it('finds the gap under carried bars, and says whose index membership it touches', async () => {
    const r = await checkTickers({ sql, vendor });
    expect(r.checked.map((c) => [c.symbol, c.last, c.first, c.carried, c.verdict])).toEqual([
      ['HALT', '2024-01-31', FIRST, 0, 'undecided'],
      ['REUSE', '2024-01-31', FIRST, 13, 'reused'],
    ]);
    expect(r.checked[1]!.why).toContain('cash merger (OXY) on 2024-02-01');
    expect(r.checked[1]!.members).toEqual([
      { group: 'sp500', from: '2016-01-04', to: '2024-02-01', side: 'before' },
    ]);
    expect(r.quick).toEqual([]);
  });

  it('splits only the reused ticker, and back tests by ticker read what they read before', async () => {
    const r = await splitReusedTickers(ctx());
    expect(r.splits).toHaveLength(1);
    expect(r.splits[0]).toMatchObject({ symbol: 'REUSE', first: FIRST, dailyBars: 34, actions: 2 });
    // Every stock was checked before the version ended (N875).
    expect(r.everyStock).toMatchObject({ stocks: 3, open: [] });
    expect(r.keptFormer).toEqual([]);
    for (const table of ['store.bar_1d_raw', 'store.auction_1d_raw', 'store.intraday_day']) {
      const rows = await held(table);
      expect(
        rows.map((x) => x.name),
        table,
      ).toEqual(['Old Petroleum Corp', 'REUSE']);
      expect(rows[0]!.last < FIRST && rows[1]!.first === FIRST, table).toBe(true);
    }
    // Each company's factors come from its own events and closes.
    const factors = await sql<{ former: boolean; ex: string; status: string }[]>`
      SELECT i.ticker_of IS NOT NULL AS former, f.ex_date::text AS ex, f.status
        FROM store.factor f JOIN store.factor_set s USING (instrument_id, set_no)
        JOIN store.instrument i USING (instrument_id)
       WHERE s.is_current AND i.symbol = 'REUSE' ORDER BY ex`;
    expect([...factors]).toEqual([
      { former: true, ex: '2024-01-16', status: 'ok' },
      { former: false, ex: '2024-06-10', status: 'ok' },
    ]);
    // No company's series has the gap any more; the undecided one still does.
    expect((await gapList(sql)).map((g) => g.symbol)).toEqual(['HALT']);
    expect(await byTicker()).toEqual(before);
    // Nothing left to split.
    expect((await splitReusedTickers(ctx())).splits).toEqual([]);
  });

  it('keeps writing each day to its own company, whole histories included', async () => {
    // The next session, with a dividend that has Alpaca re-adjust the whole series.
    now = new Date('2024-06-15T03:00:00Z');
    raw.REUSE!.push(bar('2024-06-14', 110));
    raw.HALT!.push(bar('2024-06-14', 11));
    raw.SPY!.push(bar('2024-06-14', 500));
    actions = [...actions, act('new-div', 'cash_dividend', '2024-06-14', { cashRate: '1' })];
    await updateNightly(ctx());
    const rows = await held('store.bar_1d_raw');
    expect(rows.map((x) => [x.name, x.first, x.last, x.n])).toEqual([
      ['Old Petroleum Corp', '2024-01-02', '2024-02-20', 34],
      ['REUSE', FIRST, '2024-06-14', 10],
    ]);
    const [old] = await sql<{ c: string }[]>`
      SELECT a.c::text AS c FROM store.bar_1d_adj a JOIN store.instrument i USING (instrument_id)
       WHERE i.ticker_of IS NOT NULL AND a.adjustment = 'all' AND a.day = '2024-01-31'`;
    // As Alpaca serves the ticker: the newcomer's split and dividend applied to the old bars too.
    const m = multiplier('REUSE', '2024-01-31', 'all');
    expect(Number(old!.c)).toBe(Number((60 * m.p).toFixed(2)));
    const own = await sql<{ id: string; former: boolean }[]>`
      SELECT a.vendor_action_id AS id, i.ticker_of IS NOT NULL AS former
        FROM store.corporate_action a JOIN store.instrument i USING (instrument_id) ORDER BY 1`;
    expect([...own]).toEqual([
      { id: 'merger', former: true },
      { id: 'new-div', former: false },
      { id: 'new-split', former: false },
      { id: 'old-div', former: true },
    ]);
    const fresh = await byTicker();
    // The same store, never split, would answer the same.
    await sql.begin(async (tx) => {
      const [x] = await tx<{ id: string; holder: string }[]>`
        SELECT instrument_id AS id, ticker_of AS holder FROM store.instrument
         WHERE ticker_of IS NOT NULL`;
      for (const table of ['bar_1d_raw', 'bar_1d_adj', 'auction_1d_raw', 'bar_1m_raw'])
        await tx.unsafe(
          `UPDATE store.${table} SET instrument_id = ${x!.holder} WHERE instrument_id = ${x!.id}`,
        );
    });
    const joined = await byTicker();
    expect(joined).toEqual(fresh);
    // And split again, for the next test.
    await sql.begin(async (tx) => {
      const [x] = await tx<{ id: string; holder: string }[]>`
        SELECT instrument_id AS id, ticker_of AS holder FROM store.instrument
         WHERE ticker_of IS NOT NULL`;
      for (const [table, day] of [
        ['bar_1d_raw', 'day'],
        ['bar_1d_adj', 'day'],
        ['auction_1d_raw', 'day'],
        ['bar_1m_raw', 'ts'],
      ])
        await tx.unsafe(
          `UPDATE store.${table} SET instrument_id = ${x!.id}
            WHERE instrument_id = ${x!.holder} AND ${day} < '${FIRST}'`,
        );
    });
    expect(await byTicker()).toEqual(fresh);
  });

  it('asks the bars about a split the later company had before it took the ticker (N874)', async () => {
    // KBSF's reverse split of 2017 falls among the days of L3, whose ticker it took in 2021, and is
    // in none of its bars; the one Chesapeake had as CHK in 2020 is in those of the old company.
    actions = [
      ...actions,
      act('newco-split', 'reverse_split', '2024-01-22', {
        symbol: 'NEWCO',
        oldRate: '15',
        newRate: '1',
      }),
      act('newco-applied', 'reverse_split', '2024-01-25', {
        symbol: 'NEWCO',
        oldRate: '2',
        newRate: '1',
      }),
      act('rename', 'name_change', FIRST, { symbol: 'NEWCO', otherSymbol: 'REUSE' }),
      // Has the whole adjusted series read again.
      act('next-split', 'forward_split', '2024-06-17', { oldRate: '1', newRate: '2' }),
    ];
    inBars.add('newco-applied');
    now = new Date('2024-06-18T03:00:00Z');
    for (const s of ['REUSE', 'HALT', 'SPY']) raw[s]!.push(bar('2024-06-17', 100));
    await updateNightly(ctx());
    const [known] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM store.corporate_action WHERE symbol = 'NEWCO'`;
    expect(known?.n).toBe(3);
    const check = await checkDaily(sql, await scopeInstruments(sql, ['REUSE']), '2024-06-17');
    expect(check.bars).toBeGreaterThan(60);
    expect(check.mismatches.filter((m) => !m.known)).toEqual([]);
    // One set of factors for the whole ticker: the split is on the old company's days, once.
    const splits = await sql<{ former: boolean; ex: string; ratio: string }[]>`
      SELECT i.ticker_of IS NOT NULL AS former, f.ex_date::text AS ex, f.split_ratio::text AS ratio
        FROM store.factor f JOIN store.factor_set s USING (instrument_id, set_no)
        JOIN store.instrument i USING (instrument_id)
       WHERE s.is_current AND i.symbol = 'REUSE' AND f.split_ratio <> 1 ORDER BY ex`;
    expect([...splits]).toEqual([
      { former: true, ex: '2024-01-25', ratio: '2' },
      { former: false, ex: '2024-06-10', ratio: '0.5' },
      { former: false, ex: '2024-06-17', ratio: '0.5' },
    ]);
  });

  it('stores no factors that fit the bars worse than the ones held, and says so (N875)', async () => {
    const sets = async () =>
      (
        await sql<{ id: string; n: number }[]>`
          SELECT instrument_id AS id, set_no AS n FROM store.factor_set
           WHERE is_current ORDER BY instrument_id`
      ).map((r) => [r.id, r.n]);
    const before = await sets();
    const fine = await checkEveryStock(ctx());
    expect(fine.stocks).toBe(3);
    expect(fine.open).toEqual([]);

    fault.on = true;
    now = new Date('2024-06-19T03:00:00Z');
    for (const s of ['REUSE', 'HALT', 'SPY']) raw[s]!.push(bar('2024-06-18', 100));
    const lines: string[] = [];
    const night = await updateNightly({ ...ctx(), log: (l) => lines.push(l) });
    fault.on = false;
    // Both companies' sets stay as they were; the update names the stock and fails for it.
    expect(night.factors.keptFormer).toMatchObject([{ symbol: 'REUSE', before: 0 }]);
    expect(night.factors.keptFormer[0]!.after).toBeGreaterThan(20);
    expect(night.errors.join()).toContain('REUSE keeps its former factors');
    expect(lines.join('\n')).toContain('REUSE keeps its former factors');
    expect(await sets()).toEqual(before);
    // Every stock is in the night's daily check, and what readers use is right.
    expect(night.prices.check.daily.stocks).toBe(3);
    // (The stand-in answers 5-minute requests with minutes: that part is not looked at here.)
    expect(night.prices.check.differences.filter((d) => d.series === '1d')).toEqual([]);
    expect((await checkEveryStock(ctx())).open).toEqual([]);
  });

  it('takes new factors that fit better than wrong ones held, and finds those (N875)', async () => {
    await sql`UPDATE store.factor f SET split_ratio = f.split_ratio * 2
      FROM store.factor_set s, store.instrument i
     WHERE s.instrument_id = f.instrument_id AND s.set_no = f.set_no AND s.is_current
       AND i.instrument_id = f.instrument_id AND i.symbol = 'REUSE' AND f.split_ratio <> 1`;
    await sql`UPDATE store.factor_set SET digest = 'wrong' WHERE is_current`;
    const lines: string[] = [];
    const wrong = await checkEveryStock({ ...ctx(), log: (l) => lines.push(l) });
    expect(wrong.open).toMatchObject([{ symbol: 'REUSE' }]);
    expect(lines.join('\n')).toContain('DIFFERS from Alpaca: REUSE (');
    const [v] = await sql<{ v: number }[]>`
      SELECT max(version)::int AS v FROM store.store_version`;
    const r = await recomputeFactors(sql, {
      version: v!.v,
      vendor: 'alpaca',
      feed: 'sip',
      asOf: '2024-06-18',
    });
    expect(r.keptFormer).toEqual([]);
    expect((await checkEveryStock(ctx())).open).toEqual([]);
  });
});
