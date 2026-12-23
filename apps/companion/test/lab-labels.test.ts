import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAB_DEFAULT_OBJECTIVE, labLabels, tradingDays, type LabRunSpec } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { labelRun } from '../src/lab-labels';
import { computeMlLabelRows, LAB_ML_SCHEMA } from '../src/lab-ml';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * A run's labels on the ML host (P1b, N746), on a real local Postgres: every
 * stock's labels are the domain's, stored unrounded, and nothing past the
 * search period is ever read (no lockbox price reaches a label).
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

const spec: LabRunSpec = {
  id: 'run-1',
  runNo: 1,
  objective: { ...LAB_DEFAULT_OBJECTIVE, searchFrom: '2024-01-02', searchTo: '2024-03-28' },
  lockbox: { from: '2025-01-02', to: '2026-12-16', committedAt: '2026-12-17T05:00:00.000Z' },
  seed: 7,
  trialCap: 50_000,
  maxConditions: 3,
  requestedAt: '2026-12-17T05:00:00.000Z',
};

/** Weekdays from 2024-01-02 to 2024-05-31 (holidays don't matter here). */
const days: string[] = [];
for (
  let d = new Date('2024-01-02T00:00:00Z');
  d <= new Date('2024-05-31T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1)
)
  if (d.getUTCDay() % 6 !== 0) days.push(d.toISOString().slice(0, 10));

function walk(seed: number) {
  let s = seed;
  let p = 100;
  return days.map((day) => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    const open = p * (1 + (s / 2_147_483_648 - 0.5) * 0.01);
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    const close = open * (1 + (s / 2_147_483_648 - 0.5) * 0.06);
    p = close;
    return { day, open, close };
  });
}

let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('Pattern Lab labels on the host (N746)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-lablabels-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    for (const [id, seed] of [
      [A, 3],
      [B, 11],
    ] as const)
      for (const b of walk(seed))
        await store.sql`insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume)
          values (${id}, '1d', ${b.day}, ${b.open}, ${Math.max(b.open, b.close)}, ${Math.min(b.open, b.close)}, ${b.close}, 1000)`;
  });

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('stores the domain labels, unrounded, inside the search period only', async () => {
    const progress: number[] = [];
    const summary = await labelRun(store.sql, spec, {
      signal: new AbortController().signal,
      progress: async (done) => void progress.push(done),
    });
    expect(summary.instruments).toBe(2);
    expect(progress).toEqual([1, 2]);

    const inSearch = walk(3).filter((b) => b.day <= spec.objective.searchTo);
    const expected = labLabels(
      { open: inSearch.map((b) => b.open), close: inSearch.map((b) => b.close) },
      spec.objective.win,
      5,
    );
    const rows = await store.sql<
      { day: string; exit_day: string; ret: number; win: boolean; reason: string }[]
    >`
      select to_char(day, 'YYYY-MM-DD') as day, to_char(exit_day, 'YYYY-MM-DD') as exit_day, ret, win, reason
      from lab.label where run_id = 'run-1' and instrument_id = ${A} order by day`;
    const known = expected.flatMap((l, t) => (l ? [{ l, t }] : []));
    expect(rows).toHaveLength(known.length);
    expect(rows.length).toBeGreaterThan(30);
    for (const [i, { l, t }] of known.entries()) {
      expect(rows[i]!.day).toBe(inSearch[t]!.day);
      expect(rows[i]!.exit_day).toBe(inSearch[l.exitIndex]!.day);
      expect(rows[i]!.ret).toBe(l.ret);
      expect([rows[i]!.win, rows[i]!.reason]).toEqual([l.win, l.reason]);
    }
    const [lastRow] = await store.sql<{ last: string }[]>`
      select to_char(max(exit_day), 'YYYY-MM-DD') as last from lab.label where run_id = 'run-1'`;
    expect(lastRow!.last <= spec.objective.searchTo).toBe(true);
    expect(new Set(rows.map((r) => r.reason)).size).toBeGreaterThan(1);
  });

  it('labelling again replaces the run labels; a cancel stops it', async () => {
    const abort = new AbortController();
    abort.abort(new Error('cancelled'));
    await expect(
      labelRun(store.sql, spec, { signal: abort.signal, progress: async () => undefined }),
    ).rejects.toThrow('cancelled');
    const [countRow] = await store.sql<
      { n: number }[]
    >`select count(*)::int as n from lab.label where run_id = 'run-1'`;
    expect(countRow!.n).toBe(0);
  });

  it('labels never cross a gap of more than 20 sessions, also in a store made before the rule', async () => {
    const sql = store.sql;
    const REUSED = '00000000-0000-4000-8000-00000000000c';
    const cal = tradingDays('2024-01-02', '2024-03-28');
    // 25 sessions of one company, 25 without a bar, then another company at a tenth of the price.
    const reused = [...cal.slice(0, 25), ...cal.slice(50, 61)];
    for (const [i, day] of reused.entries()) {
      const p = i < 25 ? 100 : 10;
      await sql`insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume)
        values (${REUSED}, '1d', ${day}, ${p}, ${p}, ${p}, ${p}, 1000)`;
    }
    // A study run: no trade is sold at the other company's price.
    await labelRun(sql, spec, {
      signal: new AbortController().signal,
      progress: async () => undefined,
    });
    const study = await sql<{ day: string; exit: string; ret: number }[]>`
      select day::text, exit_day::text as exit, ret from lab.label
       where run_id = 'run-1' and instrument_id = ${REUSED} order by day`;
    expect(study.length).toBeGreaterThan(0);
    expect(study.every((r) => r.exit <= reused[24]! || r.day >= reused[25]!)).toBe(true);
    expect(study.every((r) => Math.abs(r.ret) < 0.01)).toBe(true);

    // The feature store's labels: as an older store had them, then with the rule's schema.
    await sql`alter table lab.ml_label alter column y_fwd_ret_5 set not null,
      alter column y_fwd_ret_10 set not null`;
    for (const ddl of LAB_ML_SCHEMA) await sql.unsafe(ddl);
    await sql`insert into lab.ml_instrument (instrument_id, symbol, role) values (${REUSED}, 'REUSED', 'stock')`;
    await sql`insert into lab.bar_state (instrument_id, bar_size, status, first_day, last_day)
      values (${REUSED}, '1d', 'ok', ${reused[0]!}, ${reused.at(-1)!})`;
    const price = Float64Array.from(reused, (_, i) => (i < 25 ? 100 : 10));
    const load = async () => ({
      days: reused,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: price,
      closeRaw: price,
      volumeRaw: price,
    });
    expect(await computeMlLabelRows(sql, load, '1d', 10)).toEqual({ rows: 26, pending: 0 });
    const ml = await sql<{ f5: number | null; f10: number | null; end10: string }[]>`
      select y_fwd_ret_5 as f5, y_fwd_ret_10 as f10, label_end_10::text as end10
        from lab.ml_label where instrument_id = ${REUSED} order by day`;
    expect(ml.map((r) => r.f5)).toEqual([
      ...Array.from({ length: 20 }, () => 0),
      ...Array.from({ length: 5 }, () => null),
      0,
    ]);
    expect(ml.map((r) => r.f10)).toEqual([
      ...Array.from({ length: 15 }, () => 0),
      ...Array.from({ length: 10 }, () => null),
      0,
    ]);
    expect(ml[24]!.end10).toBe(reused[34]); // the row keeps its end day
  });
});
