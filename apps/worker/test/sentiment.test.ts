import {
  getScanState,
  latestSentimentDay,
  loadSentimentDays,
  loadSentimentReading,
  provisionWorkspace,
  schema,
  sentimentCoverage,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { UnsupportedBarRequestError, type BarRequest } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutedHistory } from '../src/routed-history';
import { cnnClient } from '../src/sentiment/cnn';
import { FAKE_CNN_URL, FakeCnn } from '../src/sentiment/fake';
import { PLATFORM_FEED } from '../src/sentiment/history';
import { runFngBackfill, runFngPoll, runSentimentPass } from '../src/sentiment/job';

/**
 * The Fear & Greed job end to end (brief v0.2 §4, §7 checks 1–3, 6, 7;
 * ADR 0140) against the CNN stand-in: the backfill's depth and gaps, an
 * idempotent poll that never rewrites a stored day, the failure drill, and
 * FNG served to any tenant from the stored table with no feed.
 */

let t: TestDatabase;
let user: string;
let clock = new Date('2026-12-01T15:40:30Z'); // 10:40 New York
const now = () => clock;
const cnn = new FakeCnn(now);
const warnings: { obj: object; msg: string }[] = [];
const logger = {
  info: () => undefined,
  warn: (obj: object, msg: string) => void warnings.push({ obj, msg }),
};
const job = () => ({
  db: t.worker.db,
  client: cnnClient({ url: FAKE_CNN_URL, fetch: cnn.fetch }),
  logger,
  now,
});

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Sentiment', email: 'sentiment@example.test' })
    .returning({ id: schema.users.id });
  user = row!.id;
  await provisionWorkspace(t.app.db, { userId: user, displayName: 'Sentiment' });
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('backfill', () => {
  it('goes back as far as CNN serves, with no gaps, holidays dropped, today not stored', async () => {
    // CNN refuses starts older than it keeps: the job moves a month later each time.
    cnn.oldestStart = '2022-01-15';
    const report = await runFngBackfill(job());
    expect(cnn.calls).toEqual(['2021-12-01', '2022-01-01', '2022-02-01']);
    expect(report).toMatchObject({
      start: '2022-02-01',
      first: '2022-02-01',
      last: '2026-11-30',
      gaps: [],
    });
    expect(report.dropped).toContain('2026-11-26');
    expect(report.stored).toBeGreaterThan(4 * 250);
    const cover = await sentimentCoverage(t.worker.db);
    expect(cover).toMatchObject({ first: '2022-02-01', last: '2026-11-30' });
    const state = await getScanState(t.worker.db, 'fng_backfill');
    expect(state?.status).toBe('done');
    expect(state?.note).toMatch(/0 gaps/);
    // Backfilled days were known at their publication time, 18:00 New York.
    const [nov30] = await loadSentimentDays(t.worker.db, '2026-11-30', '2026-11-30');
    expect(nov30?.knownAt).toBe('2026-11-30T23:00:00.000Z');
    expect(await loadSentimentReading(t.worker.db)).not.toBeNull();
  });

  it('is not run again once done; the next pass is a plain poll', async () => {
    const before = cnn.calls.length;
    await runSentimentPass(job());
    // No poll has run yet, so the morning one is due: the base call, no dated start.
    expect(cnn.calls.slice(before)).toEqual(['']);
    await runSentimentPass(job());
    expect(cnn.calls.length).toBe(before + 1);
  });
});

describe('evening poll', () => {
  it('stores the day just final with its components, at its fetch time', async () => {
    clock = new Date('2026-12-01T23:00:04Z');
    await runSentimentPass(job());
    const latest = await latestSentimentDay(t.worker.db);
    expect(latest?.date).toBe('2026-12-01');
    expect(Object.keys(latest?.components ?? {})).toHaveLength(9);
    const [dec1] = await loadSentimentDays(t.worker.db, '2026-12-01', '2026-12-01');
    expect(dec1?.knownAt).toBe('2026-12-01T23:00:04.000Z');
    expect((await sentimentCoverage(t.worker.db)).firstWithComponents).toBe('2026-12-01');
  });

  it('is idempotent, and never rewrites a stored day: a disagreement is logged', async () => {
    clock = new Date('2026-12-01T23:10:00Z');
    const stored = (await loadSentimentDays(t.worker.db, '2026-11-25', '2026-11-25'))[0]?.score;
    cnn.scores.set('2026-11-25', 99);
    const result = await runFngPoll(job());
    expect(result.stored).toEqual([]);
    expect(result.disagreements).toBe(1);
    const after = (await loadSentimentDays(t.worker.db, '2026-11-25', '2026-11-25'))[0]?.score;
    expect(after).toBe(stored);
    expect(warnings.some((w) => /different value for a stored day/.test(w.msg))).toBe(true);
    expect((await getScanState(t.worker.db, 'fng_poll'))?.note).toMatch(/1 stored days differ/);
    cnn.scores.delete('2026-11-25');
  });

  it("does not count CNN's overnight rewrite of the day before", async () => {
    cnn.scores.set('2026-11-30', 98);
    const result = await runFngPoll(job());
    expect(result.disagreements).toBe(0);
    expect((await loadSentimentDays(t.worker.db, '2026-11-30', '2026-11-30'))[0]?.score).not.toBe(
      '98',
    );
    cnn.scores.delete('2026-11-30');
  });
});

