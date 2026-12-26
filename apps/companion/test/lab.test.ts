import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeOwnFeatures,
  labColumns,
  labDataLine,
  LabCheckResult,
  LabStatusPush,
  rowDifferences,
  type BarRequest,
  type BarSeries,
  type Bar,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  barsFinalAt,
  expectedLastDay,
  loadSeries,
  real,
  runLabPass,
  sessionsBetween,
  LAB_FROM,
} from '../src/lab';
import { localDatabase } from '../src/features';
import { formerInstrumentId } from '../src/lab-former';
import { barCorrections, correctionLines } from '../src/lab-corrections';
import { labNotReady } from '../src/lab-ready';
import {
  hasMark,
  markStale,
  progressLine,
  repairProgress,
  staleFeatures,
  staleLines,
} from '../src/lab-stale';
import { connectRunningStore, startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * Pattern Lab P0 on the ML host (requirements v0.1 §3–§4, N741, ADR 0205),
 * on a real local Postgres with a stand-in for the cloud's bars: the point-in-
 * time universe with former and unresolved members, the bar download and its
 * re-based-history rule, features computed once and appended, ranks over each
 * day's members, and the checks. Postgres refuses root, so it skips there.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const NOW = new Date('2026-12-17T01:00:00Z');
const LAST = '2026-12-16';

const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** 24 members (one left in 2020), SPY, QQQ and the VIX, plus a member the feed has nothing for. */
const MEMBERS = Array.from({ length: 24 }, (_, i) => ({
  id: ids(i + 1),
  symbol: `S${String(i + 1).padStart(2, '0')}`,
}));
const SPY = ids(901);
const QQQ = ids(902);
const VIX = ids(903);
const NODATA = ids(999);

let dir: string;
let store: LocalStore;
/** Per symbol, a factor applied to every adjusted price before this day (a dividend's re-basing). */
const rebase = new Map<string, { before: string; factor: number }>();
/** Symbols whose adjusted prices the feed rounds to the cent, as Alpaca does. */
const cents = new Set<string>();
/** Per symbol, the last day the feed has (a halted listing the membership file still names). */
const stopAfter = new Map<string, string>();
/** Per symbol, a day the feed first reports with part of its volume, as soon after the close. */
const partVolume = new Map<string, string>();
let calls = 0;
/** Per symbol, the days the feed reports with zero volume (a dead or reused ticker). */
const zeroVolume = new Map<string, (day: string) => boolean>();
/** Every bar request made: symbol and adjustment. */
const requested: { symbol: string; adjustment: string }[] = [];

function series(symbol: string, req: BarRequest): BarSeries {
  let seed = [...symbol].reduce((a, c) => a * 31 + c.charCodeAt(0), 7);
  const rand = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
  let price = 50 + (seed % 100);
  const bars: Bar[] = [];
  const r = rebase.get(symbol);
  requested.push({ symbol, adjustment: req.adjustment });
  for (const d of sessionsBetween(LAB_FROM, req.to)) {
    const open = price * (1 + (rand() - 0.5) * 0.01);
    const close = open * (1 + (rand() - 0.5) * 0.04);
    const high = Math.max(open, close) * (1 + rand() * 0.01);
    const low = Math.min(open, close) * (1 - rand() * 0.01);
    const share = partVolume.get(symbol) === d ? 0.34 : 1;
    const volume = zeroVolume.get(symbol)?.(d) ? 0 : Math.round(1e6 * (1 + rand()) * share);
    price = close;
    if (d < req.from) continue;
    if (stopAfter.has(symbol) && d > (stopAfter.get(symbol) as string)) break;
    const k = req.adjustment !== 'none' && r && d < r.before ? r.factor : 1;
    const price$ = (x: number) =>
      req.adjustment !== 'none' && cents.has(symbol)
        ? new Decimal(x * k).toDecimalPlaces(2)
        : new Decimal(x * k);
    bars.push({
      start: `${d}T14:30:00.000Z`,
      end: `${d}T21:00:00.000Z`,
      open: price$(open),
      high: price$(high),
      low: price$(low),
      close: price$(close),
      volume: new Decimal(volume),
    });
  }
  return { bars, dataVersion: 'test', warnings: [] } as unknown as BarSeries;
}

const symbolOf = new Map<string, string>([
  ...MEMBERS.map((m) => [m.id, m.symbol] as [string, string]),
  [SPY, 'SPY'],
  [QQQ, 'QQQ'],
  [VIX, 'VIX'],
  [ids(950), 'WRONG'],
  [ids(951), 'REUSE'],
]);

const bars = async (requests: readonly BarRequest[]) => {
  calls++;
  return requests.map((req) =>
    req.instrumentId === NODATA
      ? new Error('no bars for this symbol')
      : series(symbolOf.get(req.instrumentId) ?? 'X', req),
  );
};

const pass = (
  now = NOW,
  log?: (line: string) => void,
  maxBarBatches = 10,
  maxFeatureInstruments = 100,
) =>
  runLabPass(store.sql, bars, undefined, {
    now: () => now,
    ...(log ? { log } : {}),
    version: '0.4.0',
    platform: 'test',
    maxBarBatches,
    maxFeatureInstruments,
    random: (() => {
      let s = 1;
      return () => (s = (s * 48_271) % 2_147_483_647) / 2_147_483_647;
    })(),
  });

describe.skipIf(isRoot)('Pattern Lab data lake and features (N741)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-lab-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    // In the companion the other jobs wrap the same client in drizzle, which swaps its date
    // serializers for pass-through ones; the lab pass must work on such a client too.
    localDatabase(store.sql);
    const sql = store.sql;
    const instrument = (id: string, symbol: string, assetClass: string) => sql`
      insert into companion.instrument (id, symbol, asset_class, kind, display_name, venue, currency)
      values (${id}, ${symbol}, ${assetClass}, ${assetClass}, ${symbol}, 'X', 'USD')`;
    for (const m of MEMBERS) await instrument(m.id, m.symbol, 'stock');
    await instrument(NODATA, 'GONE', 'stock');
    await instrument(SPY, 'SPY', 'etf');
    await instrument(QQQ, 'QQQ', 'etf');
    await instrument(VIX, 'VIX', 'index');
    const period = (symbol: string, id: string | null, from: string, to: string | null) => sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', ${symbol}, ${id}, ${from}, ${to})`;
    for (const [i, m] of MEMBERS.entries())
      await period(m.symbol, m.id, '1990-01-02', i === 0 ? '2020-06-22' : null);
    await period('GONE', NODATA, '2005-01-03', '2018-03-19');
    await period('NOLIST', null, '2001-01-02', '2017-01-03');
  });

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('stores values Postgres real accepts: tiny ones as 0, huge ones as unknown', async () => {
    expect(real(6.032347386738127e-46)).toBe(0);
    expect(real(1e39)).toBeNull();
    expect(real(Number.NaN)).toBeNull();
    expect(real(0.1)).toBeCloseTo(0.1, 7);
    const [row] = await store.sql<{ v: number[] }[]>`
      select ${`{${[real(6.032347386738127e-46), real(-7e-50), real(1.5)].join(',')}}`}::text::real[] as v`;
    expect(row!.v.map((x) => x + 0)).toEqual([0, 0, 1.5]);
  });

  it('expects bars through the last closed session', () => {
    expect(expectedLastDay(NOW)).toBe(LAST);
    expect(expectedLastDay(new Date('2026-12-16T20:00:00Z'))).toBe('2026-12-15');
  });

  it('downloads, computes and checks everything on the first pass', async () => {
    const out = await pass();
    expect(out.barsFetched).toBeGreaterThan(20 * 2_700);
    expect(out.pendingBars).toBe(0);
    expect(out.pendingFeatures).toBe(0);
    expect(out.rankedDays).toBeGreaterThan(2_700);
    expect(out.checksFailed).toBe(0);
    const [r] = await store.sql<{ n: number; d: string }[]>`
      select count(*)::int as n, max(day)::text as d from lab.feature_rank`;
    expect(r!.d).toBe(LAST);
    // The member that left on 2020-06-22 is ranked before it left and never after.
    const [left] = await store.sql<{ last: string }[]>`
      select max(day)::text as last from lab.feature_rank where instrument_id = ${MEMBERS[0]!.id}`;
    expect(left!.last).toBe('2020-06-19');
  }, 180_000); // ~42 s on CI before the ML feature store; a slow runner passed 60 s

  it('reports the universe, gaps and checks truthfully', async () => {
    const { labStatus } = await import('../src/lab');
    const checks = await store.sql<{ id: string; passed: boolean }[]>`
      select id, passed from lab.check_run order by id`;
    expect(checks.map((c) => c.id)).toEqual([
      'app_parity',
      'bar_sanity',
      'listings_match',
      'members_as_of',
      'no_future_rows',
      'no_look_ahead',
      'ranks_current',
      'sp_changes_current',
      'survivorship',
    ]);
    // Every check id fits the app's status format (a digit once got every push refused).
    for (const c of checks)
      expect(LabCheckResult.shape.id.safeParse(c.id).success, c.id).toBe(true);
    // Survivorship counts a former member as priced only where its bars cover its time in it.
    const [sv] = await store.sql<{ detail: string }[]>`
      select detail from lab.check_run where id = 'survivorship'`;
    expect(sv?.detail).toMatch(
      /^S&P 500: 1 of 3 stocks .* whole time in it and 0 for part of it; \d+\.\d% of their member-days/,
    );
    const status = LabStatusPush.parse(
      await labStatus(store.sql, { now: NOW, version: '0.4.0', platform: 'test', checks: [] }),
    );
    expect(status.universe).toMatchObject({
      symbols: 26,
      resolved: 25,
      priced: 24,
      membersLastDay: 23,
      pricedLastDay: 23,
    });
    expect(status.universe.unpriced).toEqual(['GONE', 'NOLIST']);
    expect(status.bars).toMatchObject({
      lastDay: LAST,
      expectedLastDay: LAST,
      behind: 0,
      gaps: [],
    });
    expect(status.features.rankedTo).toBe(LAST);
    expect(status.market.map((m) => [m.symbol, m.lastDay])).toEqual([
      ['QQQ', LAST],
      ['SPY', LAST],
      ['VIX', LAST],
    ]);
    expect(labDataLine(status)).toContain('24 of 26 members since Jan 4, 2016 priced');
  });

  it('appends the next day without recomputing history', async () => {
    const before = calls;
    const [f0] = await store.sql<{ n: number }[]>`select count(*)::int as n from lab.feature`;
    // One batch of first downloads at most, but the new day is not held back by that limit:
    // all 28 instruments (two batches of 25) get it in this one pass (reading 34).
    const out = await pass(new Date('2026-12-18T01:00:00Z'), undefined, 1);
    expect(calls - before).toBe(2);
    // Every priced instrument got one new day: 23 current members, the one that left and 3 market symbols.
    const [f1] = await store.sql<{ n: number }[]>`select count(*)::int as n from lab.feature`;
    expect(f1!.n - f0!.n).toBe(out.featureRows);
    expect(out.featureRows).toBe(27);
    expect(out.rankedDays).toBe(1);
    expect(out.checksFailed).toBe(0);
  });

  it('keeps the ML feature store’s ml_v1 rows beside the library, appended day by day (ADR 0210)', async () => {
    const sql = store.sql;
    const [f] = await sql<{ n: number; ids: number; last: string }[]>`
      select count(*)::int as n, count(distinct instrument_id)::int as ids, max(day)::text as last
        from lab.ml_feature where version = 'ml_v1'`;
    expect(f!.ids).toBe(27);
    expect(f!.last).toBe('2026-12-17');
    const [lab] = await sql<{ n: number }[]>`select count(*)::int as n from lab.feature`;
    expect(f!.n).toBe(lab!.n);
    const roles = await sql<{ role: string; n: number }[]>`
      select role, count(*)::int as n from lab.ml_instrument group by role order by role`;
    expect(roles).toEqual([
      { role: 'context', n: 3 },
      { role: 'stock', n: 25 }, // the member the feed has nothing for included
    ]);
    // Full precision, in the column order the Parquet job reads.
    const [cols] = await sql<{ n: number; first: string }[]>`
      select count(*)::int as n, min(key) filter (where idx = 0) as first from lab.ml_column`;
    expect(cols).toMatchObject({ n: 39, first: 'mom_ret_21' }); // 35 spec columns + 4 helpers
    const [spy] = await sql<{ beta: number }[]>`
      select f.v[(select idx + 1 from lab.ml_column where key = 'vol_beta_spy_120')] as beta
        from lab.ml_feature f where f.instrument_id = ${SPY} and f.day = '2026-12-17'`;
    expect(spy!.beta).toBeCloseTo(1, 12);
    // Labels (spec §9): a row once bar t+10 exists, stocks only, ending ten sessions later.
    const [l] = await sql<{ ids: number; end10: string; last: string }[]>`
      select count(distinct instrument_id)::int as ids, max(label_end_10)::text as end10,
             max(day)::text as last from lab.ml_label`;
    // It is 20:00: Thursday's bars are read again at 20:15 (N857), so labels end on Wednesday.
    expect(l).toMatchObject({ ids: 24, end10: '2026-12-16', last: '2026-12-02' });
    // The Parquet build runs once per new day, and not again while nothing changed.
    const { exportMlParquet } = await import('../src/lab-ml');
    let runs = 0;
    const run = async () => {
      runs++;
      return {
        code: 0,
        tail: [
          JSON.stringify({
            version: 'ml_v1',
            written: [2026],
            last_day: '2026-12-17',
            rows_by_day: { '2026-12-16': 30, '2026-12-17': 27 },
            seconds: 1,
            rank_failures: [],
            carried_days: ['2026-12-17'],
            nan: { mkt_vix: 0, mom_ret_252_21: 0.25 },
          }),
        ],
      };
    };
    expect((await exportMlParquet(sql, run))?.last_day).toBe('2026-12-17');
    expect(await exportMlParquet(sql, run)).toBeNull();
    expect(runs).toBe(1);
    // The status row (spec §11) and its alert: 27 rows against 30 is a 10% drop.
    const { mlStoreStatus, mlStoreCheck } = await import('../src/lab-ml');
    const ml = await mlStoreStatus(sql);
    expect(ml).toMatchObject({
      ok: true,
      through: '2026-12-17',
      rowsLastDay: 27,
      rowsDayBefore: 30,
      rowDropPct: 10,
      carriedDays: ['2026-12-17'],
    });
    expect(ml!.nan[0]).toEqual({ column: 'mom_ret_252_21', share: 0.25 });
    const check = mlStoreCheck(ml);
    expect(check.passed).toBe(false);
    expect(check.detail).toMatch(/10% fewer than the 30 the day before/);
    expect(mlStoreCheck({ ...ml!, rowsLastDay: 29, rowDropPct: 3.33 }).passed).toBe(true);
    expect(mlStoreCheck(null).passed).toBe(true);
    // Later passes read a build without the drop.
    await sql`update lab.ml_export set summary = jsonb_set(summary, '{rows_by_day}', '{"2026-12-17": 27}')`;
  });

  it('downloads a re-based adjusted history again in full, and stored features stay right', async () => {
    rebase.set('S05', { before: '2026-12-17', factor: 0.98 });
    const logged: string[] = [];
    const first = await pass(new Date('2026-12-19T01:00:00Z'), (line) => logged.push(line));
    expect(first.rebased).toBe(1);
    // What triggered it is kept before the old closes are replaced: every overlap day, both closes.
    const why = await store.sql<
      {
        symbol: string;
        day: string;
        differs: boolean;
        ratio: number;
        stored: number;
        raw: number;
      }[]
    >`
      select symbol, day::text, differs, ratio, stored_close as stored, stored_raw as raw,
             fetched_close as fetched, fetched_raw
        from lab.bar_rebase order by day`;
    expect(why.length).toBeGreaterThan(3);
    for (const r of why) {
      expect(r.symbol).toBe('S05');
      expect(r.differs).toBe(r.day < '2026-12-17');
      expect(r.ratio).toBeCloseTo(r.day < '2026-12-17' ? 0.98 : 1, 9);
      // Nothing had re-based this history before, so the old adjusted close is the traded one.
      expect(r.stored).toBeCloseTo(r.raw, 9);
    }
    const line = logged.find((l) => l.includes('S05 adjusted history re-based'));
    expect(line).toMatch(/overlap days differ, .* fetched over stored 0\.980000 to 0\.980000$/);
    const second = await pass(new Date('2026-12-19T01:00:00Z'));
    expect(second.rebased).toBe(0);
    expect(second.checksFailed).toBe(0);
    const [state] = await store.sql<{ status: string; last: string }[]>`
      select status, last_day::text as last from lab.bar_state where instrument_id = ${MEMBERS[4]!.id}`;
    expect(state).toEqual({ status: 'ok', last: '2026-12-18' });
  });

  it('replaces a re-based history even when what triggered it cannot be kept', async () => {
    const id = MEMBERS[5]!.id;
    const oldest = async () => {
      const [r] = await store.sql<{ close: number }[]>`
        select close from lab.bar where instrument_id = ${id} and bar_size = '1d' order by day limit 1`;
      return r!.close;
    };
    const before = await oldest();
    // Its newest day is still to come, so the next pass reads the overlap again.
    await store.sql`delete from lab.bar where instrument_id = ${id} and day > '2026-12-17'`;
    await store.sql`
      update lab.bar_state set last_day = '2026-12-17', tried_for = null where instrument_id = ${id}`;
    rebase.set('S06', { before: '2026-12-17', factor: 0.97 });
    await store.sql`alter table lab.bar_rebase add constraint refuse check (symbol <> 'S06') not valid`;
    const logged: string[] = [];
    try {
      const first = await pass(new Date('2026-12-19T01:00:00Z'), (line) => logged.push(line));
      expect(first.rebased).toBe(1);
      const second = await pass(new Date('2026-12-19T01:00:00Z'));
      expect(second.rebased).toBe(0);
    } finally {
      await store.sql`alter table lab.bar_rebase drop constraint refuse`;
    }
    expect(await oldest()).toBeCloseTo(before * 0.97, 9);
    const [state] = await store.sql<{ status: string }[]>`
      select status from lab.bar_state where instrument_id = ${id}`;
    expect(state!.status).toBe('ok');
    // Said once, with the database's code and no price.
    expect(logged.filter((l) => l.includes('S06'))).toEqual([
      'lab bars: S06 adjusted history re-based; what triggered it was not kept (23514)',
    ]);
    const [kept] = await store.sql<{ n: number }[]>`
      select count(*)::int as n from lab.bar_rebase where symbol = 'S06'`;
    expect(kept!.n).toBe(0);
  });

  it('works a re-based stock’s features out again, and every day’s ranks (N839)', async () => {
    const sql = store.sql;
    const id = MEMBERS[6]!.id;
    const now = new Date('2026-12-19T01:00:00Z');
    const own = labColumns().filter((c) => c.kind === 'own');
    /** The stock's stored rows that differ from the same rows worked out from its stored bars. */
    const stale = async () => {
      const series = await loadSeries(sql, id);
      const cols = computeOwnFeatures(series, own);
      const at = new Map(series.days.map((d, i) => [d, i]));
      const rows = await sql<{ day: string; v: (number | null)[] }[]>`
        select day::text, v from lab.feature where instrument_id = ${id} order by day`;
      expect(rows.length).toBe(series.days.length);
      return rows.filter(
        (r) =>
          rowDifferences(
            r.v.map((x) => x ?? NaN),
            cols.map((c) => c[at.get(r.day) as number] as number),
            1e-5,
          ).length > 0,
      ).length;
    };
    /** Rank rows as the day's stored features give them, against the stored ones. */
    const rankOf = own.findIndex(
      (c) =>
        c.key ===
        labColumns()
          .find((x) => x.kind === 'rank')!
          .key.slice(6),
    );
    const wrongRanks = async () => {
      const [r] = await sql<{ n: number; wrong: number }[]>`
        with x as (
          select f.day, f.instrument_id, k.v[1] as stored, f.v[${rankOf + 1}] as own,
                 percent_rank() over (partition by f.day order by f.v[${rankOf + 1}]) as p,
                 percent_rank() over (partition by f.day order by k.v[1]) as q
            from lab.feature f join lab.feature_rank k using (instrument_id, bar_size, version, day)
           where f.v[${rankOf + 1}] is not null)
        select count(*)::int as n, count(*) filter (where abs(p - q) > 1e-9)::int as wrong from x`;
      expect(r!.n).toBeGreaterThan(10_000);
      return r!.wrong;
    };
    const written = async (other: string, table: 'feature' | 'ml_feature') => {
      const [r] = await sql<{ x: string }[]>`
        select max(xmin::text::bigint)::text as x from ${sql(`lab.${table}`)}
         where instrument_id = ${other}`;
      return r!.x;
    };
    expect(await stale()).toBe(0);
    expect(await wrongRanks()).toBe(0);
    const neighbour = await written(MEMBERS[7]!.id, 'feature');
    const mlRows = await written(id, 'ml_feature');

    // A dividend: every earlier price on a new factor, rounded to the cent by the feed.
    await sql`delete from lab.bar where instrument_id = ${id} and day > '2026-12-17'`;
    await sql`
      update lab.bar_state set last_day = '2026-12-17', tried_for = null where instrument_id = ${id}`;
    rebase.set('S07', { before: '2026-12-17', factor: 0.9871 });
    cents.add('S07');
    expect((await pass(now)).rebased).toBe(1);

    // The new history is in, and no features may be worked out this pass: the old rows and ranks
    // stay for readers, marked, and nothing is ranked from a mix.
    const [ranksBefore] = await sql<
      { n: number }[]
    >`select count(*)::int as n from lab.feature_rank`;
    const waiting = await pass(now, undefined, 10, 0);
    expect(waiting.rankedDays).toBe(0);
    expect(await stale()).toBeGreaterThan(1_000);
    const flag = async () => {
      const [s] = await sql<{ stale: boolean }[]>`
        select features_stale as stale from lab.bar_state where instrument_id = ${id}`;
      return s!.stale;
    };
    expect(await flag()).toBe(true);

    const logged: string[] = [];
    const again = await pass(now, (line) => logged.push(line));
    expect(await stale()).toBe(0);
    expect(await flag()).toBe(false);
    expect(again.featureRows).toBeGreaterThan(2_000);
    expect(again.rankedDays).toBeGreaterThan(2_000);
    expect(logged).toContain('lab ranks: every day ranked again');
    expect(again.checksFailed).toBe(0);
    expect(await wrongRanks()).toBe(0);
    const [ranksAfter] = await sql<
      { n: number }[]
    >`select count(*)::int as n from lab.feature_rank`;
    expect(ranksAfter!.n).toBe(ranksBefore!.n);
    // Only that stock's library features were written again; ml_v1 keeps its rows.
    expect(await written(MEMBERS[7]!.id, 'feature')).toBe(neighbour);
    expect(await written(id, 'ml_feature')).toBe(mlRows);

    // Once: the next pass has nothing to do.
    const next = await pass(now);
    expect([next.featureRows, next.rankedDays, next.rebased]).toEqual([0, 0, 0]);
  });

  it('finds features that no longer match their bars, and has them worked out again once (N840)', async () => {
    const sql = store.sql;
    const id = MEMBERS[8]!.id;
    const now = new Date('2026-12-19T01:00:00Z');
    const reader = await connectRunningStore({
      home: join(dir, 'home'),
      port,
      password: 'test-password',
      readOnly: true,
    });
    const check = () => staleFeatures(reader!.sql, (i) => loadSeries(reader!.sql, i));
    try {
      const clean = await check();
      expect(clean.stale).toEqual([]);
      const [all] = await sql<{ n: number }[]>`select count(*)::int as n from lab.feature`;
      expect(clean).toMatchObject({ stocks: 27, rows: all!.n });
      expect(staleLines(clean)[0]).toMatch(/^PASSES on T3: 0 rows .*exact: yes\./);
      expect(staleLines(clean)[2]).toBe('All equal.');

      // As a store from before N839: bars rounded on a new factor, features and mark left alone.
      await sql`
        update lab.bar set open = round((open * 0.9871)::numeric, 2),
               high = round((high * 0.9871)::numeric, 2), low = round((low * 0.9871)::numeric, 2),
               close = round((close * 0.9871)::numeric, 2)
         where instrument_id = ${id}`;
      rebase.set('S09', { before: '2027-01-01', factor: 0.9871 }); // and the feed agrees from here on
      cents.add('S09');
      expect((await pass(now)).featureRows).toBe(0); // nothing repairs it by itself
      const found = await check();
      expect(found.stale.map((s) => [s.symbol, s.noBar, s.marked])).toEqual([['S09', 0, false]]);
      expect(found.stale[0]!.differ).toBeGreaterThan(1_000);
      expect(staleLines(found)[0]).toMatch(
        /^STOPS on T3: [\d,]+ rows with a value beyond tolerance/,
      );
      expect(staleLines(found)[3]).toMatch(/^ {2}S09: [\d,]+ of 2,\d{3} rows, 2016-/);
      await expect(markStale(reader!.sql, found.stale)).rejects.toThrow(/read-only/);

      expect(await hasMark(sql)).toBe(true);
      expect(await labNotReady(sql)).toBeNull();
      expect(await markStale(sql, found.stale)).toBe(1);
      // A discovery run waits from here until the ranks have followed (N842).
      expect(await labNotReady(sql)).toMatch(/^Waiting: the features of 1 stock are being/);
      expect(await markStale(sql, found.stale)).toBe(0);
      const out = await pass(now);
      expect(out.featureRows).toBe(found.stale[0]!.rows);
      expect(out.rankedDays).toBeGreaterThan(2_000);
      expect(out.checksFailed).toBe(0);
      expect((await check()).stale).toEqual([]);
      expect(await labNotReady(sql)).toBeNull();
      const next = await pass(now);
      expect([next.featureRows, next.rankedDays]).toEqual([0, 0]);

      // More stocks than one pass works out: the ranks wait for the last of them, then once.
      expect(await markStale(sql, MEMBERS.slice(9, 12))).toBe(3);
      const passes = [];
      const progress = [await repairProgress(reader!.sql)];
      const waits = [await labNotReady(sql)];
      for (let i = 0; i < 3; i++) {
        passes.push(await pass(now, undefined, 10, 2));
        progress.push(await repairProgress(reader!.sql));
        waits.push(await labNotReady(sql));
      }
      expect(waits).toEqual([
        expect.stringMatching(/^Waiting: the features of 3 stocks are being/),
        expect.stringMatching(/^Waiting: the features of 1 stock are being/),
        null,
        null,
      ]);
      expect(progress.map((p) => [p.marked, p.ranked])).toEqual([
        [3, true],
        [1, false],
        [0, true],
        [0, true],
      ]);
      expect(progressLine(progress[1]!)).toMatch(
        /1 stocks still .*A discovery run asked for now waits/,
      );
      expect(progressLine({ marked: 0, ranked: false })).toContain(
        'A discovery run asked for now waits',
      );
      expect(progressLine(progress[2]!)).toContain('finished');
      expect(passes.map((p) => p.pendingFeatures)).toEqual([1, 0, 0]);
      expect(passes.map((p) => p.rankedDays > 2_000)).toEqual([false, true, false]);
      expect(passes.map((p) => p.rankedDays > 0)).toEqual([false, true, false]);
    } finally {
      await reader?.stop();
    }
  });

  it('ranks the universe without a member whose bars stopped, and names it', async () => {
    stopAfter.set('S03', '2026-12-18');
    // Monday Dec 21 closes; S03's feed has nothing after Friday Dec 18.
    const out = await pass(new Date('2026-12-22T01:00:00Z'));
    expect(out.checksFailed).toBe(0);
    const [r] = await store.sql<{ d: string }[]>`
      select max(day)::text as d from lab.market`;
    expect(r!.d).toBe('2026-12-21');
    const [s03] = await store.sql<{ n: number }[]>`
      select count(*)::int as n from lab.feature_rank
       where instrument_id = ${MEMBERS[2]!.id} and day = '2026-12-21'`;
    expect(s03!.n).toBe(0);
    const [check] = await store.sql<{ passed: boolean; detail: string }[]>`
      select passed, detail from lab.check_run where id = 'ranks_current'`;
    expect(check).toMatchObject({ passed: true });
    expect(check!.detail).toContain('S03 (2026-12-18)');
  });

  it('ranks every day again and builds the files again when the membership changes', async () => {
    const sql = store.sql;
    const S02 = MEMBERS[1]!;
    const end = (to: string | null) => sql`
      update companion.membership_period set to_date = ${to}
       where group_id = 'sp500' and symbol = ${S02.symbol}`;
    const { exportMlParquet } = await import('../src/lab-ml');
    let runs = 0;
    const run = async () => {
      runs++;
      const summary = {
        version: 'ml_v1',
        written: [2026],
        last_day: '2026-12-21',
        rows_by_day: {},
        seconds: 1,
      };
      return { code: 0, tail: [JSON.stringify(summary)] };
    };
    expect(await exportMlParquet(sql, run)).not.toBeNull(); // the new day
    expect(await exportMlParquet(sql, run)).toBeNull();
    // A hand-kept change: S02 leaves the index on Dec 10.
    await end('2026-12-10');
    const out = await pass(new Date('2026-12-22T01:00:00Z'));
    expect(out.rankedDays).toBeGreaterThan(1_000);
    const [after] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.feature_rank
       where instrument_id = ${S02.id} and day >= '2026-12-10'`;
    expect(after!.n).toBe(0);
    expect(await exportMlParquet(sql, run)).not.toBeNull();
    expect(runs).toBe(2);
    await end(null);
    await pass(new Date('2026-12-22T01:00:00Z'));
    expect(await exportMlParquet(sql, run)).not.toBeNull();
    expect(runs).toBe(3);
  });

  it('keeps vetted former members the app can’t list, by ticker, cut after they left (N749)', async () => {
    const sql = store.sql;
    await sql`insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'HOLEY', null, '2016-06-01', '2018-06-01'),
             ('sp500', 'TAILSTOP', null, '2016-06-01', '2018-06-01'),
             ('sp500', 'OLDRULE', null, '2016-06-01', '2018-06-01'),
             ('ndx', 'NDXGONE', null, '2016-06-01', '2018-06-01'),
             ('ndx', 'DELISTED', null, '2016-06-01', '2018-06-01'),
             ('ndx', 'LONGGONE', null, '2016-06-01', '2018-06-01')`;
    // Rejected under the first rule (bars stopped a few days before it left): checked again.
    await sql`insert into lab.former_member (symbol, instrument_id, status, member_from, member_to, note)
      values ('OLDRULE', ${formerInstrumentId('OLDRULE')}::uuid, 'rejected', '2016-06-01', '2018-06-01',
              'bars stop 2018-05-24, before leaving 2018-06-01')`;
    const [before] = await sql<{ ranked: number }[]>`
      select count(*)::int as ranked from lab.feature_rank`;
    expect(before!.ranked).toBeGreaterThan(0);
    const asked: { symbols: string[]; adjustment: string }[] = [];
    const alpaca = (symbol: string, from: string, to: string) =>
      JSON.stringify(
        sessionsBetween(from, to)
          // HOLEY's feed is missing three weeks while it was a member.
          .filter((d) => symbol !== 'HOLEY' || d < '2017-03-01' || d > '2017-03-22')
          // TAILSTOP and OLDRULE stop trading a week before the index drops them.
          .filter((d) => !['TAILSTOP', 'OLDRULE'].includes(symbol) || d < '2018-05-23')
          // DELISTED stops trading about 50 sessions before the file drops it (rule 3);
          // LONGGONE about 100.
          .filter((d) => symbol !== 'DELISTED' || d < '2018-03-20')
          .filter((d) => symbol !== 'LONGGONE' || d < '2018-01-08')
          .map((d, k) => ({
            t: `${d}T05:00:00Z`,
            o: 20 + k * 0.01,
            h: 21 + k * 0.01,
            l: 19 + k * 0.01,
            c: 20.5 + k * 0.01,
            v: 1000,
          })),
      );
    const run = () =>
      runLabPass(store.sql, bars, undefined, {
        now: () => NOW,
        version: '0.4.0',
        platform: 'test',
        maxBarBatches: 10,
        maxFeatureInstruments: 100,
        random: () => 0.5,
        symbolBars: async (r) => {
          asked.push({ symbols: r.symbols, adjustment: r.adjustment });
          return Object.fromEntries(r.symbols.map((s) => [s, alpaca(s, r.start, r.end)]));
        },
      });
    await run();
    const vetted = await sql<
      { symbol: string; status: string; note: string; instrument_id: string }[]
    >`
      select symbol, status, note, instrument_id::text from lab.former_member order by symbol`;
    expect(vetted.map((v) => [v.symbol, v.status])).toEqual([
      ['DELISTED', 'verified'],
      ['HOLEY', 'rejected'],
      ['LONGGONE', 'rejected'],
      // A Nasdaq-100 former member is priced like an S&P 500 one (ADR 0210).
      ['NDXGONE', 'verified'],
      ['NOLIST', 'verified'],
      ['OLDRULE', 'verified'],
      ['TAILSTOP', 'verified'],
    ]);
    expect(vetted[1]?.note).toMatch(/sessions missing/);
    expect(vetted[6]?.note).toMatch(/trading stopped 6 sessions before leaving 2018-06-01/);
    expect(vetted[0]?.note).toMatch(/trading stopped 5\d sessions before leaving 2018-06-01/);
    expect(vetted[2]?.note).toMatch(/bars stop 2018-01-05/);
    const id = vetted[4]!.instrument_id;
    // Every day was ranked again with the former members in.
    const [r] = await sql<{ n: number; first: string }[]>`
      select count(*)::int as n, min(day)::text as first from lab.feature_rank
       where instrument_id = ${id}::uuid`;
    expect(r!.n).toBeGreaterThan(200);
    expect(r!.first).toBe(LAB_FROM);
    const [state] = await sql<{ n: number }[]>`select count(*)::int as n from lab.rank_state`;
    expect(state!.n).toBe(1);
    expect(id).toBe(formerInstrumentId('NOLIST'));
    // Adjusted and raw bars were asked for by ticker; the bars stop 100 days after it left.
    expect(asked.some((a) => a.symbols.includes('NOLIST') && a.adjustment === 'all')).toBe(true);
    expect(asked.some((a) => a.symbols.includes('NOLIST') && a.adjustment === 'raw')).toBe(true);
    expect(asked.some((a) => a.symbols.includes('HOLEY') && a.adjustment === 'all')).toBe(false);
    const [b] = await sql<{ n: number; first: string; last: string }[]>`
      select count(*)::int as n, min(day)::text as first, max(day)::text as last
        from lab.bar where instrument_id = ${id}::uuid`;
    expect(b!.first).toBe(LAB_FROM);
    expect(b!.last <= '2017-04-13').toBe(true);
    expect(b!.n).toBeGreaterThan(250);
    const [m] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.membership where symbol = 'NOLIST' and instrument_id = ${id}::uuid`;
    expect(m!.n).toBe(1);
    // The sector ETFs are priced by ticker as market context (ADR 0210).
    expect(asked.some((a) => a.symbols.includes('XLK') && a.adjustment === 'all')).toBe(true);
    const [xlk] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.bar b join lab.context_symbol c on c.instrument_id = b.instrument_id
       where c.symbol = 'XLK'`;
    expect(xlk!.n).toBeGreaterThan(250);
    const [ndx] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.bar b join lab.former_member f on f.instrument_id = b.instrument_id
       where f.symbol = 'NDXGONE'`;
    expect(ndx!.n).toBeGreaterThan(250);
    // A second pass doesn't vet again.
    asked.length = 0;
    await run();
    expect(asked.filter((a) => a.adjustment === 'raw' && a.symbols.includes('HOLEY'))).toHaveLength(
      0,
    );
  });

  it('downloads a dividend-adjusted history with prices at or below zero again, split-adjusted only', async () => {
    const sql = store.sql;
    const s05 = MEMBERS[4]!.id;
    // As International Paper's on the Mac (2026-12-17): the feed's dividend adjustment went negative.
    await sql`update lab.bar set open = open - 500, high = high - 500, low = low - 500,
                close = close - 500 where instrument_id = ${s05}::uuid and day < '2020-01-01'`;
    requested.length = 0;
    const out = await pass(new Date('2026-12-22T01:00:00Z'));
    expect(requested.filter((r) => r.symbol === 'S05').map((r) => r.adjustment)).toEqual([
      'split_only',
      'none',
    ]);
    expect(out.rebased + out.barsFetched).toBeGreaterThan(0);
    const [state] = await sql<{ status: string; adjustment: string; note: string | null }[]>`
      select status, adjustment, note from lab.bar_state where instrument_id = ${s05}::uuid`;
    expect(state).toMatchObject({ status: 'ok', adjustment: 'split_only' });
    const [bad] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.bar where least(open, high, low, close) <= 0`;
    expect(bad!.n).toBe(0);
    // Its features changed, so every day was ranked again.
    // Another pass once the other stocks' re-based histories are in: features, then ranks.
    const again = await pass(new Date('2026-12-22T01:00:00Z'));
    expect(again.rankedDays).toBeGreaterThan(2_000);
    const [feat] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.feature where instrument_id = ${s05}::uuid`;
    expect(feat!.n).toBeGreaterThan(2_000);
    const [rs] = await sql<{ n: number }[]>`select count(*)::int as n from lab.rank_state`;
    expect(rs!.n).toBe(1);
    const [check] = await sql<{ passed: boolean; detail: string }[]>`
      select passed, detail from lab.check_run where id = 'bar_sanity'`;
    expect(check).toMatchObject({ passed: true });
    expect(check!.detail).toContain('no price at or below zero');
  });

  it('prices a member only with its own company: zero volume, older histories and reused tickers', async () => {
    const sql = store.sql;
    // WRONG: the ticker's listing barely traded while the member was in the index (as PARA for
    // CBS/ViacomCBS/Paramount). REUSE: an older company's bars, then a dead stretch, then the
    // member's own from shortly before it joined (as DOW: Dow Chemical, then Dow Inc.).
    zeroVolume.set('WRONG', (d) => d < '2025-07-01');
    zeroVolume.set('REUSE', (d) => d >= '2017-09-01' && d < '2019-03-20');
    for (const [id, symbol] of [
      [ids(950), 'WRONG'],
      [ids(951), 'REUSE'],
    ] as const)
      await sql`
        insert into companion.instrument (id, symbol, asset_class, kind, display_name, venue, currency)
        values (${id}, ${symbol}, 'stock', 'stock', ${symbol}, 'X', 'USD')`;
    await sql`insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'WRONG', ${ids(950)}, '2016-01-04', '2025-08-07'),
             ('sp500', 'REUSE', ${ids(951)}, '2019-04-02', null)`;
    await pass(new Date('2026-12-22T01:00:00Z'));
    await pass(new Date('2026-12-22T01:00:00Z'));

    const listings = await sql<{ symbol: string; status: string; note: string | null }[]>`
      select symbol, status, note from lab.listing_check
       where symbol in ('WRONG', 'REUSE') order by symbol`;
    expect(listings.map((l) => [l.symbol, l.status])).toEqual([
      ['REUSE', 'ok'],
      ['WRONG', 'rejected'],
    ]);
    expect(listings[1]?.note).toMatch(/likely another company/);
    const [m] = await sql<{ id: string | null }[]>`
      select instrument_id::text as id from lab.membership where symbol = 'WRONG'`;
    expect(m!.id).toBeNull();
    const [wrongRanks] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.feature_rank where instrument_id = ${ids(950)}::uuid`;
    expect(wrongRanks!.n).toBe(0);

    // REUSE keeps only its own history: from its first real day, none with zero volume.
    const [r] = await sql<{ first: string; zero: number }[]>`
      select min(day)::text as first, count(*) filter (where volume <= 0)::int as zero
        from lab.bar where instrument_id = ${ids(951)}::uuid`;
    expect(r).toEqual({ first: '2019-03-20', zero: 0 });
    const [ranked] = await sql<{ first: string }[]>`
      select min(day)::text as first from lab.feature_rank where instrument_id = ${ids(951)}::uuid`;
    expect(ranked!.first).toBe('2019-04-02');
    const [none] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.bar b where b.volume <= 0
         and b.instrument_id not in (${SPY}::uuid, ${QQQ}::uuid, ${VIX}::uuid)`;
    expect(none!.n).toBe(0);

    const [check] = await sql<{ passed: boolean; detail: string }[]>`
      select passed, detail from lab.check_run where id = 'listings_match'`;
    expect(check!.detail).toContain('WRONG');
  });

  it('works the last days out again when their bars were corrected or came late (N854)', async () => {
    const sql = store.sql;
    const id = MEMBERS.find((m) => m.symbol === 'S05')!.id;
    const check = () => staleFeatures(sql, (i) => loadSeries(sql, i));
    const market = async (day: string) => {
      const [r] = await sql<{ level: number | null; vix: number | null }[]>`
        select m.v[8] as level, (select close from lab.bar where instrument_id = ${VIX} and day = m.day) as vix
          from lab.market m where m.day = ${day}`;
      return r!;
    };
    expect((await check()).stale).toEqual([]);
    // Tuesday evening: S05's bar holds a third of the day's volume, and VIX has not posted yet.
    partVolume.set('S05', '2026-12-22');
    stopAfter.set('VIX', '2026-12-21');
    const tuesday = await pass(new Date('2026-12-22T22:00:00Z'));
    expect(tuesday.rankedDays).toBe(1);
    const provisional = await market('2026-12-22');
    expect(provisional.vix).toBeNull();
    const rowsOf = async (where: string) => {
      const [r] = await sql<{ n: number; x: string }[]>`
        select count(*)::int as n, max(xmin::text::bigint)::text as x from lab.feature
         where instrument_id = ${id} and day < ${where}`;
      return r!;
    };
    const older = await rowsOf('2026-12-22');

    // Wednesday evening: the whole volume, and VIX for both days. No features this pass: the days
    // are marked, a discovery run waits, and nothing is ranked from a mix.
    partVolume.clear();
    stopAfter.delete('VIX');
    const wednesday = new Date('2026-12-23T22:00:00Z');
    await pass(wednesday, undefined, 10, 0);
    const marked = await sql<{ id: string; from: string }[]>`
      select instrument_id::text as id, features_from::text as from from lab.bar_state
       where features_from is not null`;
    // Only the stock whose bar changed; the others' bars came back as they were.
    expect([...marked]).toEqual([{ id, from: '2026-12-22' }]);
    expect(await labNotReady(sql)).toMatch(/^Waiting: the features of 1 stock are being/);

    const out = await pass(wednesday);
    expect(out.rankedDays).toBe(2);
    expect(out.checksFailed).toBe(0);
    expect((await check()).stale).toEqual([]);
    expect(await rowsOf('2026-12-22')).toEqual(older);
    for (const day of ['2026-12-22', '2026-12-23']) {
      const m = await market(day);
      expect(m.level).toBeCloseTo(m.vix!, 3);
    }
    expect((await market('2026-12-22')).level).not.toBeCloseTo(provisional.level!, 3);
    expect(await labNotReady(sql)).toBeNull();
    const next = await pass(wednesday);
    expect([next.featureRows, next.rankedDays]).toEqual([0, 0]);
  });

  it('replaces ml_v1 rows of corrected bars and keeps the rows before (N856)', async () => {
    const sql = store.sql;
    const id = MEMBERS.find((m) => m.symbol === 'S05')!.id;
    // The test above: S05's Tuesday was read with a third of its volume, then in full.
    const prior = await sql<
      { id: string; day: string; revision: number; reason: string; same: boolean }[]
    >`
      select p.instrument_id::text as id, p.day::text, p.revision, p.reason,
             p.v[1:29] = f.v[1:29] and p.v[33:34] = f.v[33:34] and p.v[36:39] = f.v[36:39] as same
        from lab.ml_feature_prior p join lab.ml_feature f using (version, instrument_id, day)
       where p.day >= '2026-12-18'`;
    // One row, its first version; only the four volume columns moved.
    expect([...prior]).toEqual([
      { id, day: '2026-12-22', revision: 1, reason: 'bars corrected by a later read', same: true },
    ]);
    const revisions = await sql<{ revision: number; n: number }[]>`
      select revision, count(*)::int as n from lab.ml_feature
       where day >= '2026-12-18' group by 1 order by 1`;
    expect(revisions.map((r) => r.revision)).toEqual([1, 2]);
    expect(revisions[1]!.n).toBe(1);
    const [left] = await sql`select 1 from lab.bar_state where ml_from is not null`;
    expect(left).toBeUndefined();
  });

  it('corrects the volume values of days made before N856 once, from their bars', async () => {
    const sql = store.sql;
    const { correctMlVolumes, exportMlParquet, mlVolumeLines } = await import('../src/lab-ml');
    const load = (i: string) => loadSeries(sql, i);
    const check = () => correctMlVolumes(sql, load, { write: false });
    // The re-based histories of the tests above moved a few values; the command settles them too.
    await correctMlVolumes(sql, load, { write: true });
    expect((await check()).days.every((d) => d.differ === 0)).toBe(true);
    let builds = 0;
    const run = async () => {
      builds++;
      const summary = { written: [2026], last_day: '2026-12-23', rows_by_day: {}, seconds: 1 };
      return { code: 0, tail: [JSON.stringify({ version: 'ml_v1', ...summary })] };
    };
    await exportMlParquet(sql, run);
    expect(await exportMlParquet(sql, run)).toBeNull();
    // As the old code left them: the day's volume short, so the ratio is too; a price value that
    // moved with a re-basing is not this command's business.
    const id = MEMBERS.find((m) => m.symbol === 'S07')!.id;
    await sql`
      update lab.ml_feature set v[30] = v[30] * 0.34, v[1] = v[1] + 0.0001
       where instrument_id = ${id} and day in ('2026-12-18', '2026-12-21')`;
    const rowOf = async (day: string) => {
      const [r] = await sql<{ v: (number | null)[]; revision: number }[]>`
        select v, revision from lab.ml_feature where instrument_id = ${id} and day = ${day}`;
      return r!;
    };
    const before = await rowOf('2026-12-18');
    const found = await check();
    expect(found.replaced).toBe(0);
    expect(found.days.filter((d) => d.differ > 0).map((d) => [d.day, d.differ])).toEqual([
      ['2026-12-18', 1],
      ['2026-12-21', 1],
    ]);
    expect(await rowOf('2026-12-18')).toEqual(before);
    expect(mlVolumeLines(found, false)[0]).toMatch(/^(PASSES|STOPS) on T3: .*exact: no\./);
    expect(mlVolumeLines(found, false)[2]).toBe('2 rows of 1 instruments differ.');

    // Only from the day asked for.
    const later = await correctMlVolumes(sql, load, { from: '2026-12-21', write: true });
    expect([later.stocks, later.replaced]).toEqual([1, 1]);
    expect(await rowOf('2026-12-18')).toEqual(before);
    const all = await correctMlVolumes(sql, load, { write: true });
    expect(all.replaced).toBe(1);
    const after = await rowOf('2026-12-18');
    expect(after.revision).toBe(before.revision + 1);
    expect(after.v[29]).toBeCloseTo((before.v[29] as number) / 0.34, 9);
    expect(after.v[0]).toBe(before.v[0]);
    const [kept] = await sql<{ v: (number | null)[]; revision: number; reason: string }[]>`
      select v, revision, reason from lab.ml_feature_prior
       where instrument_id = ${id} and day = '2026-12-18' order by revision desc limit 1`;
    expect(kept).toEqual({ ...before, reason: 'volume of days first read before it was final' });
    expect((await check()).days.every((d) => d.differ === 0)).toBe(true);
    // The files are written again, once.
    expect(await exportMlParquet(sql, run)).not.toBeNull();
    expect(await exportMlParquet(sql, run)).toBeNull();
    expect(builds).toBe(2);
  });

  it('reads the day again once its volume is final, and works it out again (N857)', async () => {
    const sql = store.sql;
    expect(new Date(barsFinalAt('2026-12-24')).toISOString()).toBe('2026-12-25T01:15:00.000Z');
    expect(new Date(barsFinalAt('2026-07-15')).toISOString()).toBe('2026-07-16T00:15:00.000Z');
    const id = MEMBERS.find((m) => m.symbol === 'S05')!.id;
    const labelsTo = async () => {
      const [r] = await sql<{ d: string }[]>`
        select max(label_end_10)::text as d from lab.ml_label where instrument_id = ${id}`;
      return r!.d;
    };
    const summaryDay = async () => {
      const [r] = await sql<{ v: number; revision: number }[]>`
        select v[30] as v, revision from lab.ml_feature
         where instrument_id = ${id} and day = '2026-12-24'`;
      return r!;
    };
    // Soon after the half day's close: a third of S05's volume, and VIX has not posted.
    partVolume.set('S05', '2026-12-24');
    stopAfter.set('VIX', '2026-12-23');
    await pass(new Date('2026-12-24T19:00:00Z'));
    partVolume.clear();
    stopAfter.delete('VIX');
    const early = await summaryDay();
    expect(early.revision).toBe(1);
    expect(await labelsTo()).toBe('2026-12-23');

    // Not before 20:15, and never while an outlook window is open (Monday 08:50).
    const before = calls;
    await pass(new Date('2026-12-25T01:10:00Z'));
    await pass(new Date('2026-12-28T13:50:00Z'));
    expect(calls).toBe(before);

    const lines: string[] = [];
    const late = new Date('2026-12-25T01:20:00Z');
    const out = await pass(late, (line) => lines.push(line));
    expect(calls).toBeGreaterThan(before);
    expect(lines.some((l) => l.endsWith('2026-12-24 read again'))).toBe(true);
    expect(out.rankedDays).toBe(1);
    expect(out.checksFailed).toBe(0);
    expect((await staleFeatures(sql, (i) => loadSeries(sql, i))).stale).toEqual([]);
    const settled = await summaryDay();
    expect(settled.revision).toBe(2);
    expect(settled.v).toBeGreaterThan(early.v * 2);
    expect(await labelsTo()).toBe('2026-12-24');
    const [vix] = await sql<{ level: number; close: number }[]>`
      select m.v[8] as level, b.close from lab.market m
        join lab.bar b on b.instrument_id = ${VIX} and b.day = m.day where m.day = '2026-12-24'`;
    expect(vix!.level).toBeCloseTo(vix!.close, 3);
    // What the second read changed is kept: S05's volume, nothing else.
    const kept = await sql<
      { id: string; final: boolean; before: number[]; after: number[] }[]
    >`select instrument_id::text as id, was_final as final, before, after
        from lab.bar_correction where day = '2026-12-24'`;
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ id, final: false });
    expect(kept[0]!.before.slice(0, 4)).toEqual(kept[0]!.after.slice(0, 4));
    expect(kept[0]!.before[4]! / kept[0]!.after[4]!).toBeCloseTo(0.34, 3);

    const report = await barCorrections(sql, '2026-12-24');
    expect(report.newest!.day).toBe('2026-12-24');
    expect(report.newest!.settled).toBe(report.newest!.read);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({ day: '2026-12-24', wasFinal: false, instruments: 1 });
    expect(report.groups[0]!.figures.close.changed).toBe(0);
    expect(report.groups[0]!.figures.volume).toMatchObject({ changed: 1, symbol: 'S05' });
    expect(correctionLines(report)[2]).toMatch(
      /^ {2}2026-12-24, before its final read: 1 instruments; volume 1 \(largest \+194%, S05\)$/,
    );

    // Once is enough.
    const done = calls;
    const next = await pass(late);
    expect(calls).toBe(done);
    expect([next.featureRows, next.rankedDays]).toEqual([0, 0]);
  });
});
