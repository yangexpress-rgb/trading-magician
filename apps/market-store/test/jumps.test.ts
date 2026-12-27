import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { jumpKind, jumps, jumpsCsv, jumpsText } from '../src/jumps';

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_jumps_${process.pid}`;

describe('why a gap is listed (N903)', () => {
  const gap = { adjusted: 1, raw: 1, step: 1, events: [] as string[] };
  it('names a gap the adjusting made, not one it took out', () => {
    expect(jumpKind({ ...gap, adjusted: 0.25, raw: 0.75, step: 1 / 3 })).toBe('adjusting');
    expect(jumpKind({ ...gap, adjusted: 1.01, raw: 3.03, step: 1 / 3 })).toBeNull();
    expect(jumpKind({ ...gap, adjusted: 0.7, raw: 2.1, step: 1 / 3 })).toBeNull();
  });
  it('names a gap on the day of an event the adjusting passes over', () => {
    expect(jumpKind({ ...gap, adjusted: 0.7, raw: 0.7, events: ['spin_off 2016-11-01'] })).toBe(
      'event',
    );
  });
  it('counts a gap with nothing against it only when it is large', () => {
    expect(jumpKind({ ...gap, adjusted: 0.7, raw: 0.7 })).toBeNull();
    expect(jumpKind({ ...gap, adjusted: 0.5, raw: 0.5 })).toBe('plain');
  });
});

describe.skipIf(!server)('jumps in the store’s adjusted daily bars (N903)', () => {
  let sql: Sql;
  beforeAll(async () => {
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    await sql`INSERT INTO store.store_version (kind, status) VALUES ('backfill', 'done')`;
    const batch = '00000000-0000-4000-8000-0000000000ab';
    await sql`INSERT INTO store.fetch_batch (batch_id, vendor, feed, endpoint)
              VALUES (${batch}, 'alpaca', 'sip', 'test')`;
    const tag = { vendor: 'alpaca', feed: 'sip', fetched_at: new Date(), batch_id: batch };
    const stock = async (symbol: string, days: [string, number, number][]) => {
      const [r] = await sql<{ id: string }[]>`
        INSERT INTO store.instrument ${sql({ symbol, asset_class: 'stock', ...tag })}
        RETURNING instrument_id AS id`;
      const id = r!.id;
      for (const [day, raw, all] of days) {
        const bar = (p: number) => ({ day, symbol, t: day, o: p, h: p, l: p, c: p, v: 10, ...tag });
        await sql`INSERT INTO store.bar_1d_raw ${sql({ instrument_id: id, ...bar(raw) })}`;
        await sql`INSERT INTO store.bar_1d_adj ${sql({ instrument_id: id, adjustment: 'all', version: 1, ...bar(all) })}`;
        await sql`INSERT INTO store.bar_1d_adj ${sql({ instrument_id: id, adjustment: 'split', version: 1, ...bar(1) })}`;
      }
      return id;
    };
    // Alcoa's shape: three times the price, then the new share as it is.
    await stock('AAA', [
      ['2016-10-28', 28, 84],
      ['2016-10-31', 28, 84],
      ['2016-11-01', 21, 21],
    ]);
    // A split adjusted as it should be.
    await stock('BBB', [
      ['2016-10-31', 100, 50],
      ['2016-11-01', 50, 50],
    ]);
    // A spin-off the adjusting leaves as it is.
    const c = await stock('CCC', [
      ['2016-10-31', 100, 100],
      ['2016-11-01', 70, 70],
    ]);
    await sql`INSERT INTO store.corporate_action ${sql({
      vendor_action_id: 'x1',
      kind: 'spin_off',
      instrument_id: c,
      symbol: 'CCC',
      ex_date: '2016-11-01',
      payload: sql.json({}),
      ...tag,
    })}`;
    const member = { group_id: 'sp500', from_date: '2016-01-04', ...tag };
    await sql`INSERT INTO store.membership_period ${sql([
      { ...member, symbol: 'AAA', to_date: '2016-11-01' },
      { ...member, symbol: 'CCC', to_date: '2016-10-31' },
      { ...member, symbol: 'DDD', to_date: null },
    ])}`;
    await stock('DDD', [
      ['2016-10-31', 100, 100],
      ['2016-11-01', 40, 40],
    ]);
  });
  afterAll(async () => {
    await sql?.end();
    const admin = connect(server!, 'postgres', 1);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.end();
  });

  it('lists each with its reason', async () => {
    const list = await jumps(sql, { from: '2016-01-04', to: '2016-12-30' });
    expect(list.map((j) => [j.symbol, j.day, j.kind, j.daysBefore])).toEqual([
      ['AAA', '2016-11-01', 'adjusting', 2],
      ['CCC', '2016-11-01', 'event', 1],
      ['DDD', '2016-11-01', 'plain', 1],
    ]);
    expect(list.map((j) => j.groups)).toEqual([['sp500'], [], ['sp500']]);
    const text = jumpsText(list, '2016-01-04', '2016-12-30').join('\n');
    expect(text).toContain(
      'AAA 2016-11-01: -75.0% adjusted, -25.0% raw, 2 days before it, member of sp500',
    );
    expect(text).toContain('DDD 2016-11-01: -60.0% adjusted');
    expect(text).toContain('spin_off 2016-11-01');
    expect(jumpsCsv(list).split('\n')[1]).toBe(
      'AAA,adjusting,2016-10-31,2016-11-01,0.250000,0.750000,0.333333,2,,sp500',
    );
  });

  it('keeps to the stocks and the days named', async () => {
    const window = { from: '2016-01-04', to: '2016-12-30' };
    expect(await jumps(sql, { ...window, symbols: ['CCC'] })).toHaveLength(1);
    expect(await jumps(sql, { ...window, to: '2016-10-31' })).toEqual([]);
    await expect(jumps(sql, { ...window, symbols: ['NONE'] })).rejects.toThrow(
      'Not in the store: NONE',
    );
  });
});
