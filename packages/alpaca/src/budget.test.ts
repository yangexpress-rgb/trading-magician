import { describe, expect, it } from 'vitest';
import { AlpacaRequestBudget, dataBucket } from './budget';
import { AlpacaClient, AlpacaRateLimitError, routeOf } from './client';

/** A key's request budget (ADR 0052): background work yields to everything else. */

function clock() {
  let t = 1_000_000;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    advance: (ms: number) => (t += ms),
    slept,
  };
}

describe('the Alpaca request budget', () => {
  it('never delays a foreground request', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    for (let i = 0; i < 250; i++) await budget.take('k', false);
    expect(c.slept).toEqual([]);
    expect(budget.sentLastMinute('k')).toBe(250);
  });

  it('caps background requests at their share of the minute', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({
      backgroundPerMinute: 3,
      now: c.now,
      sleep: c.sleep,
    });
    for (let i = 0; i < 3; i++) await budget.take('k', true);
    expect(c.slept).toEqual([]);
    await budget.take('k', true);
    expect(c.slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60_000);
  });

  it('keeps background requests out of the room left for everything else', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({
      perMinute: 10,
      reserve: 4,
      backgroundPerMinute: 10,
      backgroundFloor: 0,
      now: c.now,
      sleep: c.sleep,
    });
    for (let i = 0; i < 6; i++) await budget.take('k', false);
    c.advance(30_000);
    await budget.take('k', true);
    // It waited for the foreground minute to pass, about 30 s more.
    expect(c.slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30_000);
    // Another key's budget is its own.
    const before = c.slept.length;
    await budget.take('other', true);
    expect(c.slept.length).toBe(before);
  });

  it('lets a few background requests through while strategies keep the reserve busy', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    // Running strategies send 150 a minute: past the 120 background may use, under 200.
    for (let i = 0; i < 150; i++) await budget.take('k', false);
    for (let i = 0; i < 10; i++) await budget.take('k', true);
    expect(c.slept).toEqual([]);
    // The floor is per minute; the eleventh waits.
    await budget.take('k', true);
    expect(c.slept.length).toBeGreaterThan(0);
    // At Alpaca's limit nothing background goes.
    const full = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    for (let i = 0; i < 199; i++) await full.take('f', false);
    const before = c.slept.length;
    await full.take('f', true);
    expect(c.slept.length).toBeGreaterThan(before);
  });

  it('stands background requests aside after a 429', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    budget.throttled('k', 5_000);
    await budget.take('k', false);
    expect(c.slept).toEqual([]);
    await budget.take('k', true);
    expect(c.slept).toEqual([5_000]);
    budget.throttled('k', undefined);
    await budget.take('k', true);
    expect(c.slept.at(-1)).toBe(60_000);
  });

  it('is shared by clients signing with the same key, and learns of 429s', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    let status = 200;
    const fetch = async () =>
      new Response(status === 200 ? '{}' : 'slow down', {
        status,
        headers: status === 429 ? { 'retry-after': '7' } : {},
      });
    const credentials = { keyId: 'KEY', secretKey: 'S' };
    const person = new AlpacaClient({ credentials, fetch, budget });
    const recorder = new AlpacaClient({ credentials, fetch, budget, background: true });
    await person.data('/v2/stocks/bars');
    await recorder.data('/v2/stocks/bars');
    expect(budget.sentLastMinute('KEY')).toBe(2);
    status = 429;
    await expect(person.data('/v2/stocks/bars')).rejects.toBeInstanceOf(AlpacaRateLimitError);
    status = 200;
    await recorder.data('/v2/stocks/bars');
    expect(c.slept).toEqual([7_000]);
  });
});

