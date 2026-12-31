import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Bar, BarRequest, BarSeries } from '@tm/domain';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_FROM, runLabPass, sessionsBetween } from '../src/lab';
import {
  awaitingNightCopy,
  lastCopyAt,
  type LabCopySettings,
  type LaidOut,
  type NothingNew,
} from '../src/lab-copy';
import { labNotReady } from '../src/lab-ready';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * Pattern Lab's bars from the market store (N896) on a real local Postgres: the store's bars laid
 * out, copied over lab.bar, what rests on them worked out again with the values before kept, a
 * stock with too many differences held, and the way back. Postgres refuses root, so it skips there.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
/** Wednesday evening after the second read. */
const NOW = new Date('2026-12-17T02:00:00Z');
const LAST = '2026-12-16';
/** Five years: enough for a year's look-back twice, and quick on a shared machine. */
const START = '2022-01-03';
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STOCKS = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06'].map((symbol, i) => ({
  id: ids(i + 1),
  symbol,
}));
const MARKET = [
  { id: ids(901), symbol: 'SPY', cls: 'etf' },
  { id: ids(902), symbol: 'QQQ', cls: 'etf' },
  { id: ids(903), symbol: 'VIX', cls: 'index' },
];
const symbolOf = new Map([...STOCKS, ...MARKET].map((s) => [s.id, s.symbol]));
const id = (symbol: string) => [...symbolOf].find(([, s]) => s === symbol)![0];

let dir: string;
let store: LocalStore;
let settings: LabCopySettings = { on: false, accept: [] };
let laid: LaidOut | NothingNew = { nothing: 'not yet' };
const askedAfter: number[] = [];
let downloads: string[] = [];

/** The feed: a random walk; S04's days before 2023 are missing, as a listing the app links too late. */
const bars = async (requests: readonly BarRequest[]) =>
  requests.map((req) => {
    const symbol = symbolOf.get(req.instrumentId) as string;
    downloads.push(symbol);
    let seed = [...symbol].reduce((a, c) => a * 31 + c.charCodeAt(0), 7);
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    let price = 60 + (seed % 50);
    const out: Bar[] = [];
    for (const d of sessionsBetween(LAB_FROM, req.to)) {
      const open = price * (1 + (rand() - 0.5) * 0.01);
      const close = open * (1 + (rand() - 0.5) * 0.04);
      const x = (v: number) => new Decimal(v).toDecimalPlaces(2);
      price = close;
      const volume = new Decimal(Math.round(1e6 * (1 + rand())));
      if (d < req.from || d < START || (symbol === 'S04' && d < '2023-01-03')) continue;
      out.push({
        start: `${d}T14:30:00.000Z`,
        end: `${d}T21:00:00.000Z`,
        open: x(open),
        high: x(Math.max(open, close) * 1.004),
        low: x(Math.min(open, close) * 0.996),
        close: x(close),
        volume,
      });
    }
    return { bars: out, dataVersion: 'test', warnings: [] } as unknown as BarSeries;
  });

const pass = (now = NOW, log?: (line: string) => void) =>
  runLabPass(store.sql, bars, undefined, {
    now: () => now,
    ...(log ? { log } : {}),
    version: '0.4.0',
    platform: 'test',
    maxBarBatches: 10,
    copy: {
      settings: async () => settings,
      layOut: async (after) => {
        askedAfter.push(after);
        return 'nothing' in laid || laid.version > after ? laid : { nothing: 'no newer' };
      },
    },
  });

/** Everything that rests on the bars, as text, without times. */
async function everything(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, query] of Object.entries({
    bar: `select b.* from lab.bar b order by instrument_id, day`,
    feature: `select f.* from lab.feature f order by instrument_id, day`,
    rank: `select r.* from lab.feature_rank r order by instrument_id, day`,
    market: `select m.* from lab.market m order by day`,
    ml: `select instrument_id, day, v from lab.ml_feature order by instrument_id, day`,
    label: `select l.* from lab.ml_label l order by instrument_id, day`,
  })) {
    const [row] = await store.sql.unsafe(
      `select count(*)::text || ' ' || md5(string_agg(x::text, '|')) as h from (${query}) x`,
    );
    out[name] = (row as unknown as { h: string }).h;
  }
  return out;
}

