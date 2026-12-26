import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LAB_INDEX_SCHEMA } from '../src/lab-index';
import { ensureOutlookSchema } from '../src/lab-outlook';
import { connectRunningStore, startLocalStore, type LocalStore } from '../src/store';
import {
  countLines,
  dayRange,
  missingTable,
  outcomeLines,
  outcomeSummaries,
  seriesRows,
  snapshotLines,
  snapshotSummaries,
  tableCounts,
} from '../src/store-read';
import { freePort } from './free-port';

/** The read-only looks at the store (N831): what they show, and that nothing can be written. */

describe('the days a read covers', () => {
  it('takes real days, and two weeks when none are given', () => {
    expect(dayRange(undefined, undefined, '2026-12-24')).toEqual({
      from: '2026-12-10',
      to: '9999-12-31',
    });
    expect(dayRange('2026-12-18', '2026-12-24', '2026-12-24')).toEqual({
      from: '2026-12-18',
      to: '2026-12-24',
    });
    expect(() => dayRange('2026-02-30', undefined, '2026-12-24')).toThrow('--from takes a day');
    expect(() => dayRange('2026-12-24', '2026-12-18', '2026-12-24')).toThrow('after --to');
  });
});

describe('reading the store', () => {
  let dir: string;
  let store: LocalStore;
  let reader: LocalStore;
  const range = { from: '2026-12-21', to: '2026-12-31' };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-store-read-'));
    await chmod(dir, 0o755);
    const options = { home: dir, port: await freePort(), password: 'test-only' };
    store = await startLocalStore(options);
    const opened = await connectRunningStore({ ...options, readOnly: true });
    if (!opened) throw new Error('the running store could not be reached');
    reader = opened;
    const { sql } = store;
    expect(await missingTable(reader.sql, ['lab.outlook_snapshot'])).toBe('lab.outlook_snapshot');
    for (const statement of LAB_INDEX_SCHEMA) await sql.unsafe(statement);
    await ensureOutlookSchema(sql);
    const push = {
      indexes: [
        {
          index: 'spx',
          vix: null,
          rebuiltClose: true,
          predictions: [{ label: 'cc', source: 'base', pUp: 0.5412 }],
          fallbacks: [{ label: 'cc', source: 'vix', reason: 'no VIX close' }],
          model: { labels: [{ label: 'cc', missing: [{ column: 'vix_level' }] }, { label: 'oc' }] },
        },
      ],
    };
    await sql`
      insert into lab.outlook_snapshot (day, snapshot, frozen_at, version, code_version, push, features, context, run)
      values ('2026-12-24', 'preopen', '2026-12-24T14:12:20Z', 'v1', 'c1', ${JSON.stringify(push)}::text::jsonb, '{}', '{}', '{"lateMinutes": 2}')`;
    await sql`
      insert into lab.outlook_arrival (day, snapshot, received_at, counts)
      values ('2026-12-24', 'preopen', '2026-12-24T14:12:25Z', '{}')`;
    await sql`
      insert into lab.outlook_missed (day, snapshot, reason)
      values ('2026-12-28', 'preclose', 'The companion was not running'),
             ('2026-12-24', 'preopen', 'an earlier note'), ('2026-12-01', 'preopen', 'out of range')`;
    await sql`
      insert into lab.outlook_outcome (day, index_id, rebuilt_close, cc, co, oc, detail, code_version)
      values ('2026-12-24', 'spx', true, 0.0051, null, -0.002, '{}', 'c1'),
             ('2026-12-24', 'spx', false, 0.005, null, -0.002, '{}', 'c1')`;
    await sql`
      insert into lab.outlook_score (day, index_id, label, snapshot, source, rebuilt_close, p_up, ret, up, hit, brier, log_loss)
      values ('2026-12-24', 'spx', 'cc', 'preopen', 'base', true, 0.54, 0.0051, true, true, 0.2, 0.6),
             ('2026-12-24', 'spx', 'oc', 'preopen', 'base', true, 0.53, -0.002, false, false, 0.3, 0.7),
             ('2026-12-24', 'spx', 'cc', 'preopen', 'call', true, 0.5, 0.0051, true, null, 0.25, 0.69)`;
    await sql`
      insert into lab.index_series (series, day, value, first_value, source, first_seen, changed_at)
      values ('vix', '2026-12-23', 17.4, 17.4, 'cboe', '2026-12-23T21:31:19Z', null),
             ('spx', '2026-12-23', 6900.5, 6900.4, 'cboe', '2026-12-23T21:31:19Z', '2026-12-24T02:48:17Z')`;
  }, 120_000);

  afterAll(async () => {
    await reader?.stop();
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('shows each snapshot with its numbers, what it left out, and the missed ones', async () => {
    const rows = await snapshotSummaries(reader.sql, range);
    expect(rows.map((r) => [r.day, r.snapshot, r.frozenAt, r.missed])).toEqual([
      // A frozen snapshot is not a missed one, whatever was noted before it.
      ['2026-12-24', 'preopen', '2026-12-24 09:12:20', null],
      ['2026-12-28', 'preclose', null, 'The companion was not running'],
    ]);
    expect(snapshotLines(rows)).toEqual([
      '2026-12-24  preopen   frozen 2026-12-24 09:12:20  received 2026-12-24 09:12:25  v1  c1  2 min late',
      '            spx  VIX missing  rebuilt close  cc/base 0.5412',
      '            spx  left out cc/vix: no VIX close',
      '            spx  model inputs missing for cc: vix_level',
      '2026-12-28  preclose  missed: The companion was not running',
    ]);
  });

  it('shows what a session did, each close with its own scores', async () => {
    const rows = await outcomeSummaries(reader.sql, range);
    expect(rows.map((r) => [r.rebuiltClose, r.scores, r.called, r.hits])).toEqual([
      [true, 3, 2, 1],
      [false, 0, 0, 0],
    ]);
    expect(outcomeLines(rows)[0]).toContain(
      'rebuilt   close to close 0.510%, to the open -, open to close -0.200%  3 scores, 1 of 2 right',
    );
  });

  it('shows the stored closes in New York time, all or the named ones', async () => {
    expect(await seriesRows(reader.sql, range)).toHaveLength(2);
    expect(await seriesRows(reader.sql, range, ['spx'])).toEqual([
      {
        day: '2026-12-23',
        series: 'spx',
        value: 6900.5,
        source: 'cboe',
        firstSeen: '2026-12-23 16:31:19',
        changedAt: '2026-12-23 21:48:17',
      },
    ]);
  });

  it('counts every table, and marks an estimate as one', async () => {
    const rows = await tableCounts(reader.sql, { schema: 'lab' });
    expect(rows.find((r) => r.table === 'lab.outlook_score')).toEqual({
      table: 'lab.outlook_score',
      rows: 3,
      exact: true,
    });
    expect(rows.every((r) => r.table.startsWith('lab.'))).toBe(true);
    expect(new Set((await tableCounts(reader.sql)).map((r) => r.table.split('.')[0]))).toContain(
      'companion',
    );
    await store.sql`analyze lab.outlook_score`;
    const large = await tableCounts(reader.sql, { schema: 'lab', exactBytes: 0 });
    expect(large.find((r) => r.table === 'lab.outlook_score')?.exact).toBe(false);
    expect(countLines([{ table: 'lab.bar', rows: 12, exact: false }])[0]).toMatch(
      /12 {2}\(estimate\)$/,
    );
  });

  it('cannot write: the database refuses it on this connection', async () => {
    await expect(
      reader.sql`insert into lab.outlook_missed (day, snapshot, reason) values ('2026-12-29', 'close', 'x')`,
    ).rejects.toThrow('read-only transaction');
    await expect(reader.sql`create table lab.nope (a int)`).rejects.toThrow(
      'read-only transaction',
    );
    // The companion's own connection still can.
    await store.sql`create table lab.fine (a int)`;
  });
});