describe('the Alpaca traffic log', () => {
  it('counts requests, 429s and timeouts per key and route, then starts afresh', () => {
    const budget = new AlpacaRequestBudget();
    const ok = { host: 'data' as const, background: false, ms: 20 };
    budget.record('KEYID1234', { ...ok, route: '/v2/stocks/snapshots', status: 200 });
    budget.record('KEYID1234', { ...ok, route: '/v2/stocks/snapshots', status: 429 });
    budget.record('KEYID1234', { ...ok, route: '/v2/stocks/bars', status: 'timeout', ms: 10_000 });
    budget.record('KEYID1234', {
      host: 'trading',
      route: '/v2/orders',
      background: true,
      status: 200,
      ms: 5,
    });
    const [k] = budget.drainTraffic();
    expect(k).toMatchObject({
      key: '1234',
      requests: 4,
      data: 3,
      trading: 1,
      background: 1,
      throttled: 1,
      timeouts: 1,
      slowestMs: 10_000,
    });
    expect(k!.routes[0]).toEqual({ route: '/v2/stocks/snapshots', n: 2, throttled: 1 });
    expect(budget.drainTraffic()).toEqual([]);
  });

  it('records what the client saw, 429s included', async () => {
    const budget = new AlpacaRequestBudget();
    const client = new AlpacaClient({
      credentials: { keyId: 'abcdWXYZ', secretKey: 's' },
      budget,
      fetch: async () => new Response('{}', { status: 429 }),
    });
    await expect(client.data('/v2/stocks/SPY/snapshot')).rejects.toBeInstanceOf(
      AlpacaRateLimitError,
    );
    const [k] = budget.drainTraffic();
    expect(k).toMatchObject({ key: 'WXYZ', requests: 1, data: 1, throttled: 1 });
    expect(k!.routes).toEqual([{ route: '/v2/stocks/:symbol/snapshot', n: 1, throttled: 1 }]);
  });
});

describe('routeOf', () => {
  it('folds symbols and ids out of paths', () => {
    expect(routeOf('/v2/stocks/SPY/snapshot')).toBe('/v2/stocks/:symbol/snapshot');
    expect(routeOf('/v2/stocks/snapshots')).toBe('/v2/stocks/snapshots');
    expect(routeOf('/v2/stocks/bars')).toBe('/v2/stocks/bars');
    expect(routeOf('/v2/orders/0b8879b8-8c5f-4ebd-87df-fd96c3e36823')).toBe('/v2/orders/:id');
    expect(routeOf('/v2/positions/QQQ')).toBe('/v2/positions/:symbol');
  });
});

/**
 * Options brief v0.2 A8 / §8.2 (ADR 0123): options quotes are a third class.
 * Under load from running equity strategies, options traffic only fills room
 * kept clear of equity, total traffic stays under Alpaca's 200 a minute, and
 * no equity request ever waits or is displaced by an options one.
 */
describe('the options budget class (A8 traffic fixture)', () => {
  it('keeps options under its share and leaves equity untouched under load', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    let equitySent = 0;
    let optionsSent = 0;
    let optionsRefused = 0;
    let peak = 0;
    // Ten minutes in 100 ms steps: equity at 150 a minute (one every 400 ms),
    // options asking every 250 ms (240 a minute, far more than it may have).
    for (let step = 0; step < 6_000; step++) {
      if (step % 4 === 0) {
        const before = c.slept.length;
        await budget.take('k', false);
        expect(c.slept.length).toBe(before);
        equitySent++;
      }
      if (step % 2 === 1 || step % 5 === 0) {
        if (budget.takeOptions('k')) optionsSent++;
        else optionsRefused++;
      }
      peak = Math.max(peak, budget.sentLastMinute('k'));
      expect(budget.optionsLastMinute('k')).toBeLessThanOrEqual(40);
      c.advance(100);
    }
    expect(c.slept).toEqual([]);
    expect(equitySent).toBe(1_500);
    expect(peak).toBeLessThan(200);
    expect(optionsSent).toBeGreaterThan(0);
    expect(optionsRefused).toBeGreaterThan(0);
  });

  it('gives options nothing when equity alone fills the room kept for it', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    for (let i = 0; i < 160; i++) await budget.take('k', false);
    expect(budget.takeOptions('k')).toBe(false);
    // Equity still goes at once.
    await budget.take('k', false);
    expect(c.slept).toEqual([]);
  });

  it('ranks options above background work and stands aside after a throttle', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    // 125 foreground requests: past background's room (200 − 80), inside options' (200 − 40).
    for (let i = 0; i < 125; i++) await budget.take('k', false);
    expect(budget.takeOptions('k')).toBe(true);
    budget.throttled('k', 5_000);
    expect(budget.takeOptions('k')).toBe(false);
    c.advance(5_001);
    expect(budget.takeOptions('k')).toBe(true);
  });

  it('a client in the options class fails fast instead of waiting', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep, optionsPerMinute: 1 });
    let calls = 0;
    const client = new AlpacaClient({
      credentials: { keyId: 'k', secretKey: 's' },
      fetch: async () => {
        calls++;
        return new Response('{}', { status: 200 });
      },
      budget,
      optionsQuotes: true,
    });
    await client.data('/v1beta1/options/snapshots');
    await expect(client.data('/v1beta1/options/snapshots')).rejects.toThrow(/No room/);
    expect(calls).toBe(1);
    expect(c.slept).toEqual([]);
  });
});

