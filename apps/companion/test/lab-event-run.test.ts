import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LAB_LIBRARY_VERSION,
  LabEventRunResult,
  LabObjective,
  type LabEventSource,
  type LabRunSpec,
  type LabSavedEventTask,
} from '@tm/domain';
import postgres from 'postgres';
import type { CompanionClient } from '../src/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LAB_SCHEMA } from '../src/lab';
import {
  FIVE_MINUTE_BARS,
  intradaySchema,
  LAB_HOURLY_SCHEMA,
  ONE_MINUTE_BARS,
} from '../src/lab-hourly';
import { LAB_COPY_SCHEMA } from '../src/lab-copy';
import { labEventKnownAnswer } from '../src/lab-event-known';
import { labForwardChanges, labSavedEvents } from '../src/lab-event-saved';
import { LAB_EVENT_PARITY_EVENTS, runLabEvent } from '../src/lab-events';
import { COMPANION_SCHEMA, startLocalStore, type LocalStore } from '../src/store';
import { rng } from '../src/lab-event-score';
import { freePort } from './free-port';

/**
 * An event run from the first bar it reads to its first screen (N970), on a real local Postgres:
 * QQQ watched on itself, on every stock, and each stock watched on itself. TEST_DATABASE_URL
 * runs it on a database already there (as root, where the local store can't start).
 */

const url = process.env.TEST_DATABASE_URL;
const isRoot = process.getuid?.() === 0;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const QQQ = id(9001);
const VIX = id(9002);
const STOCKS = 30;

const DAYS: string[] = [];
for (let d = Date.UTC(2016, 0, 4); DAYS.length < 1_100; d += 86_400_000) {
  const w = new Date(d).getUTCDay();
  if (w !== 0 && w !== 6) DAYS.push(new Date(d).toISOString().slice(0, 10));
}

let dir: string | undefined;
let store: LocalStore | undefined;
let sql: postgres.Sql;

async function series(inst: string, seed: number, vol = 0.02) {
  const r = rng(seed);
  let p = 100;
  const rows = DAYS.map((day) => {
    const open = p * (1 + (r() - 0.5) * 0.004);
    p = open * (1 + (r() - 0.5) * vol * 1.7);
    return {
      instrument_id: inst,
      bar_size: '1d',
      day,
      open,
      high: Math.max(open, p) * 1.004,
      low: Math.min(open, p) * 0.996,
      close: p,
      volume: 1_000_000,
      close_raw: p,
      volume_raw: 1_000_000,
    };
  });
  for (let i = 0; i < rows.length; i += 500)
    await sql`insert into lab.bar ${sql(rows.slice(i, i + 500))}`;
}

/** QQQ's hours: 9:30 to 10:00, then on the hour to 16:00 (N971). */
async function hours(inst: string, seed: number) {
  const r = rng(seed);
  let p = 100;
  const rows = DAYS.slice(0, 900).flatMap((day) =>
    [0, 30, 90, 150, 210, 270, 330].map((m, slot) => {
      const open = p;
      p = open * (1 + (r() - 0.5) * 0.012);
      return {
        instrument_id: inst,
        ts: new Date(Date.parse(`${day}T14:30:00Z`) + m * 60_000),
        day,
        slot,
        open,
        high: Math.max(open, p) * 1.001,
        low: Math.min(open, p) * 0.999,
        close: p,
        volume: 10_000,
        close_raw: p,
        volume_raw: 10_000,
      };
    }),
  );
  for (let i = 0; i < rows.length; i += 1_000)
    await sql`insert into lab.bar_1h ${sql(rows.slice(i, i + 1_000))}`;
}

