import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAB_LIBRARY_VERSION, labColumns, type BarRequest } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StudioBarStore } from '../src/backtest-store';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { INTRADAY_BARS, intradaySchema } from '../src/lab-hourly';
import {
  INTRADAY_REFRESH_SCHEMA,
  intradayRefresher,
  refreshIntraday,
} from '../src/lab-intraday-refresh';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The night's intraday refresh from its first statement to its last (N938, N967), on a real local
 * Postgres whose connection drizzle has wrapped, as the companion's is.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STOCK = id(1);
const SPY = id(2);
const PERIODS = ['1h', '5m', '1m'] as const;

// October 2026: no holiday, no short day and no clock change.
const DAYS = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 9, 1 + i)))
  .filter((d) => d.getUTCDay() % 6 !== 0)
  .map((d) => d.toISOString().slice(0, 10));
const close = (day: string) => 100 + DAYS.indexOf(day);

const MINUTES = { '1h': 60, '5m': 5, '1m': 1 } as const;
/** One bar at each of the session's starts; the hourly ones open at 9:30, then on the hour. */
function starts(day: string, period: (typeof PERIODS)[number]): string[] {
  const at = (minute: number) =>
    new Date(Date.parse(`${day}T13:30:00Z`) + minute * 60_000).toISOString();
  if (period === '1h') return [0, 30, 90, 150, 210, 270, 330].map(at);
  return Array.from({ length: 390 / MINUTES[period] }, (_, i) => at(i * MINUTES[period]));
}
/** Sessions of the year before, for a stock-year that is laid out again. */
const OLD = ['2025-09-29', '2025-09-30', '2025-10-01', '2025-10-31'];
const within = (from: string, to: string) => [...OLD, ...DAYS].filter((d) => d >= from && d <= to);
const num = (x: number) => ({ toNumber: () => x });

const bars = {
  bars: {
    getBars: async (r: BarRequest) => ({
      bars: within(r.from, r.to).flatMap((day) =>
        starts(day, r.interval as '1h' | '5m').map((start) => ({
          start,
          open: num(close(day)),
          high: num(close(day) + 1),
          low: num(close(day) - 1),
          close: num(close(day)),
          volume: num(1_000),
        })),
      ),
    }),
  },
  minutes: async (_symbol: string, from: string, to: string) =>
    within(from, to).flatMap((day) =>
      starts(day, '1m').map((t) => ({
        t,
        o: close(day),
        h: close(day) + 1,
        l: close(day) - 1,
        c: close(day),
        v: 1_000,
      })),
    ),
  version: async () => ({ version: '57', dataThrough: '2026-10-30' }),
  close: async () => undefined,
} as unknown as StudioBarStore;