/**
 * A key's limit follows its plan (N658, ADR 0178): Alpaca reports it on every
 * reply, market data and trading count apart, and only a reported limit above
 * the default grows the key's shares.
 */
describe('the budget follows the limit Alpaca reports', () => {
  it('grows every share of a Plus key to 90% of its reported 10,000', () => {
    const budget = new AlpacaRequestBudget();
    budget.learnLimit('k', 10_000);
    expect(budget.limitsFor('k')).toEqual({
      perMinute: 9_000,
      backgroundPerMinute: 2_700,
      reserve: 3_600,
      backgroundFloor: 450,
      optionsPerMinute: 1_800,
      optionsReserve: 1_800,
    });
  });

  it('keeps the defaults for the free plan, a lower report or nonsense', () => {
    const budget = new AlpacaRequestBudget();
    const defaults = budget.limitsFor('fresh');
    budget.learnLimit('free', 200);
    budget.learnLimit('low', 50);
    budget.learnLimit('bad', Number.NaN);
    expect(budget.limitsFor('free')).toEqual(defaults);
    expect(budget.limitsFor('low')).toEqual(defaults);
    expect(budget.limitsFor('bad')).toEqual(defaults);
    expect(defaults.perMinute).toBe(200);
  });

  it('lets a Plus key send far more background requests without waiting', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    budget.learnLimit('k', 10_000);
    for (let i = 0; i < 1_000; i++) await budget.take('k', true);
    expect(c.slept).toEqual([]);
    for (let i = 0; i < 1_000; i++) expect(budget.takeOptions('k')).toBe(true);
  });

  it('a client learns the data limit from replies and keeps trading at the default', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    const fetch = async (url: string) =>
      new Response('{}', {
        status: 200,
        headers: { 'x-ratelimit-limit': url.includes('data.alpaca') ? '10000' : '200' },
      });
    const client = new AlpacaClient({
      credentials: { keyId: 'KEY', secretKey: 'S' },
      fetch,
      budget,
      background: true,
    });
    await client.data('/v2/stocks/bars');
    await client.trading('GET', '/v2/options/contracts');
    expect(budget.reportedLimit(dataBucket('KEY'))).toBe(10_000);
    expect(budget.limitsFor(dataBucket('KEY')).perMinute).toBe(9_000);
    expect(budget.limitsFor('KEY').perMinute).toBe(200);
    // Background data requests now go well past the free plan's 60 a minute.
    for (let i = 0; i < 300; i++) await client.data('/v2/stocks/bars');
    expect(c.slept).toEqual([]);
    // Background trading requests still stop at 60 a minute.
    for (let i = 0; i < 60; i++) await client.trading('GET', '/v2/options/contracts');
    expect(c.slept.length).toBeGreaterThan(0);
    const [k] = budget.drainTraffic();
    expect(k?.dataLimit).toBe(10_000);
  });

  it('a 429 on market data holds back only market data', async () => {
    const c = clock();
    const budget = new AlpacaRequestBudget({ now: c.now, sleep: c.sleep });
    budget.throttled(dataBucket('k'), 5_000);
    await budget.take('k', true);
    expect(c.slept).toEqual([]);
    await budget.take(dataBucket('k'), true);
    expect(c.slept).toEqual([5_000]);
  });
});