const spec = (source: LabEventSource, period: 'day' | '1h' | '5m' | '1m' = 'day'): LabRunSpec => ({
  id: '00000000-0000-4000-8000-00000000abcd',
  runNo: 1,
  objective: {
    universe: 'sp500',
    side: 'long',
    win: { kind: 'spike', movePct: 3, bars: 10 },
    costs: { slippageBps: 5 },
    searchFrom: '2016-01-04',
    searchTo: '2019-12-31',
    period,
    source,
  },
  lockbox: { from: '2025-01-02', to: '2025-12-31', committedAt: '2026-12-31T12:00:00.000Z' },
  seed: 1,
  trialCap: 1,
  maxConditions: 3,
  requestedAt: '2026-12-31T12:00:00.000Z',
});

const report = {
  stage: async () => undefined,
  progress: async () => undefined,
  signal: new AbortController().signal,
};

describe.skipIf(isRoot && !url)('An event run’s first screen (N970)', () => {
  beforeAll(async () => {
    if (url) {
      const admin = postgres(url, { max: 1, onnotice: () => undefined });
      await admin.unsafe('drop database if exists tm_lab_event_run_test');
      await admin.unsafe('create database tm_lab_event_run_test');
      await admin.end();
      sql = postgres(url.replace(/\/[^/]*$/, '/tm_lab_event_run_test'), {
        onnotice: () => undefined,
      });
      for (const s of [...COMPANION_SCHEMA, ...LAB_SCHEMA]) await sql.unsafe(s);
    } else {
      dir = await mkdtemp(join(tmpdir(), 'tm-lab-event-run-'));
      await chmod(dir, 0o700);
      store = await startLocalStore({
        home: join(dir, 'home'),
        port: await freePort(),
        password: 'test-password',
      });
      sql = store.sql;
    }
    for (const [inst, symbol, cls] of [
      [QQQ, 'QQQ', 'etf'],
      [VIX, 'VIX', 'index'],
    ] as const)
      await sql`
        insert into companion.instrument (id, symbol, asset_class, kind, display_name, venue, currency)
        values (${inst}, ${symbol}, ${cls}, ${cls}, ${symbol}, 'X', 'USD')`;
    await series(QQQ, 1, 0.015);
    for (const ddl of LAB_HOURLY_SCHEMA) await sql.unsafe(ddl);
    await hours(QQQ, 3);
    await series(VIX, 2, 0.08);
    for (let k = 0; k < STOCKS; k++) {
      await series(id(k + 1), 100 + k);
      await sql`
        insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
        values ('sp500', ${`S${k}`}, ${id(k + 1)}, '2016-01-04', null)`;
    }
    // A small feature list for section E (N972): three own columns, two ranks, one market-wide.
    const manifest = [
      ['a', 'own'],
      ['b', 'own'],
      ['c', 'own'],
      ['a_rank', 'rank'],
      ['b_rank', 'rank'],
      ['vix', 'market'],
    ].map(([key, kind], idx) => ({
      version: LAB_LIBRARY_VERSION,
      idx,
      key: key as string,
      kind: kind as string,
      family: 'test',
      params: sql.json({}),
      label: `Feature ${key}`,
    }));
    await sql`insert into lab.column_manifest ${sql(manifest)}`;
    const fr = rng(77);
    for (let k = 0; k < STOCKS; k++) {
      const own = DAYS.map((day) => ({
        instrument_id: id(k + 1),
        bar_size: '1d',
        version: LAB_LIBRARY_VERSION,
        day,
        v: [fr(), fr(), k % 3 === 0 ? null : fr()],
      }));
      const rank = DAYS.map((day) => ({ ...own[0]!, day, v: [fr(), fr()] }));
      for (let i = 0; i < own.length; i += 500) {
        await sql`insert into lab.feature ${sql(own.slice(i, i + 500))}`;
        await sql`insert into lab.feature_rank ${sql(rank.slice(i, i + 500))}`;
      }
    }
  }, 180_000);

  afterAll(async () => {
    if (url) await sql?.end();
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const [qqq, each] = Object.values(LAB_EVENT_PARITY_EVENTS) as [LabEventSource, LabEventSource];

  it('QQQ watched on itself: a time series against other days and matched days', async () => {
    const r = await runLabEvent(sql, spec(qqq), report);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.count.enough).toBe(true);
    expect(r.screen?.scorer).toBe('series');
    expect(r.screen?.yardsticks.map((y) => y.key)).toEqual(['other', 'matched']);
    expect(r.screen?.events).toBeGreaterThanOrEqual(30);
    expect(['holds', 'volatile', 'none']).toContain(r.verdict.code);
    // Only bars of the search period are read: no event, and no window, after it.
    expect(r.count.lastDay! <= '2019-12-31').toBe(true);
    // Section E: three fixed splits, exploratory (SPY isn't in this store: its groups are empty).
    expect(r.screen?.why?.kind).toBe('splits');
  }, 120_000);

  it.skipIf(!url)(
    'the known-answer check: a planted effect is found, and not on other days (N977)',
    async () => {
      const lines: string[] = [];
      const trials = await labEventKnownAnswer(
        sql,
        url!.replace(/\/[^/]*$/, '/tm_lab_event_run_test'),
        {
          log: (l) => lines.push(l),
        },
      );
      expect(trials).toHaveLength(4);
      for (const t of trials)
        expect({ name: t.name, planted: t.planted, found: t.found }).toEqual({
          name: t.name,
          planted: t.planted,
          found: t.expected,
        });
      // The copy is gone afterwards.
      const [left] = await sql<{ n: number }[]>`
      select count(*)::int as n from pg_database where datname like 'tm_lab_known_%'`;
      expect(left?.n).toBe(0);
    },
    300_000,
  );

  it('the ladder: the same event at neighbouring settings, side by side (N975)', async () => {
    const plain = await runLabEvent(sql, spec(qqq), report);
    const r = await runLabEvent(sql, spec({ ...qqq, ladder: true }), report);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    const rungs = r.ladder!.rungs;
    expect(rungs.length).toBeGreaterThan(1);
    expect(rungs[0]).toMatchObject({ setting: 'As run', events: plain.count.events });
    expect(rungs[0]!.move).toBe(plain.screen!.numbers.move);
    expect(r.screen!.numbers.move).toBe(plain.screen!.numbers.move);
    expect(r.ladder!.tries).toBe(Math.min(rungs.length, 3));
    // A rung moves one number: its count differs from the event as run.
    expect(rungs.slice(1).some((g) => g.events !== plain.count.events)).toBe(true);
  }, 180_000);

  it('QQQ on hourly bars: lower three hours in a row, watched on itself', async () => {
    const hourly = JSON.parse(
      JSON.stringify({ ...qqq, cooldown: 7 }).replaceAll('"interval":"1d"', '"interval":"1h"'),
    ) as LabEventSource;
    const s = spec(hourly, '1h');
    s.objective.win = { kind: 'spike', movePct: 1, bars: 7 };
    expect(LabObjective.safeParse(s.objective).error?.issues ?? []).toEqual([]);
    const r = await runLabEvent(sql, s, report);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.count.enough).toBe(true);
    expect(r.list[0]?.day).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(r.screen?.scorer).toBe('series');
    expect(r.notes.some((x) => x.includes('crossed a night'))).toBe(true);
  }, 120_000);

  it('QQQ on 5-minute and 1-minute bars, and the gate on them (N976)', async () => {
    for (const bar of [FIVE_MINUTE_BARS, ONE_MINUTE_BARS]) {
      for (const ddl of intradaySchema(bar)) await sql.unsafe(ddl);
      const step = bar.period === '5m' ? 5 : 1;
      const perDay = 390 / step;
      const days = DAYS.slice(0, bar.period === '5m' ? 800 : 60);
      const r0 = rng(bar.period === '5m' ? 5 : 6);
      let p = 100;
      const rows = days.flatMap((day) =>
        Array.from({ length: perDay }, (_, slot) => {
          const open = p;
          p = open * (1 + (r0() - 0.5) * 0.003);
          return {
            instrument_id: QQQ,
            ts: new Date(Date.parse(`${day}T14:30:00Z`) + slot * step * 60_000),
            day,
            slot,
            open,
            high: Math.max(open, p) * 1.0005,
            low: Math.min(open, p) * 0.9995,
            close: p,
            volume: 1_000,
            close_raw: p,
            volume_raw: 1_000,
          };
        }),
      );
      for (let i = 0; i < rows.length; i += 2_000)
        await sql`insert into ${sql.unsafe(`lab.bar_${bar.period}`)} ${sql(rows.slice(i, i + 2_000))}`;
      const minute = JSON.parse(
        JSON.stringify({ ...qqq, cooldown: 12 }).replaceAll(
          '"interval":"1d"',
          `"interval":"${bar.period}"`,
        ),
      ) as LabEventSource;
      const s = spec(minute, bar.period);
      s.objective.win = { kind: 'spike', movePct: 0.5, bars: 12 };
      s.objective.searchTo = days.at(-1) as string;
      expect(LabObjective.safeParse(s.objective).error?.issues ?? []).toEqual([]);
      const r = await runLabEvent(sql, s, report);
      expect(() => LabEventRunResult.parse(r)).not.toThrow();
      expect(r.count.bars).toBe(rows.length);
      // 800 days of 5-minute bars reach 3 years; 60 days of minutes are too few for a verdict.
      expect(r.count.enough).toBe(bar.period === '5m');
      if (bar.period === '5m') expect(r.screen?.scorer).toBe('series');
      // Bars end on the minute: "2016-01-04 09:35".
      expect(r.list[0]?.day).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
      if (bar.period === '1m')
        expect(r.notes.some((x) => x.includes('100 most traded'))).toBe(true);
      // "Every bar" is refused for an event true on more than 10% of minute bars.
      const every = spec({ ...minute, count: 'every' }, bar.period);
      every.objective.searchTo = s.objective.searchTo;
      const share = r.count.trueBars / r.count.bars;
      if (share > 0.1)
        await expect(runLabEvent(sql, every, report)).rejects.toThrow(/more than 10%/);
    }
  }, 300_000);

  it('QQQ watched on every stock: the basket', async () => {
    const r = await runLabEvent(sql, spec({ ...qqq, watch: { kind: 'every' } }), report);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.screen?.scorer).toBe('series');
    expect(r.verdict.text).toMatch(/average S&P 500 stock|other days/);
    const why = r.screen?.why;
    expect(why?.kind).toBe('signs');
    if (why?.kind !== 'signs') return;
    expect(why.question).toBe('every');
    expect(why.folds).toEqual([2017, 2018, 2019]);
    // Own and rank columns only: five columns at six tenths, for each test year.
    expect(why.looked).toBeLessThanOrEqual(5 * 6 * 3);
    expect(why.signs.every((x) => x.column !== 'Feature vix')).toBe(true);
  }, 120_000);

  it('each stock watched on itself: against the average stock and the same volatility tenth', async () => {
    const r = await runLabEvent(sql, spec(each), report);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.screen?.scorer).toBe('each');
    expect(r.screen?.yardsticks.map((y) => y.key)).toEqual(['average', 'volatility']);
    // Events whose window runs past the search period's end have no figure.
    expect(r.screen!.events).toBeLessThanOrEqual(r.count.events);
    expect(r.screen!.events).toBeGreaterThan(r.count.events * 0.95);
    const why = r.screen?.why;
    expect(why?.kind).toBe('signs');
    if (why?.kind !== 'signs') return;
    expect(why.question).toBe('each');
    expect(why.rows.events).toBeGreaterThan(0);
    // Small enough to read whole: every bar is in the sample.
    expect(why.rows.sample).toBe(why.rows.every);
    expect(why.looked).toBeGreaterThan(0);
  }, 180_000);

  it('a saved event: the lockbox count, its answer, then the forward record (N974)', async () => {
    for (const ddl of LAB_COPY_SCHEMA) await sql.unsafe(ddl);
    const pushed: { kind: string; key: string; payload: { update: Record<string, unknown> } }[] =
      [];
    let n = 0;
    const client = {
      push: async (kind: string, key: string, payload: unknown) => {
        pushed.push({ kind, key, payload: payload as (typeof pushed)[number]['payload'] });
        n += 1;
        return { pushId: id(70_000 + n) };
      },
    } as unknown as CompanionClient;
    const work = labSavedEvents({ client, now: () => new Date('2019-12-31T22:00:00Z') });
    const task: LabSavedEventTask = {
      id: id(8001),
      runId: id(8002),
      runNo: 7,
      engine: 'lab-event 3',
      savedAt: '2019-06-28T15:00:00.000Z',
      definition: {
        source: qqq,
        period: 'day',
        win: { kind: 'spike', movePct: 3, bars: 10 },
        costs: { slippageBps: 5 },
        searchFrom: '2016-01-04',
        searchTo: '2017-12-29',
        lockbox: { from: '2018-01-02', to: '2018-12-31' },
      },
      lockboxCount: null,
      opening: null,
      forward: { at: null, events: [] },
    };
    expect(await work(task, sql)).toBe('lockbox count');
    const count = pushed.at(-1)!.payload.update;
    expect(count.kind).toBe('lockbox_count');
    const alone = await runLabEvent(
      sql,
      {
        ...spec(qqq),
        objective: { ...spec(qqq).objective, searchFrom: '2018-01-02', searchTo: '2018-12-31' },
      },
      report,
    );
    expect(count.apart).toBe(alone.count.apart);

    const counted = { ...task, lockboxCount: { events: 40, at: '2019-07-01T00:00:00.000Z' } };
    const opened = { ...counted, opening: { id: id(8003) } };
    expect(await work(opened, sql)).toBe('lockbox result');
    const answer = pushed.at(-1)!.payload.update as { result: { count: { apart: number } } };
    expect(answer.result.count.apart).toBe(alone.count.apart);
    // Answered once: the opening is not worked out again.
    expect(await work(opened, sql)).toBeNull();

    await sql`
      insert into lab.bar_copy (store_version, data_through, counts, applied_at)
      values (1, '2019-12-31', '{}'::jsonb, '2019-12-31T07:00:00Z')`;
    expect(await work(counted, sql)).toBe('forward');
    const forward = pushed.at(-1)!.payload.update as {
      from: string;
      to: string;
      rows: { day: string; kind: string; move: number | null }[];
    };
    expect(forward.from).toBe('2019-06-29');
    expect(forward.to).toBe('2019-12-31');
    expect(forward.rows.length).toBeGreaterThan(0);
    expect(forward.rows.every((r) => r.day >= '2019-06-29' && r.day <= '2019-12-31')).toBe(true);
    // The last events' windows run past today: seen, their outcome not known yet.
    expect(forward.rows.some((r) => r.kind === 'outcome')).toBe(true);
    // Nothing new after the same copy.
    expect(
      await work({ ...counted, forward: { at: '2019-12-31T08:00:00.000Z', events: [] } }, sql),
    ).toBeNull();
  }, 180_000);
});

describe('A forward record keeps what changed (N974)', () => {
  it('adds new events, outcomes once known, corrections, and events gone', () => {
    const before = [
      { symbol: 'QQQ', day: '2027-01-04', kind: 'seen' as const, move: null },
      { symbol: 'QQQ', day: '2027-01-05', kind: 'outcome' as const, move: 0.01 },
      { symbol: 'QQQ', day: '2027-01-06', kind: 'outcome' as const, move: 0.02 },
    ];
    expect(
      labForwardChanges(before, [
        { symbol: 'QQQ', day: '2027-01-04', move: 0.03 },
        { symbol: 'QQQ', day: '2027-01-05', move: 0.01 },
        { symbol: 'QQQ', day: '2027-01-08', move: NaN },
      ]),
    ).toEqual([
      { symbol: 'QQQ', day: '2027-01-04', kind: 'outcome', move: 0.03 },
      { symbol: 'QQQ', day: '2027-01-06', kind: 'gone', move: null },
      { symbol: 'QQQ', day: '2027-01-08', kind: 'seen', move: null },
    ]);
  });
});
