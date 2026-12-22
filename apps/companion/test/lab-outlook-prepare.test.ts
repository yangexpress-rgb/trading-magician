import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { outlookDryRun, outlookPrepare, type PrepareOptions } from '../src/lab-outlook';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The order of a run's preparation (owner's review of PR 736): the VIX futures files come after
 * the pre-market read on the pre-open, last on the evening (after the after-hours from 20:00),
 * and never on the outcome.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const AAPL = '00000000-0000-4000-8000-0000000000b1';
let dir: string;
let store: LocalStore;
let calls: string[] = [];
let lines: string[] = [];

const cloud = {
  quotes: { quotes: [] } as unknown,
  ask: async <T>(kind: 'lab_symbol_bars' | 'index_quotes', request: unknown): Promise<T> => {
    const r = request as { from?: string; to?: string };
    calls.push(kind === 'lab_symbol_bars' ? `bars ${r.from}-${r.to}` : kind);
    return (kind === 'lab_symbol_bars' ? { bars: {} } : cloud.quotes) as T;
  },
};
const fetchText = async (url: string) => {
  calls.push(url.includes('/VX/') ? 'vx' : 'index file');
  throw new Error('offline in this test');
};

describe.skipIf(isRoot)('a run’s preparation on the host (reading 52)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-prepare-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'AAPL', ${AAPL}, '2000-01-03', null)`;
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const prepare = (options: PrepareOptions = {}) =>
    outlookPrepare(store.sql, cloud, (l) => lines.push(l), undefined, fetchText, options);
  const kinds = (list: string[]) => [...new Set(list)];

  it('reads the VIX futures after the pre-market bars on the pre-open', async () => {
    calls = [];
    // 2026-12-21 09:10 New York.
    await prepare()(
      'preopen',
      { day: '2026-12-21', prior: '2026-12-18' },
      new Date('2026-12-21T14:10:00Z'),
    );
    expect(kinds(calls)).toEqual(['index file', 'bars 04:00-09:35', 'vx']);
  });

  it('reads the after-hours from 20:00 once the members’ closes are in, and the VIX futures last', async () => {
    const evening = { day: '2026-12-21', prior: '2026-12-18' };
    // 2026-12-18 21:30 New York, the evening snapshot for Monday; AAPL's close not in yet.
    calls = [];
    lines = [];
    await prepare()('close', evening, new Date('2026-12-19T02:30:00Z'));
    expect(calls.some((c) => c.startsWith('bars'))).toBe(false);
    expect(lines.join('\n')).toContain(
      "2026-12-18's after-hours not read: 0/1 members have their 2026-12-18 close",
    );
    // The close arrives: the after-hours are read, then the VIX futures.
    await store.sql`
      insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
      values (${AAPL}, '1d', '2026-12-18', 250, 252, 249, 251, 1000, 251, 1000)`;
    calls = [];
    await prepare()('close', evening, new Date('2026-12-19T02:32:00Z'));
    expect(kinds(calls).filter((c) => c !== 'index_quotes')).toEqual([
      'index file',
      'bars 16:05-20:00',
      'vx',
    ]);
    // Before 20:00 the after-hours are not read yet.
    calls = [];
    await prepare()('close', evening, new Date('2026-12-19T00:30:00Z'));
    expect(calls.some((c) => c.startsWith('bars'))).toBe(false);
  });

  it('never reads the VIX futures on the outcome run', async () => {
    calls = [];
    await prepare()(
      'outcome',
      { day: '2026-12-18', prior: '2026-12-17' },
      new Date('2026-12-18T22:00:00Z'),
    );
    expect(calls).not.toContain('vx');
    expect(calls).toContain('bars 04:00-09:35');
  });

  it('takes the closing quotes with the 16:31 outcome, so the 21:30 evening holds them', async () => {
    const quote = (symbol: string, last: number) => ({
      symbol,
      last,
      prevClose: last,
      lastTradeAt: '2026-12-22T21:00:00Z',
      error: null,
    });
    const quotes = [quote('SPX', 7300), quote('NDX', 27800), quote('VIX', 15)];
    // 2026-12-22 16:31 New York.
    const at = new Date('2026-12-22T21:31:00Z');
    cloud.quotes = { fetchedAt: at.toISOString(), quotes };
    // An older session's outcome never asks: the quotes are today's.
    calls = [];
    await prepare()('outcome', { day: '2026-12-21', prior: '2026-12-18' }, at);
    expect(calls).not.toContain('index_quotes');
    calls = [];
    await prepare()('outcome', { day: '2026-12-22', prior: '2026-12-21' }, at);
    expect(calls).toContain('index_quotes');
    const held = await store.sql<{ series: string; value: number; source: string }[]>`
      select series, value, source from lab.index_series
       where day = '2026-12-22' order by series`;
    expect(held.map((r) => [r.series, Number(r.value), r.source])).toEqual([
      ['ndx', 27800, 'quote'],
      ['spx', 7300, 'quote'],
      ['vix', 15, 'quote'],
    ]);
    // Held now: neither the outcome's next try nor the 21:30 evening asks again.
    calls = [];
    lines = [];
    await prepare()('outcome', { day: '2026-12-22', prior: '2026-12-21' }, at);
    await prepare()(
      'close',
      { day: '2026-12-23', prior: '2026-12-22' },
      new Date('2026-12-23T02:30:00Z'),
    );
    expect(calls).not.toContain('index_quotes');
    expect(lines.join('\n')).not.toContain('closing quotes not taken');
    cloud.quotes = { quotes: [] };
  });

  it('a dry run reads again what is held, times each step and says when it would have frozen', async () => {
    const evening = { day: '2026-12-21', prior: '2026-12-18' };
    // The evening's after-hours already held after 20:00: a live run does not read them again.
    await store.sql`
      insert into lab.afterhours_day (day, members, with_bars, fetched_at)
      values ('2026-12-18', 1, 1, '2026-12-19T01:30:00Z')
      on conflict (day) do update set with_bars = 1, fetched_at = excluded.fetched_at`;
    calls = [];
    await prepare()('close', evening, new Date('2026-12-19T02:30:00Z'));
    expect(calls.some((c) => c.startsWith('bars'))).toBe(false);
    // The dry run reads them again, at the due time 21:30, and names every step with its seconds.
    calls = [];
    let stageArgs: unknown;
    const report = await outlookDryRun(
      {
        prepare: (options) => prepare(options),
        stage: async (_stage, a) => {
          stageArgs = a;
          return { ready: true, push: {} };
        },
      },
      'close',
      evening,
    );
    expect(calls).toContain('bars 16:05-20:00');
    expect(stageArgs).toEqual({ ...evening, snapshot: 'close' });
    expect(report.dueAt).toBe('2026-12-19T02:30:00.000Z');
    expect(report.steps.map((s) => s.what)).toEqual([
      'reading the index files',
      "reading 2026-12-18's closing quotes",
      "reading 2026-12-18's after-hours bars",
      'reading the VIX futures settlements',
    ]);
    expect(report.steps.every((s) => s.seconds >= 0)).toBe(true);
    const took = report.prepareSeconds + report.stageSeconds;
    expect(Date.parse(report.wouldFreezeAt) - Date.parse(report.dueAt)).toBeCloseTo(
      took * 1000,
      -1,
    );
    expect(report.wouldFreezeAtNewYork.startsWith('21:30')).toBe(true);
    // The pre-open: due 09:10, the pre-market read to 09:05.
    const preopen = await outlookDryRun(
      {
        prepare: (options) => prepare(options),
        stage: async () => ({ ready: false, reason: 'test' }),
      },
      'preopen',
      evening,
    );
    expect(preopen.dueAt).toBe('2026-12-21T14:10:00.000Z');
    expect(preopen.premarketCutoff).toBe('09:05');
    expect(preopen).toMatchObject({ ready: false, reason: 'test' });
  });
});
