import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Bar, BarRequest, BarSeries } from '@tm/domain';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MembershipPeriod } from '../src/api';
import { localDatabase } from '../src/features';
import { LAB_FROM, runLabPass, sessionsBetween } from '../src/lab';
import type { LabCopySettings } from '../src/lab-copy';
import { memberListLines, memberListStatus, refusal, setMemberList } from '../src/lab-members';
import { labNotReady } from '../src/lab-ready';
import { startLocalStore, type LocalStore } from '../src/store';
import { saveMembership } from '../src/sync';
import { freePort } from './free-port';

/**
 * Pattern Lab on the corrected member list (N902) on a real local Postgres: a company only that list
 * names gets its bars from the market store, every day is ranked again over the list's members, the
 * other readers' list stays, and one switch puts everything back. Postgres refuses root, so it skips there.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const NOW = new Date('2026-12-17T02:00:00Z');
const LAST = '2026-12-16';
const START = '2025-06-02';
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STOCKS = Array.from({ length: 21 }, (_, i) => `S${String(i + 1).padStart(2, '0')}`);
const NAMES = [...STOCKS, 'OLD.2026', 'SPY', 'QQQ', 'VIX'];
const id = (symbol: string) => ids(NAMES.indexOf(symbol) + 1);
const OLD = id('OLD.2026');

let dir: string;
let store: LocalStore;
let settings: LabCopySettings = { on: false, accept: [] };
let downloads: string[] = [];

const walk = (symbol: string, from: string, to: string): Bar[] => {
  let seed = [...symbol].reduce((a, c) => a * 31 + c.charCodeAt(0), 7);
  const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  let price = 60 + (seed % 50);
  const x = (v: number) => new Decimal(v).toDecimalPlaces(2);
  return sessionsBetween(START, to).flatMap((d) => {
    const open = price * (1 + (rand() - 0.5) * 0.01);
    const close = open * (1 + (rand() - 0.5) * 0.04);
    price = close;
    const volume = new Decimal(Math.round(1e6 * (1 + rand())));
    if (d < from) return [];
    return [
      {
        start: `${d}T14:30:00.000Z`,
        end: `${d}T21:00:00.000Z`,
        open: x(open),
        high: x(Math.max(open, close) * 1.004),
        low: x(Math.min(open, close) * 0.996),
        close: x(close),
        volume,
      } as unknown as Bar,
    ];
  });
};

const bars = async (requests: readonly BarRequest[]) =>
  requests.map((req) => {
    downloads.push(req.instrumentId);
    const symbol = NAMES.find((n) => id(n) === req.instrumentId) as string;
    return {
      bars: walk(symbol, req.from, req.to),
      dataVersion: 'test',
      warnings: [],
    } as unknown as BarSeries;
  });

const pass = () =>
  runLabPass(store.sql, bars, undefined, {
    now: () => NOW,
    version: '0.4.0',
    platform: 'test',
    maxBarBatches: 10,
    copy: {
      settings: async () => settings,
      layOut: async (after) =>
        after >= 38
          ? { nothing: 'no newer' }
          : { version: 38, data_through: LAST, instruments: 22, rows: 1, missing: [] },
    },
  });

async function everything(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, query] of Object.entries({
    bar: `select b.* from lab.bar b order by instrument_id, day`,
    state: `select instrument_id, status, first_day, last_day from lab.bar_state order by 1`,
    feature: `select f.* from lab.feature f order by instrument_id, day`,
    rank: `select r.* from lab.feature_rank r order by instrument_id, day`,
    market: `select m.* from lab.market m order by day`,
    ml: `select instrument_id, day, v from lab.ml_feature order by instrument_id, day`,
    members: `select * from lab.membership order by 1, 2, 4`,
    list: `select * from lab.pattern_membership order by 1, 2, 4`,
  })) {
    const [row] = await store.sql.unsafe(
      `select count(*)::text || ' ' || md5(string_agg(x::text, '|')) as h from (${query}) x`,
    );
    out[name] = (row as unknown as { h: string }).h;
  }
  return out;
}

const period = (symbol: string, instrument: string, from: string, to: string | null) =>
  ({
    groupId: 'sp500',
    symbol,
    instrumentId: instrument,
    fromDate: from,
    toDate: to,
  }) satisfies MembershipPeriod;

describe.skipIf(isRoot)('Pattern Lab on the corrected member list (N902)', () => {
  let before: Record<string, string>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-lab-members-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    const sql = store.sql;
    for (const symbol of NAMES) {
      const cls = symbol === 'VIX' ? 'index' : ['SPY', 'QQQ'].includes(symbol) ? 'etf' : 'stock';
      await sql`
        insert into companion.instrument (id, symbol, asset_class, kind, display_name, venue, currency)
        values (${id(symbol)}, ${symbol}, ${cls}, ${cls}, ${symbol}, 'X', 'USD')`;
    }
    const same = STOCKS.slice(1).map((s) => period(s, id(s), LAB_FROM, null));
    // The held list has S01 in the index since 2016; it was another company under that ticker, gone in
    // September, and S01 itself joined in October.
    await saveMembership(sql, [...same, period('S01', id('S01'), LAB_FROM, null)]);
    await saveMembership(
      sql,
      [
        ...same,
        period('S01', OLD, LAB_FROM, '2026-09-15'),
        period('S01', id('S01'), '2026-10-01', null),
      ],
      'membership_corrected',
    );
    await pass();
    before = await everything();
    settings = { on: true, accept: [] };
    // The store holds the same bars, and the former company's once the list names it.
    await sql`
      insert into lab.bar_copy_in select instrument_id, day, open, high, low, close, volume, close_raw, volume_raw from lab.bar`;
    await pass();
    expect(await everything()).toEqual(before);
  }, 180_000);

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('says what the two lists differ in, and refuses what it cannot price', async () => {
    const s = await memberListStatus(store.sql);
    expect([s.list, s.corrected, s.changed.length]).toEqual(['held', 22, 3]);
    expect(memberListLines(s)[1]).toBe(
      'Only in the corrected list (2): sp500 S01 2016-01-04 to 2026-09-15; sp500 S01 2026-10-01 to now',
    );
    expect(refusal(s, true)).toBeNull();
    expect(refusal(s, false)).toMatch(/only in the market store/);
    expect(refusal({ ...s, corrected: 0 }, true)).toMatch(/not here yet/);
    expect(refusal({ ...s, unpriced: ['DD from 1996-01-02'] }, true)).toMatch(/DD from 1996/);
  });

  it('ranks over the corrected members, with the store’s prices, and moves no other reader', async () => {
    const sql = store.sql;
    await setMemberList(sql, 'corrected');
    expect(await labNotReady(sql)).toMatch(/ranks are being worked out again/);
    expect((await sql`select 1 from lab.rank_state where redo_from is not null`).length).toBe(1);
    const old = walk('OLD.2026', START, '2026-09-14').map((b) => ({
      instrument_id: OLD,
      day: b.start.slice(0, 10),
      open: b.open.toNumber(),
      high: b.high.toNumber(),
      low: b.low.toNumber(),
      close: b.close.toNumber(),
      volume: b.volume.toNumber(),
      close_raw: b.close.toNumber(),
      volume_raw: b.volume.toNumber(),
    }));
    await sql`insert into lab.bar_copy_in ${sql(old)}`;
    downloads = [];
    const out = await pass();
    expect(out.copiedVersion).toBe(38);
    expect(downloads).not.toContain(OLD);
    expect(await labNotReady(sql)).toBeNull();
    const after = await everything();
    expect(after.members).toBe(before.members);
    expect(after.ml).toBe(before.ml);
    expect(after.list).not.toBe(before.list);
    expect(after.rank).not.toBe(before.rank);
    // The other stocks' bars and features are the ones they were.
    const [others] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.feature where instrument_id = ${OLD}::uuid`;
    expect(others!.n).toBe(old.length);
    const ranked = await sql<{ id: string; first: string; last: string }[]>`
      select instrument_id::text as id, min(day)::text as first, max(day)::text as last
        from lab.feature_rank where instrument_id in (${OLD}, ${id('S01')}) group by 1 order by 1`;
    expect([...ranked]).toEqual([
      { id: id('S01'), first: '2026-10-01', last: LAST },
      { id: OLD, first: START, last: '2026-09-14' },
    ]);
    const [p] = await sql<{ cause: string; n: number }[]>`
      select cause, count(*)::int as n from lab.bar_prior where instrument_id = ${OLD}::uuid group by 1`;
    expect(p).toEqual({ cause: 'company', n: others!.n });
    // Nothing is left to do, and a stored pass stays as it is.
    expect((await pass()).rankedDays).toBe(0);
    expect(await everything()).toEqual(after);
  });

  it('goes back with one switch', async () => {
    await setMemberList(store.sql, 'held');
    await pass();
    const now = await everything();
    expect(now.rank).toBe(before.rank);
    expect(now.market).toBe(before.market);
    expect(now.list).toBe(before.list);
    expect(await labNotReady(store.sql)).toBeNull();
    // With the copy off as well, nothing of the former company is left.
    settings = { on: false, accept: [] };
    await pass();
    expect(await everything()).toEqual(before);
  });
});
