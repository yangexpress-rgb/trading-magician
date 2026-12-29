import { getScanState, loadIndexSnapshots } from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cboeProvider, type Fetch } from '../src/cboe';
import { fakeCboeFetch } from '../src/cboe-fake';
import { newIndexJobState, runIndexPass, type EtfPrices } from '../src/indices/job';

/**
 * The indices strip's poll (ADR 0146) against the Cboe stand-in: the daily
 * figures from the history files, live estimates in the session, and no
 * request for Cboe's delayed quotes (N833, ADR 0218).
 */

let t: TestDatabase;
let clock = new Date('2026-12-02T20:15:40Z'); // 15:15 New York
const now = () => clock;
const calls: { url: string; headers: Record<string, string> }[] = [];
let refuse = false;
const fake = fakeCboeFetch(now);
const fetch: Fetch = async (url, init) => {
  calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
  if (refuse) return new Response('challenge', { status: 403 });
  return fake(url, init);
};
// The publishers' files as they stood on the evening of Dec 1: without Dec 2's close.
const refuseNothingYet = fakeCboeFetch(() => new Date('2026-12-01T22:00:00Z'));
const logger = { info: () => undefined, warn: () => undefined };
const cboe = cboeProvider({ fetch });
const opts = (over: object = {}) => ({
  db: t.worker.db,
  cboe,
  logger,
  now,
  ...over,
});

