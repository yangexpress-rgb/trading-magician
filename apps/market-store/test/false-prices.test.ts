import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import {
  falseOn,
  falsePrices,
  falsePricesReport,
  falsePricesText,
  paidAgain,
} from '../src/false-prices';
import { monthPartitions } from '../src/migrations';

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_false_prices_${process.pid}`;

describe('one day’s prices (N917)', () => {
  const day = { o: 100, h: 103, l: 98, c: 101, print: 101, last: 101.1, top: 103, bottom: 98 };
  it('passes a day whose prices the minutes and the auction bear out', () => {
    expect(falseOn({ ...day, minutes: 390 })).toEqual([]);
  });
  it('names a close off both the auction and the last minute, only while those agree', () => {
    expect(falseOn({ ...day, c: 111.1, minutes: 390 })).toEqual([{ kind: 'close', off: 1.1 }]);
    expect(falseOn({ ...day, c: 111.1, print: 111.1, minutes: 390 })).toEqual([]);
    expect(falseOn({ ...day, c: 111.1, last: 105, minutes: 390 })).toEqual([]);
    expect(falseOn({ ...day, c: 111.1, print: null, minutes: 390 })).toEqual([]);
  });
  it('names a high or low no minute reached, on a day with enough minutes', () => {
    const off = { ...day, h: 154.5, l: 49 };
    expect(falseOn({ ...off, minutes: 390 })).toEqual([
      { kind: 'high', off: 1.5 },
      { kind: 'low', off: 2 },
    ]);
    expect(falseOn({ ...off, minutes: 100 })).toEqual([]);
  });
});

describe('a payment taken off more than once (N917)', () => {
  it('names Viper’s two payments listed twice each, and not once they are taken off once', () => {
    const parts = [0.008358, 0.008024];
    expect(paidAgain({ each: parts, again: parts, step: 0.967769 })).toBeCloseTo(0.016382, 6);
    expect(paidAgain({ each: parts, again: parts, step: 1 - 0.016382 })).toBeNull();
  });
  it('counts the day’s other payment once: Healthcare Realty’s merger week was right', () => {
    const d = { each: [0.007983, 0.001152], again: [0.001152], step: 0.990474 };
    expect(paidAgain(d)).toBeNull();
    expect(paidAgain({ ...d, step: 0.9886 })).toBeCloseTo(0.001152, 6);
  });
});

describe.skipIf(!server)('the store’s own prices (N917)', () => {
  let sql: Sql;
  beforeAll(async () => {
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    for (const q of monthPartitions('bar_1m_raw', '2020-03', '2020-04')) await sql.unsafe(q);
    const batch = '00000000-0000-4000-8000-0000000000ab';
    await sql`INSERT INTO store.fetch_batch (batch_id, vendor, feed, endpoint)
              VALUES (${batch}, 'alpaca', 'sip', 'test')`;
    const tag = { vendor: 'alpaca', feed: 'sip', fetched_at: new Date(), batch_id: batch };
    const ids: Record<string, string> = {};
    for (const symbol of ['AAA', 'AAA.2021', 'BBB', 'F']) {
      const [r] = await sql<{ id: string }[]>`
        INSERT INTO store.instrument ${sql({ symbol, asset_class: 'stock', in_scope: symbol !== 'AAA.2021', ...tag })}
        RETURNING instrument_id AS id`;
      ids[symbol] = r!.id;
    }
    await sql`INSERT INTO store.membership_period
      ${sql({ group_id: 'sp500', symbol: 'AAA', from_date: '2016-01-01', ...tag })}`;
    const daily = (symbol: string, day: string, c: number) => sql`
      INSERT INTO store.bar_1d_raw ${sql({ instrument_id: ids[symbol]!, day, symbol, t: day, o: 10, h: 12.5, l: 9.9, c, v: 10, ...tag })}`;
    const minute = (symbol: string, ts: string, h: number, c: number) => sql`
      INSERT INTO store.bar_1m_raw ${sql({ instrument_id: ids[symbol]!, ts, o: 10, h, l: 9.9, c, v: 1, ...tag })}`;
    const auction = (symbol: string, day: string, p: number, other = p) => sql`
      INSERT INTO store.auction_1d_raw ${sql({
        instrument_id: ids[symbol]!,
        day,
        symbol,
        d: day,
        close_prints: sql.json([
          // Another exchange's larger print prices nothing.
          { c: 'M', p: p + 5, s: 9000, x: 'P' },
          { c: '6', p, s: 5000, x: 'N' },
          { c: 'M', p: other, s: 5000, x: 'N' },
          { c: '1', p: 99, s: 9000, x: 'N' },
        ]),
        ...tag,
      })}`;
    // The late trade of 16:07 New York (20:07 UTC) is the daily close; the auction printed 10.
    for (const [symbol, close] of [
      ['AAA', 12.35],
      // What a join of AAA's days set apart, which nobody reads.
      ['AAA.2021', 12.35],
      ['BBB', 10],
    ] as const) {
      await daily(symbol, '2020-03-12', close);
      await minute(symbol, '2020-03-12T19:59:00Z', 12.5, 10.01);
      await minute(symbol, '2020-03-12T20:07:00Z', 12.35, 12.35);
      await auction(symbol, '2020-03-12', 10);
    }
    // Two closing prints of one size: the daily close is one of them, so it is right.
    await daily('BBB', '2020-03-13', 10.4);
    await minute('BBB', '2020-03-13T19:59:00Z', 12.5, 10);
    await auction('BBB', '2020-03-13', 10, 10.4);
    // One payment under two security numbers, and Ford's two real ones.
    const pay = async (symbol: string, exDate: string, step: number) => {
      for (const n of [1, 2])
        await sql`INSERT INTO store.corporate_action ${sql({ vendor_action_id: `${symbol}${exDate}${n}`, kind: 'cash_dividend', instrument_id: ids[symbol]!, symbol, ex_date: exDate, cash_rate: 0.5, payload: sql.json({}), ...tag })}`;
      await sql`INSERT INTO store.factor_set ${sql({ instrument_id: ids[symbol]!, set_no: 1, digest: 'x', ...tag })}`;
      await sql`INSERT INTO store.factor ${sql({ instrument_id: ids[symbol]!, set_no: 1, ex_date: exDate, split_ratio: 1, dividend_factor: step, spinoff_factor: 1, cum_split: 1, cum_all: step, cash_amount: 1, prev_close: 10, status: 'ok', action_ids: [], ...tag })}`;
    };
    await pay('AAA', '2020-03-20', 0.9025);
    await pay('BBB', '2020-03-20', 0.95);
    await pay('F', '2025-02-18', 0.9025);
  });
  afterAll(async () => {
    await sql?.end();
    const admin = connect(server!, 'postgres', 1);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.end();
  });

  it('finds the false close and the doubled dividend, and nothing else', async () => {
    const days = { from: '2020-03-01', to: '2025-03-31' };
    const found = await falsePrices(sql, days);
    expect(found).toEqual([
      { symbol: 'AAA', day: '2020-03-12', kind: 'close', off: 1.235, member: true },
      { symbol: 'AAA', day: '2020-03-20', kind: 'dividend', off: 0.05, member: true },
    ]);
    expect(falsePricesReport(found, days)).toMatchObject({ ...days, count: 2, failed: null });
    expect(falsePricesText(found, days).join('\n')).toContain('AAA 2020-03-12: close');
    expect(await falsePrices(sql, { ...days, symbols: ['BBB'] })).toEqual([]);
  });
});