let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('The night’s intraday refresh on the shared connection (N967)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-lab-intraday-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    const sql = store.sql;
    for (const ddl of [...LAB_SCHEMA, ...INTRADAY_REFRESH_SCHEMA]) await sql.unsafe(ddl);
    for (const [instrument, symbol, cls] of [
      [STOCK, 'AAA', 'stock'],
      [SPY, 'SPY', 'etf'],
    ] as const) {
      await sql`
        insert into companion.instrument (id, symbol, asset_class, kind, display_name, venue, currency)
        values (${instrument}, ${symbol}, ${cls}, ${cls}, ${symbol}, 'X', 'USD')`;
      const own = `{${labColumns()
        .map(() => '0')
        .join(',')}}`;
      for (const day of DAYS) {
        await sql`
          insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
          values (${instrument}, '1d', ${day}, ${close(day)}, ${close(day) + 1}, ${close(day) - 1},
                  ${close(day)}, 1000000, ${close(day)}, 1000000)`;
        await sql`
          insert into lab.feature (instrument_id, bar_size, version, day, v)
          values (${instrument}, '1d', ${LAB_LIBRARY_VERSION}, ${day}, ${own}::text::real[])`;
      }
      // Built once before, as on the Studio: a refresh never starts on empty tables.
      for (const period of PERIODS) {
        for (const ddl of intradaySchema(INTRADAY_BARS[period])) await sql.unsafe(ddl);
        await sql`
          insert into ${sql.unsafe(`lab.bar_state_${period}`)} (instrument_id, year, store_version, days, bars)
          values (${instrument}, 2026, '56', 0, 0)`;
      }
    }
    await sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'AAA', ${STOCK}, '2016-01-04', null)`;
    await sql`
      insert into lab.bar_copy (store_version, data_through, counts) values (57, '2026-10-30', '{}')`;
  });

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('takes a date and an object as parameters after drizzle has wrapped the connection', async () => {
    const at = new Date('2026-12-31T10:35:32.123Z');
    const [row] = await store.sql<{ same: boolean; j: string }[]>`
      select ${at} = '2026-12-31T10:35:32.123Z'::timestamptz as same,
             (${store.sql.json({ a: 1 })}::jsonb ->> 'a') as j`;
    expect(row).toEqual({ same: true, j: '1' });
  });

  it('brings all three bar sizes up to date, marks each done and has nothing left to do', async () => {
    const lines: string[] = [];
    const pass = intradayRefresher(store.sql, INTRADAY_BARS, {
      openStore: async () => bars,
      blocked: () => undefined,
      now: () => new Date('2026-10-31T07:00:00Z'),
      log: (line) => lines.push(line),
    });
    // N969: the daily "what happened next" table is owed too; the hourly one once hours are in.
    expect(await pass()).toMatchObject({ started: ['1h', '5m', '1m', 'next 1d'] });
    await expect.poll(async () => (await pass()).running, { timeout: 60_000 }).toBeUndefined();

    expect(lines.filter((l) => l.includes('failed:'))).toEqual([]);
    const done = await store.sql<{ period: string; copy: string; ended: boolean; owed: string }[]>`
      select period, copy_version as copy, done_at >= started_at as ended, owed::text as owed
        from lab.intraday_refresh order by period`;
    expect([...done]).toEqual(
      ['1h', '1m', '5m'].map((period) => ({ period, copy: '1', ended: true, owed: '{}' })),
    );
    for (const [period, a] of [
      ['1h', 7],
      ['5m', 78],
      ['1m', 390],
    ] as const) {
      const [n] = await store.sql<{ n: number }[]>`
        select count(*)::int as n from ${store.sql.unsafe(`lab.feature_${period}`)}
         where instrument_id = ${SPY}::uuid`;
      expect(n?.n).toBe(a * DAYS.length);
    }
    const [next] = await store.sql<{ d: number; h: number }[]>`
      select (select count(*)::int from lab.next_1d) as d, (select count(*)::int from lab.next_1h) as h`;
    expect(next?.d).toBe(2 * (DAYS.length - 20));
    expect(next?.h).toBeGreaterThan(0);
    expect(await pass()).toMatchObject({ due: { '1h': 'done for copy 1' } });
  }, 90_000);

  it('lays out a 1-minute stock-year again though the stock left the year’s list, once (N978)', async () => {
    const sql = store.sql;
    for (const instrument of [STOCK, SPY])
      for (const day of OLD)
        await sql`
          insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
          values (${instrument}, '1d', ${day}, 49.5, 50, 49, 49.5, 1000000, 99, 1000000)`;
    // Held from an earlier copy; only SPY is on 2025's list now (no year before chooses AAA).
    await sql`
      insert into lab.bar_state_1m (instrument_id, year, store_version, days, bars, factors)
      values (${STOCK}, 2025, '56', 4, 1560, 'an earlier print')`;
    const first = await refreshIntraday(sql, bars, INTRADAY_BARS['1m']);
    expect(first).toMatchObject({ changed: 1, older: { built: 1, skipped: 0, failed: [] } });
    const [bar] = await sql<{ n: number; close: number }[]>`
      select count(*)::int as n, max(close) as close from lab.bar_1m
       where instrument_id = ${STOCK}::uuid and day < '2026-01-01'`;
    expect(bar).toEqual({ n: 390 * OLD.length, close: 49.5 });
    // Every bar of a member is ranked, the first and last sessions of a month included.
    const missing = await sql`
      select f.ts from lab.feature_1m f
       where f.instrument_id = ${STOCK}::uuid
         and not exists (select 1 from lab.feature_rank_1m r
                          where r.instrument_id = f.instrument_id and r.ts = f.ts)`;
    expect(missing.length).toBe(0);
    expect((await refreshIntraday(sql, bars, INTRADAY_BARS['1m'])).changed).toBe(0);
  }, 90_000);
});
