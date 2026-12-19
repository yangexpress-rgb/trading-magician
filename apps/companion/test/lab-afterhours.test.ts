import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LabSymbolBarsAnswer } from '@tm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import {
  afterHoursCoverage,
  afterHoursFrom,
  fetchAfterHours,
  fetchAfterHoursDay,
  isClosingPrint,
  LAB_AFTERHOURS_SCHEMA,
  otherCompanyAfterHours,
  summarizeAfterHours,
  type AfterHoursBar,
} from '../src/lab-afterhours';
import type { AskBars } from '../src/lab-premarket';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

const bar = (t: string, c: number, v: number, n: number, vw = c): AfterHoursBar => ({
  t,
  o: c,
  h: c,
  l: c,
  c,
  v,
  n,
  vw,
});

describe('members’ after-hours summary (outlook-model 4, reading 52)', () => {
  it('starts five minutes after the close, 13:05 on a half day', () => {
    expect(afterHoursFrom('2024-12-18')).toBe('16:05');
    expect(afterHoursFrom('2024-12-24')).toBe('13:05');
    expect(afterHoursFrom('2024-11-29')).toBe('13:05');
    expect(afterHoursFrom('2024-12-25')).toBeNull();
  });

  it('keeps the last price by 20:00, the trades, volume and VWAP', () => {
    const r = summarizeAfterHours('2024-12-18', 'AAPL', 'AAPL', [
      bar('2024-12-19T00:55:00Z', 250.5, 300, 40),
      bar('2024-12-18T21:05:00Z', 249, 100, 10, 249.2),
    ]);
    expect(r).toEqual({
      day: '2024-12-18',
      symbol: 'AAPL',
      ticker: 'AAPL',
      ahBars: 2,
      ahTrades: 50,
      ahFirstT: '2024-12-18T21:05:00Z',
      ahLastT: '2024-12-19T00:55:00Z',
      ahLast: 250.5,
      ahVolume: 400,
      ahVwap: (249.2 * 100 + 250.5 * 300) / 400,
      ahClosePrints: 0,
      ahOtherCompany: false,
    });
    const none = summarizeAfterHours('2024-12-18', 'XYZ', 'XYZ', []);
    expect([none.ahBars, none.ahTrades, none.ahLast, none.ahVwap]).toEqual([0, 0, null, null]);
  });

  it('leaves a closing print at the official close out of everything', () => {
    // 16:26 New York: the late-reported closing print, all four prices at the 248.50 close.
    const print = bar('2024-12-18T21:25:00Z', 248.5, 90_000, 1);
    const trade = bar('2024-12-18T21:30:00Z', 249, 100, 12, 249.1);
    expect(isClosingPrint(print, 248.5)).toBe(true);
    expect(isClosingPrint({ ...print, h: 248.6 }, 248.5)).toBe(false);
    expect(isClosingPrint(print, null)).toBe(false);
    const r = summarizeAfterHours('2024-12-18', 'AAPL', 'AAPL', [trade, print], 248.5);
    expect([r.ahBars, r.ahTrades, r.ahVolume, r.ahLast, r.ahFirstT]).toEqual([
      1,
      12,
      100,
      249,
      '2024-12-18T21:30:00Z',
    ]);
    // Only the print: no after-hours trading at all.
    const only = summarizeAfterHours('2024-12-18', 'AAPL', 'AAPL', [print], 248.5);
    expect([only.ahBars, only.ahLast]).toEqual([0, null]);
  });

  it('reads a last price far from the day’s own close as another company’s', () => {
    const row = summarizeAfterHours('2024-12-18', 'IR', 'IR', [
      bar('2024-12-18T22:00:00Z', 31, 5, 1),
    ]);
    expect(otherCompanyAfterHours(row, 54.5)).toBe(true);
    expect(otherCompanyAfterHours(row, 33)).toBe(false);
    // An earnings move of 20% stays.
    expect(otherCompanyAfterHours(row, 38.7)).toBe(false);
    expect(otherCompanyAfterHours(row, null)).toBe(false);
  });
});

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const AAPL = '00000000-0000-4000-8000-0000000000a1';
const MSFT = '00000000-0000-4000-8000-0000000000a2';
const DAY = '2024-12-18';

let dir: string;
let store: LocalStore;
const asked: { symbols: string[]; from: string; to: string }[] = [];
let feed: Record<string, string> = {};
const ask: AskBars = async (request) => {
  asked.push({ symbols: request.symbols, from: request.from, to: request.to });
  return {
    bars: Object.fromEntries(request.symbols.map((s) => [s, feed[s] ?? '[]'])),
  } as unknown as LabSymbolBarsAnswer;
};