const count = async (query: string) =>
  (
    (await store.sql.unsafe(`select count(*)::int as n from ${query}`))[0] as unknown as {
      n: number;
    }
  ).n;

describe.skipIf(isRoot)('Pattern Lab’s bars from the market store (N896)', () => {
  let before: Record<string, string>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-lab-copy-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    const sql = store.sql;
    for (const s of [...STOCKS.map((x) => ({ ...x, cls: 'stock' })), ...MARKET])
      await sql`
        insert into companion.instrument (id, symbol, asset_class, kind, display_name, venue, currency)
        values (${s.id}, ${s.symbol}, ${s.cls}, ${s.cls}, ${s.symbol}, 'X', 'USD')`;
    for (const s of STOCKS)
      await sql`
        insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
        values ('sp500', ${s.symbol}, ${s.id}, ${START}, null)`;
    await pass();
    // Two ml_v1 rows of days without a bar, as a history read earlier leaves them: one on a day the
    // store has a bar for (S04), one on a Saturday (S03). The way back must bring both back.
    for (const [symbol, day] of [
      ['S04', '2022-12-29'],
      ['S03', '2024-10-26'],
    ] as const)
      await sql`
        insert into lab.ml_feature (version, instrument_id, day, v)
        select version, instrument_id, ${day}::date, v from lab.ml_feature
         where instrument_id = ${id(symbol)}::uuid order by day desc limit 1`;
    before = await everything();
    // The store: the same bars, but for
    await sql`
      insert into lab.bar_copy_in select instrument_id, day, open, high, low, close, volume, close_raw, volume_raw
        from lab.bar where instrument_id <> ${id('VIX')}::uuid`;
    // S02: a volume corrected on one day; S03: an open;
    await sql`update lab.bar_copy_in set volume = volume * 1.3, volume_raw = volume_raw * 1.3
               where instrument_id = ${id('S02')}::uuid and day = '2024-10-21'`;
    await sql`update lab.bar_copy_in set open = low where instrument_id = ${id('S03')}::uuid and day = '2024-10-21'`;
    // S04: three earlier days the Lab lacks; S05: a dividend applied since;
    await sql`
      insert into lab.bar_copy_in
      select instrument_id, d::date, 70, 71, 69, 70, 1000, 70, 1000 from lab.bar_state,
             unnest(array['2022-12-28', '2022-12-29', '2022-12-30']) as d
       where instrument_id = ${id('S04')}::uuid`;
    await sql`update lab.bar_copy_in set open = open * 0.98, high = high * 0.98, low = low * 0.98, close = close * 0.98
               where instrument_id = ${id('S05')}::uuid and day < '2026-12-10'`;
    // S06: eleven days in another adjustment, more than T1 allows.
    await sql`update lab.bar_copy_in set open = open * 1.032, high = high * 1.032, low = low * 1.032, close = close * 1.032
               where instrument_id = ${id('S06')}::uuid and day between '2023-11-17' and '2023-12-04'`;
  }, 180_000);

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('changes nothing while it is off, and asks the store for nothing', async () => {
    laid = { version: 38, data_through: LAST, instruments: 8, rows: 1, missing: ['VIX'] };
    const out = await pass();
    expect(out.copiedVersion).toBeUndefined();
    expect(askedAfter).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  it('leaves the bars alone in an outlook window', async () => {
    settings = { on: true, accept: [] };
    await pass(new Date('2026-12-17T13:45:00Z'));
    expect(askedAfter).toEqual([]);
  });

  it('copies what differs, names why, keeps what it replaces and holds a stock beyond T1', async () => {
    const sql = store.sql;
    const lines: string[] = [];
    downloads = [];
    const out = await pass(NOW, (l) => lines.push(l));
    expect(out.copiedVersion).toBe(38);
    expect(downloads).toEqual([]);
    const causes = await sql<{ symbol: string; cause: string; n: number; added: number }[]>`
      select i.symbol, p.cause, count(*)::int as n, count(*) filter (where p.before is null)::int as added
        from lab.bar_prior p join companion.instrument i on i.id = p.instrument_id group by 1, 2 order by 1, 2`;
    expect(causes.map((c) => [c.symbol, c.cause, c.added])).toEqual([
      ['S02', 'volume', 0],
      ['S03', 'other', 0],
      ['S04', 'company', 3],
      ['S05', 'readjustment', 0],
    ]);
    expect(lines.find((l) => l.startsWith('lab bars from the store: version 38'))).toMatch(
      /HELD, more days differ than T1 allows: S06 \(11\); not in the store: VIX$/,
    );
    // The bars are the store's, S06's and the VIX's their own.
    expect(
      await count(`lab.bar_copy_in s join lab.bar b using (instrument_id, day)
        where instrument_id <> '${id('S06')}' and (s.open, s.close, s.volume) is distinct from (b.open, b.close, b.volume)`),
    ).toBe(0);
    expect(await count(`lab.bar where instrument_id = '${id('VIX')}'`)).toBeGreaterThan(1_200);
    // Features and ranks are worked out again in the same pass; the rows before are kept.
    expect(await labNotReady(sql)).toBeNull();
    const failed = await sql<
      { id: string; detail: string }[]
    >`select id, detail from lab.check_run where not passed`;
    expect([...failed]).toEqual([]);
    // Only the copy's own check, for the stock it holds.
    expect(out.checksFailed).toBe(1);
    const kept = await sql<{ symbol: string; first: string }[]>`
      select i.symbol, min(p.day)::text as first from lab.feature_prior p
        join companion.instrument i on i.id = p.instrument_id group by 1 order by 1`;
    expect(kept.map((k) => k.symbol)).toEqual(['S02', 'S03', 'S04', 'S05']);
    expect(kept[0]!.first).toBe('2024-10-21');
    // ml_v1: S05's dividend leaves its rows and labels; S03's open moves ten labels.
    const ml = await sql<{ symbol: string }[]>`
      select distinct i.symbol from lab.ml_feature_prior p
        join companion.instrument i on i.id = p.instrument_id order by 1`;
    expect(ml.map((r) => r.symbol)).not.toContain('S05');
    const labels = await sql<{ symbol: string; n: number; last: string }[]>`
      select i.symbol, count(*)::int as n, max(p.day)::text as last from lab.ml_label_prior p
        join companion.instrument i on i.id = p.instrument_id group by 1`;
    // The entry is the next day's open, so only the label of the day before reads it.
    expect([...labels]).toEqual([{ symbol: 'S03', n: 1, last: '2024-10-18' }]);
    // S04's three added days have rows and labels of their own.
    for (const table of ['feature', 'ml_feature', 'ml_label'])
      expect(
        await count(`lab.${table} where instrument_id = '${id('S04')}' and day < '2023-01-01'`),
      ).toBe(3);
  });

  it('knows when the last copy came, on the client drizzle has wrapped (N966)', async () => {
    const at = await lastCopyAt(store.sql);
    expect(at).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - at!.getTime())).toBeLessThan(3_600_000);
    // Inside a night (02:00 to 08:00 New York) this threw and failed the whole pass.
    expect(awaitingNightCopy(new Date('2099-01-05T08:00:00Z'), at, '02:00')).toBe(true);
  });

  it('copies nothing again until the store has a newer night, or a name is accepted', async () => {
    const after = await everything();
    askedAfter.length = 0;
    expect((await pass()).copiedVersion).toBeUndefined();
    expect(askedAfter).toEqual([38]);
    expect(await everything()).toEqual(after);
    settings = { on: true, accept: ['S06'] };
    expect((await pass()).copiedVersion).toBe(38);
    expect(
      await count(`lab.bar_prior where instrument_id = '${id('S06')}' and cause = 'other'`),
    ).toBe(11);
  });

  it('goes back to every value as it was', async () => {
    settings = { on: false, accept: [] };
    downloads = [];
    await pass();
    expect(downloads).toEqual([]);
    expect(await everything()).toEqual(before);
    expect(await labNotReady(store.sql)).toBeNull();
    // Once: the next pass finds nothing left to put back.
    await pass();
    expect(await everything()).toEqual(before);
  });

  it('downloads a stock again on the way back when its bars moved after the copy', async () => {
    const sql = store.sql;
    settings = { on: true, accept: ['S06'] };
    expect((await pass()).copiedVersion).toBe(38);
    // A dividend after the copy: S04's whole history is on another basis since.
    await sql`update lab.bar set close = close * 0.99 where instrument_id = ${id('S04')}::uuid and day < '2026-12-01'`;
    settings = { on: false, accept: [] };
    await pass();
    downloads = [];
    await pass();
    await pass();
    expect(new Set(downloads)).toEqual(new Set(['S04']));
    const now = await everything();
    expect({ ...now, ml: '' }).toEqual({ ...before, ml: '' });
    expect(
      await count(`lab.ml_feature where instrument_id = '${id('S04')}' and day < '2023-01-01'`),
    ).toBe(0);
    expect(await count(`lab.bar_prior where undo is distinct from 'done'`)).toBe(0);
  });

  it('refuses a store whose bars differ on too many days, and keeps the companion’s', async () => {
    const sql = store.sql;
    await sql`update lab.bar_copy_in set close = close * 1.05 where day in ('2026-12-14', '2026-12-15', '2026-12-16')`;
    settings = { on: true, accept: [] };
    laid = { version: 39, data_through: LAST, instruments: 8, rows: 1, missing: [] };
    const lines: string[] = [];
    const held = await everything();
    expect((await pass(NOW, (l) => lines.push(l))).copiedVersion).toBeUndefined();
    // S04 (three added days) and S06 (eleven) pass T1's own allowance with these three on top.
    expect(lines.find((l) => l.includes('not copied: '))).toMatch(
      /bars differ beyond T1 .*Most on 2026-12-14 \(\d\), 2026-12-15 \(\d\), 2026-12-16 \(\d\).*; held: S04 \(6\), S06 \(14\)/,
    );
    expect(await everything()).toEqual(held);
    // The three days named, the same store passes; S06 still waits for its own name.
    settings = { on: true, accept: ['2026-12-14', '2026-12-15', '2026-12-16'] };
    lines.length = 0;
    expect((await pass(NOW, (l) => lines.push(l))).copiedVersion).toBe(39);
    expect(lines.find((l) => l.startsWith('lab bars from the store'))).toContain('S06 (11)');
  });

  it('leaves a history that has ended to the store, and downloads the others (N937)', async () => {
    const sql = store.sql;
    // S05 left the market in September; its copied prices are not the feed's (a factor of 0.98).
    for (const table of ['bar', 'bar_copy_in'])
      await sql`delete from lab.${sql(table)} where instrument_id = ${id('S05')}::uuid and day > '2026-09-30'`;
    await sql`update lab.bar_state set last_day = '2026-09-30' where instrument_id = ${id('S05')}::uuid`;
    const closes = `lab.bar b join lab.bar_copy_in c using (instrument_id, day)
      where instrument_id = '${id('S05')}' and b.close = c.close`;
    const same = await count(closes);
    expect(same).toBeGreaterThan(1_000);
    downloads = [];
    await pass(new Date('2026-12-18T02:00:00Z'));
    expect(new Set(downloads)).toEqual(
      new Set(['S01', 'S02', 'S03', 'S04', 'S06', 'SPY', 'QQQ', 'VIX']),
    );
    expect(await count(closes)).toBe(same);
    expect(
      await count(`lab.bar_state where instrument_id = '${id('S05')}' and tried_for = '2026-12-17'
        and settled_for = '2026-12-17' and status = 'ok'`),
    ).toBe(1);
    // With the copy off it is the companion's own again.
    settings = { on: false, accept: [] };
    downloads = [];
    await pass(new Date('2026-12-19T02:00:00Z'));
    expect(downloads).toContain('S05');
  });
});
