import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { monthPartitions } from '../src/migrations';
import { dayOff, minuteDays, minuteDaysText } from '../src/minute-days';

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_minute_days_${process.pid}`;

describe('one day (N897)', () => {
  const daily = { open: 100, high: 104, low: 99, close: 103 };
  const minutes = { open: 100, high: 103.5, low: 99, close: 102.5, closing: 104 };
  it('takes the closing auction for the high and the close, never the open', () => {
    expect(dayOff(daily, minutes).within).toEqual(['open', 'high', 'low']);
    expect(dayOff({ ...daily, close: 104 }, minutes)).toEqual({
      off: 0,
      within: ['open', 'high', 'low', 'close'],
    });
  });
  it('shows another scale', () => {
    const half = { open: 50, high: 52, low: 49.5, close: 51.5, closing: null };
    expect(dayOff(daily, half)).toEqual({ off: 0.5, within: [] });
  });
});

describe.skipIf(!server)('the store’s minutes against its daily bars (N897)', () => {
  let sql: Sql;
  beforeAll(async () => {
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    for (const q of monthPartitions('bar_1m_raw', '2016-11', '2017-01')) await sql.unsafe(q);
    const batch = '00000000-0000-4000-8000-0000000000aa';
    await sql`INSERT INTO store.fetch_batch (batch_id, vendor, feed, endpoint)
              VALUES (${batch}, 'alpaca', 'sip', 'test')`;
    const tag = { vendor: 'alpaca', feed: 'sip', fetched_at: new Date(), batch_id: batch };
    const ids: Record<string, string> = {};
    for (const symbol of ['AAA', 'BBB', 'CCC']) {
      const [r] = await sql<{ id: string }[]>`
        INSERT INTO store.instrument ${sql({ symbol, asset_class: 'stock', ...tag })}
        RETURNING instrument_id AS id`;
      ids[symbol] = r!.id;
    }
    const day = (symbol: string, d: string, p: number) => sql`
      INSERT INTO store.bar_1d_raw ${sql({
        instrument_id: ids[symbol]!,
        day: d,
        symbol,
        t: d,
        o: p,
        h: p + 2,
        l: p - 1,
        c: p + 1,
        v: 10,
        ...tag,
      })}`;
    const minute = (symbol: string, ts: string, o: number, h = o, l = o, c = o) => sql`
      INSERT INTO store.bar_1m_raw ${sql({ instrument_id: ids[symbol]!, ts, o, h, l, c, v: 1, ...tag })}`;
    // 2016-11-25 closed at 13:00 New York (18:00 UTC); its afternoon print is not the session's.
    await day('AAA', '2016-11-25', 100);
    await minute('AAA', '2016-11-25T14:00:00Z', 150);
    await minute('AAA', '2016-11-25T14:30:00Z', 100, 102, 99, 100);
    await minute('AAA', '2016-11-25T18:00:00Z', 101, 140, 101, 140);
    await minute('AAA', '2016-11-25T19:00:00Z', 200);
    // The same share in another scale, a day without minutes and one without a daily bar.
    await day('BBB', '2016-12-01', 50);
    await minute('BBB', '2016-12-01T15:00:00Z', 100, 104, 98, 102);
    await day('BBB', '2016-12-02', 50);
    await minute('BBB', '2017-01-03T15:00:00Z', 50);
    await day('CCC', '2016-12-01', 10);
  });
  afterAll(async () => {
    await sql?.end();
    const admin = connect(server!, 'postgres', 1);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.end();
  });

  it('counts days within, far apart and on one side, by year and stock', async () => {
    const r = await minuteDays(sql, { from: '2016-01-04', to: '2017-01-31' });
    expect(r.years).toEqual([
      {
        year: '2016',
        days: 2,
        all: 1,
        within: { open: 1, high: 1, low: 1, close: 1 },
        apart: 1,
        far: 1,
        dailyOnly: 2,
        minutesOnly: 0,
      },
      expect.objectContaining({ year: '2017', days: 0, dailyOnly: 0, minutesOnly: 1 }),
    ]);
    expect(r.stocks.map((s) => [s.symbol, s.days, s.far, s.dailyOnly, s.minutesOnly])).toEqual([
      ['AAA', 1, 0, [], []],
      ['BBB', 1, 1, ['2016-12-02'], ['2017-01-03']],
      ['CCC', 0, 0, ['2016-12-01'], []],
    ]);
    const text = minuteDaysText(r, false).join('\n');
    expect(text).toContain('no minutes at all: 1');
    expect(text).toContain('BBB: minutes 2016-12-01 to 2017-01-03');
  });

  it('keeps to the stocks and the days named', async () => {
    const r = await minuteDays(sql, { from: '2016-12-01', to: '2016-12-01', symbols: ['BBB'] });
    expect(r.stocks).toHaveLength(1);
    expect(r.stocks[0]).toMatchObject({ days: 1, dailyOnly: [], minutesOnly: [] });
    await expect(
      minuteDays(sql, { from: '2016-12-01', to: '2016-12-01', symbols: ['NONE'] }),
    ).rejects.toThrow('Not in the store: NONE');
  });
});
