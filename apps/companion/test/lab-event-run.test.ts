import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LabEventRunResult, type LabEventSource, type LabRunSpec } from '@tm/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LAB_SCHEMA } from '../src/lab';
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

const spec = (source: LabEventSource): LabRunSpec => ({
  id: '00000000-0000-4000-8000-00000000abcd',
  runNo: 1,
  objective: {
    universe: 'sp500',
    side: 'long',
    win: { kind: 'spike', movePct: 3, bars: 10 },
    costs: { slippageBps: 5 },
    searchFrom: '2016-01-04',
    searchTo: '2019-12-31',
    period: 'day',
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
    await series(VIX, 2, 0.08);
    for (let k = 0; k < STOCKS; k++) {
      await series(id(k + 1), 100 + k);
      await sql`
        insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
        values ('sp500', ${`S${k}`}, ${id(k + 1)}, '2016-01-04', null)`;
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
    if (process.env.SHOW)
      console.log(
        JSON.stringify(r.verdict),
        JSON.stringify(r.screen?.yardsticks),
        JSON.stringify(r.screen?.path),
        r.seconds,
      );
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.count.enough).toBe(true);
    expect(r.screen?.scorer).toBe('series');
    expect(r.screen?.yardsticks.map((y) => y.key)).toEqual(['other', 'matched']);
    expect(r.screen?.events).toBeGreaterThanOrEqual(30);
    expect(['holds', 'volatile', 'none']).toContain(r.verdict.code);
    // Only bars of the search period are read: no event, and no window, after it.
    expect(r.count.lastDay! <= '2019-12-31').toBe(true);
  }, 120_000);

  it('QQQ watched on every stock: the basket', async () => {
    const r = await runLabEvent(sql, spec({ ...qqq, watch: { kind: 'every' } }), report);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.screen?.scorer).toBe('series');
    expect(r.verdict.text).toMatch(/average S&P 500 stock|other days/);
  }, 120_000);

  it('each stock watched on itself: against the average stock and the same volatility tenth', async () => {
    const r = await runLabEvent(sql, spec(each), report);
    if (process.env.SHOW)
      console.log(JSON.stringify(r.verdict), JSON.stringify(r.screen?.yardsticks), r.seconds);
    expect(() => LabEventRunResult.parse(r)).not.toThrow();
    expect(r.screen?.scorer).toBe('each');
    expect(r.screen?.yardsticks.map((y) => y.key)).toEqual(['average', 'volatility']);
    // Events whose window runs past the search period's end have no figure.
    expect(r.screen!.events).toBeLessThanOrEqual(r.count.events);
    expect(r.screen!.events).toBeGreaterThan(r.count.events * 0.95);
  }, 180_000);
});
