import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LabSymbolBarsAnswer } from '@tm/db';
import { tradingDays } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import {
  fetchPremarketDay,
  LAB_PREMARKET_SCHEMA,
  repairPremarket,
  type AskBars,
} from '../src/lab-premarket';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The pre-market loader on a real local Postgres (index outlook reading 23):
 * a member is asked for under the ticker the feed keeps it under that day, and
 * a row whose 09:30 open is far from the member's own open is another
 * company's: left out at fetch time, emptied by `repair` where already stored.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const TRANE = '00000000-0000-4000-8000-00000000000a';
const MSFT = '00000000-0000-4000-8000-00000000000b';
const DAY = '2018-06-01';

const bars = (price: number) =>
  JSON.stringify([
    { t: `${DAY}T12:00:00Z`, o: price, h: price, l: price, c: price, v: 100, vw: price },
    { t: `${DAY}T13:30:00Z`, o: price, h: price, l: price, c: price, v: 1000, vw: price },
  ]);

let dir: string;
let store: LocalStore;
const asked: string[][] = [];
const feed: Record<string, string> = { TT: bars(54.5), IR: bars(31), MSFT: bars(100.5) };
const ask: AskBars = async (request) => {
  asked.push(request.symbols);
  return {
    bars: Object.fromEntries(request.symbols.map((s) => [s, feed[s] ?? '[]'])),
  } as unknown as LabSymbolBarsAnswer;
};
const cloud = { ask: ((_kind: string, request: never) => ask(request)) as never };

describe.skipIf(isRoot)('pre-market loader on the host (index outlook reading 23)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-premarket-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    for (const ddl of LAB_PREMARKET_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'IR', ${TRANE}, '2010-11-17', '2020-03-03'),
             ('sp500', 'MSFT', ${MSFT}, '2000-01-03', null),
             ('ndx', 'MSFT', ${MSFT}, '2000-01-03', null)`;
    // Adjusted opens 27 and 50 with a factor of 2: as traded, 54 and 100.
    await store.sql`
      insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
      values (${TRANE}, '1d', ${DAY}, 27, 28, 26, 27.5, 1000, 55, 500),
             (${MSFT}, '1d', ${DAY}, 50, 51, 49, 50.5, 1000, 101, 500)`;
  });

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('asks for Ingersoll-Rand plc as TT and stores it under the member’s symbol', async () => {
    const r = await fetchPremarketDay(store.sql, ask, DAY);
    expect(asked).toEqual([['TT', 'MSFT']]);
    expect(r).toEqual({ members: 2, withBars: 2, dropped: [] });
  });

  it('repair fetches a stale ticker again and empties another company’s row', async () => {
    // As stored before the fix: Gardner Denver under IR, and a wrong MSFT row.
    await store.sql`
      update lab.premarket set ticker = 'IR', open_0930 = 31, pre_last = 31 where symbol = 'IR'`;
    await store.sql`update lab.premarket set open_0930 = 10 where symbol = 'MSFT'`;
    const repair = await repairPremarket(store.sql, cloud);
    expect(repair).toEqual({
      refetched: 1,
      emptied: [`${DAY} MSFT as MSFT`],
      otherCompanies: [],
    });
    const rows = await store.sql<
      { symbol: string; ticker: string; pre_bars: number; open_0930: number | null }[]
    >`select symbol, ticker, pre_bars, open_0930 from lab.premarket order by symbol`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { symbol: 'IR', ticker: 'TT', pre_bars: 1, open_0930: 54.5 },
      { symbol: 'MSFT', ticker: 'MSFT', pre_bars: 0, open_0930: null },
    ]);
    const [day] = await store.sql<{ with_bars: number }[]>`select with_bars from lab.premarket_day`;
    expect(day?.with_bars).toBe(1);
    // Once clean, a second pass changes nothing.
    expect(await repairPremarket(store.sql, cloud)).toEqual({
      refetched: 0,
      emptied: [],
      otherCompanies: [],
    });
  });

  it('leaves another company’s bars out at fetch time and names them', async () => {
    feed.TT = bars(31);
    feed.MSFT = bars(100.5);
    const r = await fetchPremarketDay(store.sql, ask, DAY);
    expect(r.withBars).toBe(1);
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]).toContain('IR as TT');
  });

  it('repair empties a member whose opens sit away from its own on most days', async () => {
    // 25 days of a member 26% below its own open (inside the one-day tolerance),
    // and a clean member beside it.
    const OTHER = '00000000-0000-4000-8000-00000000000c';
    const CLEAN = '00000000-0000-4000-8000-00000000000d';
    await store.sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'OLDCO', ${OTHER}, '2000-01-03', null),
             ('sp500', 'FINE', ${CLEAN}, '2000-01-03', null)`;
    const days = tradingDays('2019-01-02', '2019-02-06');
    expect(days).toHaveLength(25);
    for (const day of days) {
      await store.sql`
        insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
        values (${OTHER}, '1d', ${day}, 50, 51, 49, 50, 1000, 50, 1000),
               (${CLEAN}, '1d', ${day}, 20, 21, 19, 20, 1000, 20, 1000)`;
      await store.sql`
        insert into lab.premarket (day, symbol, ticker, pre_bars, pre_last, pre_volume, open_0930, close_0935)
        values (${day}, 'OLDCO', 'OLDCO', 3, 37, 500, 37, 37.1),
               (${day}, 'FINE', 'FINE', 3, 20.1, 500, 20.2, 20.3)`;
    }
    const repair = await repairPremarket(store.sql, cloud);
    expect(repair.emptied).toEqual([]);
    expect(repair.otherCompanies).toEqual(['OLDCO as OLDCO (25 days)']);
    const [left] = await store.sql<{ oldco: number; fine: number }[]>`
      select count(*) filter (where symbol = 'OLDCO' and open_0930 is not null)::int as oldco,
             count(*) filter (where symbol = 'FINE' and open_0930 is not null)::int as fine
        from lab.premarket`;
    expect(left).toEqual({ oldco: 0, fine: 25 });
    expect((await repairPremarket(store.sql, cloud)).otherCompanies).toEqual([]);
  });
});