describe.skipIf(isRoot)('after-hours loader on the host', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-afterhours-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    for (const ddl of LAB_AFTERHOURS_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'AAPL', ${AAPL}, '2000-01-03', null),
             ('ndx', 'AAPL', ${AAPL}, '2000-01-03', null),
             ('sp500', 'MSFT', ${MSFT}, '2000-01-03', null)`;
    await store.sql`
      insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
      values (${AAPL}, '1d', ${DAY}, 248, 251, 247, 248.5, 1000, 248.5, 1000),
             (${MSFT}, '1d', ${DAY}, 440, 450, 435, 437.4, 1000, 437.4, 1000),
             (${AAPL}, '1d', '2024-12-17', 248, 251, 247, 248.0, 1000, 248.0, 1000),
             (${MSFT}, '1d', '2024-12-17', 440, 450, 435, 437.0, 1000, 437.0, 1000),
             (${AAPL}, '1d', '2024-12-16', 248, 251, 247, 248.0, 1000, 248.0, 1000)`;
  }, 120_000);

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('asks for 16:05 to 20:00 and stores one row a member, another company’s left out', async () => {
    feed = {
      // A trade at 16:05 and the closing print at 16:26 (at the 248.50 close): the print is left out.
      AAPL: JSON.stringify([
        bar(`${DAY}T21:05:00Z`, 249, 100, 12),
        bar(`${DAY}T21:25:00Z`, 248.5, 90_000, 1),
      ]),
      MSFT: JSON.stringify([bar(`${DAY}T22:00:00Z`, 200, 10, 2)]),
    };
    const r = await fetchAfterHoursDay(store.sql, ask, DAY);
    expect(asked).toEqual([{ symbols: ['AAPL', 'MSFT'], from: '16:05', to: '20:00' }]);
    expect(r.members).toBe(2);
    expect(r.withBars).toBe(1);
    expect([r.held, r.closePrints]).toEqual([true, 1]);
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]).toContain('MSFT as MSFT');
    const rows = await store.sql<
      {
        symbol: string;
        ah_bars: number;
        ah_trades: number;
        ah_last: number | null;
        ah_close_prints: number;
        ah_other_company: boolean;
      }[]
    >`
      select symbol, ah_bars, ah_trades, ah_last, ah_close_prints, ah_other_company
        from lab.afterhours order by symbol`;
    expect(rows.map((x) => ({ ...x }))).toEqual([
      {
        symbol: 'AAPL',
        ah_bars: 1,
        ah_trades: 12,
        ah_last: 249,
        ah_close_prints: 1,
        ah_other_company: false,
      },
      {
        symbol: 'MSFT',
        ah_bars: 0,
        ah_trades: 0,
        ah_last: null,
        ah_close_prints: 0,
        ah_other_company: true,
      },
    ]);
  });

  it('fetches again a day stored with no member trading, and only that day', async () => {
    await store.sql`
      insert into lab.afterhours_day (day, members, with_bars) values ('2024-12-17', 2, 0)`;
    asked.length = 0;
    feed = { AAPL: JSON.stringify([bar('2024-12-17T21:05:00Z', 249, 100, 12)]) };
    const stored = await fetchAfterHours(
      store.sql,
      { ask: (_k, req) => ask(req as never) as never },
      {
        from: '2024-12-17',
        to: DAY,
      },
    );
    expect(stored).toBe(1);
    expect(asked).toHaveLength(1);
    const cov = await afterHoursCoverage(store.sql);
    expect(cov).toEqual([
      {
        year: 2024,
        days: 2,
        emptyDays: 0,
        medianShare: 0.5,
        minShare: 0.5,
        medianTrades: 6,
        closePrints: 1,
        closePrintShare: 1 / 3,
        otherCompanyRows: 1,
      },
    ]);
  });

  it('does not read a day before 95% of its members’ closes are in, and says why', async () => {
    // 2024-12-16: only AAPL's close is in (1 of 2 members).
    asked.length = 0;
    const r = await fetchAfterHoursDay(store.sql, ask, '2024-12-16');
    expect(r.held).toBe(false);
    expect(r.reason).toContain('1/2 members have their 2024-12-16 close');
    expect(asked).toHaveLength(0);
    const [day] = await store.sql<{ n: number }[]>`
      select count(*)::int as n from lab.afterhours_day where day = '2024-12-16'`;
    expect(day?.n).toBe(0);
    // The resumable fetch logs it and stores nothing; it is read again later.
    const lines: string[] = [];
    const stored = await fetchAfterHours(
      store.sql,
      { ask: (_k, req) => ask(req as never) as never },
      { from: '2024-12-16', to: '2024-12-16', log: (l) => lines.push(l) },
    );
    expect(stored).toBe(0);
    expect(lines[0]).toMatch(/^2024-12-16: not read: 1\/2 members/);
  });
});