describe('failure drill', () => {
  it('a 418 fails the poll by name, keeps the raw answer, and leaves the days alone', async () => {
    const cover = await sentimentCoverage(t.worker.db);
    cnn.mode = 'teapot';
    clock = new Date('2026-12-02T23:00:05Z');
    await expect(runFngPoll(job())).rejects.toThrow(/bot \(418\)/);
    const state = await getScanState(t.worker.db, 'fng_poll');
    expect(state).toMatchObject({ status: 'failed' });
    expect(state?.lastError).toMatch(/418/);
    const failed = await t.worker.db.select().from(schema.sentimentPayloads);
    expect(failed.find((p) => p.kind === 'failed')).toMatchObject({ status: 418 });
    expect(await sentimentCoverage(t.worker.db)).toEqual(cover);
  });

  it('a changed shape is refused whole', async () => {
    cnn.mode = 'bad_shape';
    clock = new Date('2026-12-02T23:05:00Z');
    await expect(runFngPoll(job())).rejects.toThrow(/changed shape/);
    const rows = await t.worker.db.select().from(schema.sentimentPayloads);
    expect(rows.find((p) => p.kind === 'failed')?.error).toMatch(/changed shape/);
    // The last good answer is still kept beside it.
    expect(rows.find((p) => p.kind === 'good')?.status).toBe(200);
  });

  it('the 08:00 retry stores the missed day from previous_close at its fetch time', async () => {
    cnn.mode = 'ok';
    // Overnight CNN rewrites the day's point; previous_close keeps the evening value.
    cnn.scores.set('2026-12-02', 12.5);
    cnn.previousClose = 41.25;
    clock = new Date('2026-12-03T13:00:05Z');
    await runSentimentPass(job());
    const [dec2] = await loadSentimentDays(t.worker.db, '2026-12-02', '2026-12-02');
    expect(dec2?.knownAt).toBe('2026-12-03T13:00:05.000Z');
    expect(Number(dec2?.score)).toBe(41.25);
    expect(dec2?.rating).toBe('fear');
    // No components: by morning they have moved on to the next day.
    expect((await latestSentimentDay(t.worker.db))?.components ?? null).toBeNull();
    expect((await getScanState(t.worker.db, 'fng_poll'))?.status).toBe('done');
  });
});

describe('served to any tenant from the stored table (platform routing)', () => {
  const request = (over: Partial<BarRequest> = {}): BarRequest => ({
    instrumentId: '00000000-0000-4000-8000-0000000000f9',
    symbol: 'FNG',
    assetClass: 'index',
    interval: '1d',
    from: '2026-11-01',
    to: '2026-12-03',
    adjustment: 'split_and_dividend',
    session: 'regular',
    ...over,
  });

  it('gives daily bars with no data feed, each ending when its value became known', async () => {
    const feeds: string[] = [];
    const history = createRoutedHistory({
      inTenant: <T>(fn: (tx: Transaction) => Promise<T>) =>
        withTenant(t.app.db, { userId: user }, fn),
      userId: user,
      now: () => new Date('2026-12-02T21:00:00Z'),
      providers: {},
      privateKey: undefined,
      onFeed: (_id, f) => feeds.push(f.id),
    });
    const series = await history.getBars(request());
    // At 16:00 New York on Dec 2, Dec 2's value is not known yet.
    expect(series.bars.at(-1)?.end).toBe('2026-12-01T23:00:04.000Z');
    expect(series.bars.some((b) => b.start.startsWith('2026-11-26'))).toBe(false);
    expect(series.warnings.join(' ')).toMatch(/Source: CNN Fear & Greed Index/);
    expect(feeds).toEqual([PLATFORM_FEED.id]);
    await expect(history.getBars(request({ interval: '5m' }))).rejects.toThrow(
      UnsupportedBarRequestError,
    );
    const [many] = await history.getBarsMany!([request()]);
    expect(many).not.toBeInstanceOf(Error);
  });
});
