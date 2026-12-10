import { getScanState, loadIndexSnapshots } from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { CBOE_QUOTE_URL } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cboeProvider, type Fetch } from '../src/cboe';
import { fakeCboeFetch } from '../src/cboe-fake';
import { newIndexJobState, runIndexPass, type EtfPrices } from '../src/indices/job';

/**
 * The indices strip's poll (ADR 0146) against the Cboe stand-in: quotes in
 * the session with browser-like headers, one read after the close, nothing
 * outside it, the kill switch, and a refusal that keeps the stored figures.
 */

let t: TestDatabase;
let clock = new Date('2026-12-02T20:15:40Z'); // 15:15 New York
const now = () => clock;
const calls: { url: string; headers: Record<string, string> }[] = [];
let refuse = false;
const fake = fakeCboeFetch(now);
const fetch: Fetch = async (url, init) => {
  calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
  if (refuse && url.endsWith('.json')) return new Response('challenge', { status: 403 });
  return fake(url, init);
};
const logger = { info: () => undefined, warn: () => undefined };
const cboe = cboeProvider({ fetch });
const opts = (over: object = {}) => ({
  db: t.worker.db,
  cboe,
  quotes: true,
  fetch,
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

const quoteCalls = () => calls.filter((c) => c.url.startsWith(CBOE_QUOTE_URL));

describe('index strip poll', () => {
  it('reads all three quotes in the session with browser-like headers, and the daily figures', async () => {
    const state = newIndexJobState();
    expect(await runIndexPass(opts(), state)).toBe(3);
    expect(quoteCalls().map((c) => c.url.split('/').at(-1))).toEqual([
      '_SPX.json',
      '_NDX.json',
      '_VIX.json',
    ]);
    expect(quoteCalls()[0]?.headers['user-agent']).toMatch(/Mozilla/);
    expect(quoteCalls()[0]?.headers.referer).toBe('https://www.cboe.com/');
    const rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    expect([...rows.keys()].sort()).toEqual(['NDX', 'SPX', 'VIX']);
    const spx = rows.get('SPX')!;
    expect(spx.quote?.lastTradeAt).toBe('2026-12-02T20:00:40.000Z');
    expect(spx.daily).toMatchObject({ date: '2026-12-01', closeOnly: true, source: 'cboe' });
    expect(spx.week52?.basis).toBe('closes');
    expect(rows.get('NDX')?.daily?.source).toBe('fred');
    expect(rows.get('VIX')?.week52?.basis).toBe('high_low');
    expect((await getScanState(t.app.db, 'index_quotes'))?.status).toBe('done');
  });

  it('reads nothing outside the session, once after the close, never twice', async () => {
    const state = newIndexJobState();
    state.dailyAt = clock.getTime() + 3600_000;
    clock = new Date('2026-12-02T21:18:00Z'); // 16:18: between the tail and the final read
    calls.length = 0;
    expect(await runIndexPass(opts(), state)).toBe(0);
    clock = new Date('2026-12-02T21:20:30Z');
    expect(await runIndexPass(opts(), state)).toBe(3);
    clock = new Date('2026-12-02T21:21:30Z');
    expect(await runIndexPass(opts(), state)).toBe(0);
    clock = new Date('2026-12-05T16:00:00Z'); // Saturday
    expect(await runIndexPass(opts(), state)).toBe(0);
    expect(quoteCalls()).toHaveLength(3);
  });

  it('sends no quote request with the kill switch, and keeps figures when Cboe refuses', async () => {
    clock = new Date('2026-12-03T17:00:00Z');
    calls.length = 0;
    const off = newIndexJobState();
    expect(await runIndexPass(opts({ quotes: false }), off)).toBe(0);
    expect(quoteCalls()).toHaveLength(0);
    expect((await getScanState(t.app.db, 'index_quotes'))?.note).toMatch(/INDEX_QUOTES=off/);

    refuse = true;
    expect(await runIndexPass(opts(), newIndexJobState())).toBe(0);
    refuse = false;
    const spx = (await loadIndexSnapshots(t.app.db)).find((r) => r.symbol === 'SPX')!.snapshot;
    expect(spx.quoteError).toMatch(/403/);
    expect(spx.quote?.lastTradeAt).toBe('2026-12-02T21:00:00.000Z'); // the last good one stays
    const health = await getScanState(t.app.db, 'index_quotes');
    expect(health).toMatchObject({ status: 'failed' });
    expect(health?.lastError).toMatch(/SPX quote: Cboe refused/);
  });

  it('estimates SPX and NDX live from SPY and QQQ every pass, and records the gap to Cboe', async () => {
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
    // First pass: estimates made; Cboe's quotes are off.
    await runIndexPass(opts({ etfs, quotes: false }), state);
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

    // 15 minutes later Cboe's delayed quote is struck at 15:00:40 and matched to that estimate.
    clock = new Date('2026-12-02T20:15:40Z');
    spy = 742;
    await runIndexPass(opts({ etfs }), state);
    rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    const gaps = rows.get('SPX')!.estimateGaps!;
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ date: '2026-12-02', n: 1 });
    // N695: the raw gap and today's correction factor are kept too.
    expect(rows.get('SPX')!.estimateGapsRaw?.[0]?.n).toBe(1);
    expect(rows.get('SPX')!.estimateCalibration).toMatchObject({ date: '2026-12-02' });
    expect(rows.get('SPX')!.estimate?.correctionN).toBe(0);
    // The quote counts once: the next pass doesn't add it again.
    clock = new Date('2026-12-02T20:15:55Z');
    await runIndexPass(opts({ etfs }), state);
    rows = new Map((await loadIndexSnapshots(t.app.db)).map((r) => [r.symbol, r.snapshot]));
    expect(rows.get('SPX')!.estimateGaps![0]!.n).toBe(1);
    expect(asked).toHaveLength(3);

    // Outside the session nothing is asked.
    clock = new Date('2026-12-02T21:30:00Z');
    await runIndexPass(opts({ etfs }), state);
    expect(asked).toHaveLength(3);
  });
});
