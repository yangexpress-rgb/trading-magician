import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAB_NEXT_BARS, LAB_NEXT_COLUMNS, labNextRow } from '@tm/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMPANION_SCHEMA, startLocalStore, type LocalStore } from '../src/store';
import { LAB_SCHEMA } from '../src/lab';
import { refreshLabNext } from '../src/lab-next';
import { freePort } from './free-port';

/**
 * The shared "what happened next" table on a real local Postgres (N969): its rows equal the
 * domain's, the basket averages the members of the day, and a refresh after a change equals a
 * full build. TEST_DATABASE_URL runs it on a database already there (as root, where the local
 * store can't start).
 */

const url = process.env.TEST_DATABASE_URL;
const isRoot = process.getuid?.() === 0;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [AAA, BBB, SPY] = [id(1), id(2), id(3)];

const DAYS = Array.from({ length: 120 }, (_, i) => new Date(Date.UTC(2025, 10, 3 + i)))
  .filter((d) => d.getUTCDay() % 6 !== 0)
  .map((d) => d.toISOString().slice(0, 10));
const price = (inst: number, i: number) => 100 + 10 * Math.sin(i / (3 + inst)) + i / 10;

let dir: string | undefined;
let store: LocalStore | undefined;
let sql: postgres.Sql;

async function bar(inst: string, n: number, day: string, i: number, bump = 0) {
  const c = price(n, i) + bump;
  await sql`
    insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume)
    values (${inst}, '1d', ${day}, ${price(n, i - 0.5)}, ${c + 1}, ${c - 1.5}, ${c}, 1000)
    on conflict (instrument_id, bar_size, day) do update set close = excluded.close`;
}

const dump = async () => ({
  rows: await sql`select * from lab.next_1d order by instrument_id, day, slot`,
  basket: await sql`select * from lab.next_basket_1d order by day, slot`,
});

describe.skipIf(isRoot && !url)('The "what happened next" tables (N969)', () => {
  beforeAll(async () => {
    if (url) {
      const admin = postgres(url, { max: 1, onnotice: () => undefined });
      await admin.unsafe('drop database if exists tm_lab_next_test');
      await admin.unsafe('create database tm_lab_next_test');
      await admin.end();
      sql = postgres(url.replace(/\/[^/]*$/, '/tm_lab_next_test'), { onnotice: () => undefined });
      for (const s of [...COMPANION_SCHEMA, ...LAB_SCHEMA]) await sql.unsafe(s);
    } else {
      dir = await mkdtemp(join(tmpdir(), 'tm-lab-next-'));
      await chmod(dir, 0o700);
      store = await startLocalStore({
        home: join(dir, 'home'),
        port: await freePort(),
        password: 'test-password',
      });
      sql = store.sql;
    }
    for (const [n, inst] of [AAA, BBB, SPY].entries())
      for (const [i, day] of DAYS.slice(0, -1).entries()) await bar(inst, n, day, i);
    // AAA is a member throughout; BBB joins on the 30th day; SPY never is.
    await sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'AAA', ${AAA}, '2016-01-04', null),
             ('sp500', 'BBB', ${BBB}, ${DAYS[30]!}, null)`;
  }, 120_000);

  afterAll(async () => {
    if (url) await sql?.end();
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('writes the domain’s row for every bar whose 20 bars are in, with the day its window ends', async () => {
    const r = await refreshLabNext(sql, '1d');
    const n = DAYS.length - 1;
    expect(r.rebuilt).toBe(3);
    expect(r.rows).toBe(3 * (n - LAB_NEXT_BARS));
    const rows = await sql<Record<string, number | string | null>[]>`
      select day::text, window_end::text, ${sql.unsafe(LAB_NEXT_COLUMNS.join(', '))}
        from lab.next_1d where instrument_id = ${BBB}::uuid order by day`;
    const s = {
      open: DAYS.map((_, i) => price(1, i - 0.5)),
      high: DAYS.map((_, i) => price(1, i) + 1),
      low: DAYS.map((_, i) => price(1, i) - 1.5),
      close: DAYS.map((_, i) => price(1, i)),
    };
    for (const k of [0, 17, n - LAB_NEXT_BARS - 1]) {
      const want = labNextRow(
        { open: s.open.slice(0, n), high: s.high, low: s.low, close: s.close.slice(0, n) },
        k,
      )!;
      expect(rows[k]!.day).toBe(DAYS[k]);
      expect(rows[k]!.window_end).toBe(DAYS[k + LAB_NEXT_BARS]);
      LAB_NEXT_COLUMNS.forEach((c, j) => {
        const v = want.values[j];
        if (v === null) expect(rows[k]![c]).toBeNull();
        else expect(rows[k]![c]).toBeCloseTo(v as number, 5);
      });
    }
  });

  it('averages the day’s members in the basket', async () => {
    const b = await sql<{ day: string; members: number; m5: number }[]>`
      select day::text, members, m5 from lab.next_basket_1d order by day`;
    expect(b).toHaveLength(DAYS.length - 1 - LAB_NEXT_BARS);
    expect(b[29]!.members).toBe(1);
    expect(b[30]!.members).toBe(2);
    const [one] = await sql<{ m5: number }[]>`
      select avg(m5)::real as m5 from lab.next_1d
       where day = ${DAYS[30]!}::date and instrument_id in (${AAA}::uuid, ${BBB}::uuid)`;
    expect(b[30]!.m5).toBeCloseTo(one!.m5, 6);
  });

  it('after a new day and a corrected close, a refresh equals a full build', async () => {
    const n = DAYS.length - 1;
    for (const [k, inst] of [AAA, BBB, SPY].entries()) await bar(inst, k, DAYS[n]!, n);
    await bar(AAA, 0, DAYS[n - 30]!, n - 30, 2);
    const r = await refreshLabNext(sql, '1d');
    expect(r.rebuilt).toBe(3);
    expect(r.rows).toBeLessThan(3 * (n + 1 - LAB_NEXT_BARS));
    const after = await dump();
    expect(after.rows).toHaveLength(3 * (n + 1 - LAB_NEXT_BARS));
    const again = await refreshLabNext(sql, '1d');
    expect(again.rebuilt).toBe(0);
    await refreshLabNext(sql, '1d', { all: true });
    expect(await dump()).toEqual(after);
  });
});