beforeAll(async () => {
  t = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('index strip poll', () => {
  it('stores the daily figures from the history files and asks for no delayed quote', async () => {
    await runIndexPass(opts(), newIndexJobState());
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => /delayed_quotes|\.json/.test(c.url))).toEqual([]);
    expect(calls.filter((c) => /Mozilla/.test(c.headers['user-agent'] ?? ''))).toEqual([]);
    const rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    expect([...rows.keys()].sort()).toEqual(['NDX', 'SPX', 'VIX']);
    const spx = rows.get('SPX')!;
    expect(spx.daily).toMatchObject({ date: '2026-12-01', closeOnly: true, source: 'cboe' });
    expect(spx.week52?.basis).toBe('closes');
    expect(rows.get('NDX')?.daily?.source).toBe('fred');
    expect(rows.get('VIX')?.week52?.basis).toBe('high_low');
    expect(await getScanState(t.app.db, 'index_quotes')).toMatchObject({
      status: 'done',
      note: expect.stringMatching(/INDEX_ESTIMATES=off/),
    });
  });

  it('reads the files every 30 minutes, and keeps the figures when a source refuses', async () => {
    const state = newIndexJobState();
    // A provider of its own each time: the shared one keeps the files it has read.
    const pass = () => runIndexPass(opts({ cboe: cboeProvider({ fetch }) }), state);
    await pass();
    calls.length = 0;
    clock = new Date('2026-12-02T20:44:00Z');
    await pass();
    expect(calls).toHaveLength(0);
    refuse = true;
    clock = new Date('2026-12-02T20:46:00Z');
    await pass();
    refuse = false;
    expect(calls.length).toBeGreaterThan(0);
    const spx = (await loadIndexSnapshots(t.app.db)).find((r) => r.symbol === 'SPX')!.snapshot;
    expect(spx.dailyError).toBeTruthy();
    expect(spx.daily?.date).toBe('2026-12-01');
    expect((await getScanState(t.app.db, 'index_quotes'))?.status).toBe('failed');
  });

  it('downloads the files again every 30 minutes while they lack the last closed session (N935)', async () => {
    const state = newIndexJobState();
    // One provider for every pass, as the worker has: it keeps a file 6 hours.
    const shared = cboeProvider({ fetch });
    const pass = () => runIndexPass(opts({ cboe: shared }), state);
    clock = new Date('2026-12-02T19:00:00Z'); // 14:00 New York: Dec 1 is the last close
    await pass();
    const spxDate = async () =>
      (await loadIndexSnapshots(t.app.db)).find((r) => r.symbol === 'SPX')!.snapshot.daily?.date;
    expect(await spxDate()).toBe('2026-12-01');
    calls.length = 0;
    clock = new Date('2026-12-02T21:31:00Z'); // 16:31: Dec 2 has closed, the copy is 2.5 h old
    await pass();
    expect(calls.length).toBeGreaterThan(0);
    expect(await spxDate()).toBe('2026-12-02');
    calls.length = 0;
    clock = new Date('2026-12-02T22:05:00Z'); // the day is in: the 6-hour copy serves again
    await pass();
    expect(calls).toHaveLength(0);
  });

  it('estimates SPX and NDX live from SPY and QQQ every pass', async () => {
    clock = new Date('2026-12-02T20:00:40Z'); // 15:00:40 New York
    const asked: string[][] = [];
    let spy = 741.5;
    const etfs: EtfPrices = {
      async latest(symbols) {
        asked.push([...symbols]);
        const at = clock.toISOString();
        return new Map([
          [
            'SPY',
            {
              trade: { price: spy, time: at },
              quote: { bid: spy - 0.01, ask: spy + 0.01, time: at },
            },
          ],
          ['QQQ', { trade: { price: 600, time: at }, quote: null }],
        ]);
      },
      async dailyCloses() {
        return new Map([
          [
            'SPY',
            [
              { date: '2026-11-30', close: 735 },
              { date: '2026-12-01', close: 740 },
            ],
          ],
          [
            'QQQ',
            [
              { date: '2026-11-30', close: 595 },
              { date: '2026-12-01', close: 598 },
            ],
          ],
        ]);
      },
    };
    const state = newIndexJobState();
    await runIndexPass(opts({ etfs }), state);
    let rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    const spx = rows.get('SPX')!;
    expect(spx.estimate?.etf).toBe('SPY');
    expect(spx.estimate?.ratioDate).toBe(spx.daily?.date);
    expect(spx.estimate?.value).toBeCloseTo(741.5 * (spx.daily!.close / 740), 6);
    expect(spx.estimate?.etfPriceKind).toBe('mid');
    expect(rows.get('NDX')?.estimate?.etf).toBe('QQQ');
    expect(rows.get('NDX')?.estimate?.etfPriceKind).toBe('trade');
    expect(rows.get('VIX')?.estimate ?? null).toBeNull();
    expect(asked).toEqual([['SPY', 'QQQ']]);

    // The next pass prices the same ratio again, uncorrected.
    clock = new Date('2026-12-02T20:00:45Z');
    spy = 742;
    await runIndexPass(opts({ etfs }), state);
    rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    expect(rows.get('SPX')!.estimate?.value).toBeCloseTo(742 * (spx.daily!.close / 740), 6);
    expect(asked).toHaveLength(2);

    // After the close, while the files lack Dec 2, the after-hours price is read (N935).
    clock = new Date('2026-12-02T21:30:00Z');
    spy = 743;
    await runIndexPass(opts({ etfs, cboe: cboeProvider({ fetch: refuseNothingYet }) }), state);
    expect(asked).toHaveLength(3);
    rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    expect(rows.get('SPX')!.estimate?.value).toBeCloseTo(743 * (spx.daily!.close / 740), 6);

    // Once a file has the day, or after 8 PM, nothing is asked.
    clock = new Date('2026-12-02T21:31:00Z');
    await runIndexPass(opts({ etfs }), newIndexJobState());
    clock = new Date('2026-12-03T01:30:00Z');
    await runIndexPass(opts({ etfs, cboe: cboeProvider({ fetch: refuseNothingYet }) }), state);
    expect(asked).toHaveLength(3);

    // From 4:00 the next morning, the pre-market trade is kept apart from the estimate (N942).
    clock = new Date('2026-12-03T14:09:20Z'); // 9:09 New York
    spy = 744;
    const before = rows.get('SPX')!.estimate;
    await runIndexPass(opts({ etfs, cboe: cboeProvider({ fetch: refuseNothingYet }) }), state);
    expect(asked).toHaveLength(4);
    rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    expect(rows.get('SPX')!.estimate).toEqual(before);
    expect(rows.get('SPX')!.preMarket).toMatchObject({
      etf: 'SPY',
      price: 744,
      at: clock.toISOString(),
    });
    expect(rows.get('NDX')!.preMarket).toMatchObject({ etf: 'QQQ', price: 600 });
    expect(rows.get('VIX')!.preMarket ?? null).toBeNull();
  });
});
