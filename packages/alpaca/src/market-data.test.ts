import { inspect } from 'node:util';
import { describeHistoryContract, describeLiveQuoteContract } from '@tm/market-data/testing';
import { describe, expect, it } from 'vitest';
import {
  discoverAlpacaAccount,
  listAlpacaAssets,
  listAlpacaInactiveAssets,
  lookupAlpacaAsset,
} from './account';
import { AlpacaClient } from './client';
import { assertPaperTradingUrl, assertTradingUrl, LiveEndpointError } from './endpoints';
import { checkAlpacaData, createAlpacaHistory, createAlpacaQuotes } from './market-data';
import account from './testing/fixtures/account.json';
import asset from './testing/fixtures/asset.json';
import bars from './testing/fixtures/bars.json';
import fill from './testing/fixtures/fill-activity.json';
import order from './testing/fixtures/order.json';
import position from './testing/fixtures/position.json';
import snapshot from './testing/fixtures/snapshot.json';
import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from './testing';

function setup(now: { t: Date }, credentials?: { keyId: string; secretKey: string }) {
  const fake = new FakeAlpaca({ now: () => now.t });
  const client = new AlpacaClient({
    credentials: credentials ?? fake.credentials,
    fetch: fake.fetch,
    tradingUrl: FAKE_ALPACA_TRADING_URL,
    dataUrl: FAKE_ALPACA_DATA_URL,
    allowLocal: true,
  });
  return { fake, client };
}

describeLiveQuoteContract('Alpaca IEX (fake)', async () => {
  const now = { t: new Date() };
  const { client } = setup(now);
  return {
    provider: createAlpacaQuotes(client, { now: () => now.t }),
    instrument: { instrumentId: 'i-1', symbol: 'ZTSTA' },
    setNow: (at) => (now.t = at),
  };
});

describeHistoryContract('Alpaca IEX bars (fake)', async () => {
  const now = { t: new Date('2026-10-05T00:00:00Z') };
  const { client } = setup(now);
  return {
    provider: createAlpacaHistory(client, { now: () => now.t }),
    instrument: { instrumentId: 'i-1', symbol: 'ZTSTA', assetClass: 'stock' },
  };
});

describe('Alpaca endpoints', () => {
  it('refuses the live trading host and anything but paper', () => {
    expect(() => assertPaperTradingUrl('https://api.alpaca.markets')).toThrow(LiveEndpointError);
    expect(() => assertPaperTradingUrl('https://broker-api.alpaca.markets')).toThrow(
      LiveEndpointError,
    );
    expect(() => assertPaperTradingUrl('https://example.test')).toThrow(LiveEndpointError);
    expect(() => assertPaperTradingUrl(FAKE_ALPACA_TRADING_URL)).toThrow(LiveEndpointError);
    expect(() => assertPaperTradingUrl('https://paper-api.alpaca.markets')).not.toThrow();
    expect(
      () =>
        new AlpacaClient({
          credentials: { keyId: 'k', secretKey: 's' },
          tradingUrl: 'https://api.alpaca.markets',
          allowLocal: true,
        }),
    ).toThrow(LiveEndpointError);
  });

  it('sends a live account to the live host only with live trading on (ADR 0109)', () => {
    const live = (liveEnabled: boolean, tradingUrl?: string) =>
      new AlpacaClient({
        credentials: { keyId: 'k', secretKey: 's' },
        environment: 'live',
        liveEnabled,
        ...(tradingUrl ? { tradingUrl } : {}),
      });
    expect(() => live(false)).toThrow(LiveEndpointError);
    expect(live(true).tradingUrl).toBe('https://api.alpaca.markets');
    expect(() => live(true, 'https://paper-api.alpaca.markets')).toThrow(LiveEndpointError);
    expect(() =>
      assertTradingUrl('https://api.alpaca.markets', 'paper', { liveEnabled: true }),
    ).toThrow(LiveEndpointError);
  });

  it('never shows the key when logged or printed', () => {
    const client = new AlpacaClient({
      credentials: { keyId: 'PKSHOULDNOTPRINT0001', secretKey: 'secret-should-not-print' },
    });
    expect(JSON.stringify(client)).not.toContain('secret-should-not-print');
    expect(inspect(client)).not.toContain('secret-should-not-print');
    expect(inspect(client)).not.toContain('PKSHOULDNOTPRINT0001');
  });
});

describe('Alpaca checks and discovery', () => {
  it('checks a working key and explains a refused one without echoing it', async () => {
    const now = { t: new Date('2026-10-06T15:00:00Z') };
    expect(await checkAlpacaData(setup(now).client)).toEqual({
      ok: true,
      entitlement: 'entitled',
      realtime: true,
    });
    const bad = await checkAlpacaData(
      setup(now, { keyId: 'PKWRONG0000000000001', secretKey: 'wrong-secret-value' }).client,
    );
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/refused the API key/);
    expect(JSON.stringify(bad)).not.toContain('wrong-secret-value');
    const { fake, client } = setup(now);
    fake.failNext(503);
    expect((await checkAlpacaData(client)).error).toBe('Alpaca is not reachable.');
  });

  it('discovers the paper account and its capabilities', async () => {
    const found = await discoverAlpacaAccount(setup({ t: new Date() }).client);
    expect(found).toMatchObject({
      displayId: '••••0042',
      environment: 'paper',
      currency: 'USD',
      tradingBlocked: false,
      assetClasses: ['stock', 'etf'],
      capabilities: {
        orderTypes: ['market', 'limit', 'stop', 'stop_limit'],
        timeInForce: ['day', 'gtc', 'ioc', 'fok'],
        shortSelling: true,
        atomicMultiLeg: false,
      },
    });
    expect(JSON.stringify(found)).not.toContain('PA0FAKE00042');
  });

  it('looks up US stocks and ETFs by symbol', async () => {
    const { client } = setup({ t: new Date() });
    expect(await lookupAlpacaAsset(client, ' ztsta ')).toMatchObject({
      symbol: 'ZTSTA',
      assetClass: 'stock',
      venue: 'NASDAQ',
    });
    expect(await lookupAlpacaAsset(client, 'ZTSTX')).toMatchObject({ assetClass: 'etf' });
    expect(await lookupAlpacaAsset(client, 'NOSUCH')).toBeUndefined();
    expect(await lookupAlpacaAsset(client, '../v2/account')).toBeUndefined();
  });

  it('lists delisted stocks apart from the active ones (N770)', async () => {
    const { fake, client } = setup({ t: new Date() });
    fake.addInactiveAsset('ATVI', 'Activision Blizzard, Inc. Common Stock', 'NASDAQ');
    const former = await listAlpacaInactiveAssets(client);
    expect(former).toEqual([
      expect.objectContaining({ symbol: 'ATVI', venue: 'NASDAQ', tradable: false }),
    ]);
    expect((await listAlpacaAssets(client)).map((a) => a.symbol)).not.toContain('ATVI');
    // A delisted stock is not one a person can look up and trade.
    expect(await lookupAlpacaAsset(client, 'ATVI')).toBeUndefined();
  });

  it('names a delisted stock by its symbol when its record has no name (N770)', async () => {
    const { fake, client } = setup({ t: new Date() });
    fake.addInactiveAsset('TSS', '', 'NYSE');
    fake.addInactiveAsset('XYZQ', 'Odd venue Corp', 'OTC-X');
    expect(await listAlpacaInactiveAssets(client)).toEqual([
      expect.objectContaining({ symbol: 'TSS', displayName: 'TSS', venue: 'NYSE' }),
    ]);
  });
});

describe('fake Alpaca fidelity', () => {
  const keys = (o: object) => Object.keys(o).sort();

  it('answers with the same fields as Alpaca’s documented responses', async () => {
    const now = { t: new Date('2026-10-06T15:00:00Z') };
    const { fake, client } = setup(now);
    expect(keys(await client.trading<object>('GET', '/v2/account'))).toEqual(keys(account));
    expect(keys(await client.trading<object>('GET', '/v2/assets/ZTSTA'))).toEqual(keys(asset));
    const placed = await client.trading<object>('POST', '/v2/orders', {
      body: { symbol: 'ZTSTA', qty: '2', side: 'buy', type: 'market', time_in_force: 'day' },
    });
    expect(keys(placed)).toEqual(keys(order));
    now.t = new Date(now.t.getTime() + 5_000);
    await fake.tick();
    const [activity] = await client.trading<object[]>('GET', '/v2/account/activities/FILL');
    expect(keys(activity!)).toEqual(keys(fill));
    const [held] = await client.trading<object[]>('GET', '/v2/positions');
    expect(keys(held!)).toEqual(keys(position));
    const snap = await client.data<typeof snapshot>('/v2/stocks/ZTSTA/snapshot');
    expect(keys(snap)).toEqual(keys(snapshot));
    expect(keys(snap.latestQuote)).toEqual(keys(snapshot.latestQuote));
    expect(keys(snap.latestTrade)).toEqual(keys(snapshot.latestTrade));
    const page = await client.data<typeof bars>('/v2/stocks/bars', {
      symbols: 'ZTSTA',
      timeframe: '1Day',
      start: '2026-10-01T00:00:00Z',
      end: '2026-10-03T00:00:00Z',
    });
    expect(keys(page)).toEqual(keys(bars));
    expect(keys(page.bars.ZTSTA![0]!)).toEqual(keys(bars.bars.ZTSTA[0]!));
  });
});

describe('Alpaca throttling (v1.2 review: the S&P 500 back test)', () => {
  const throttled = (times: number) => {
    const now = { t: new Date('2026-10-05T00:00:00Z') };
    const { fake } = setup(now);
    let left = times;
    const fetch: typeof fake.fetch = (url, init) => {
      if (left-- > 0)
        return Promise.resolve(
          new Response('{"message":"too many requests"}', {
            status: 429,
            headers: { 'retry-after': '3' },
          }),
        );
      return fake.fetch(url, init);
    };
    const client = new AlpacaClient({
      credentials: fake.credentials,
      fetch,
      tradingUrl: FAKE_ALPACA_TRADING_URL,
      dataUrl: FAKE_ALPACA_DATA_URL,
      allowLocal: true,
    });
    return { client, now };
  };
  const request = {
    instrumentId: 'i-1',
    symbol: 'ZTSTA',
    assetClass: 'stock',
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    from: '2026-09-01',
    to: '2026-09-30',
  };

  it('waits as long as Alpaca says, then carries on, when patient', async () => {
    const { client, now } = throttled(2);
    const waits: number[] = [];
    const history = createAlpacaHistory(client, {
      now: () => now.t,
      patient: true,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const series = await history.getBars(request);
    expect(series.bars.length).toBeGreaterThan(0);
    expect(waits).toEqual([3250, 3250]);
  });

  it('fails at once, saying so, when not patient (paper runs, charts)', async () => {
    const { client, now } = throttled(1);
    const history = createAlpacaHistory(client, { now: () => now.t });
    await expect(history.getBars(request)).rejects.toThrow(/over its request limit/);
  });
});

describe('Alpaca bars for many symbols (ADR 0087)', () => {
  const req = (symbol: string, interval: '1d' | '5m' | '1m' | '15m' = '1d') => ({
    instrumentId: symbol,
    symbol,
    assetClass: 'stock',
    interval,
    from: '2026-09-28',
    to: '2026-10-02',
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  });

  it('answers many symbols in one request, each like its own request', async () => {
    const now = { t: new Date('2026-10-05T00:00:00Z') };
    const { fake, client } = setup(now);
    const history = createAlpacaHistory(client, { now: () => now.t });
    const one = await history.getBars(req('ZTSTA'));
    const two = await history.getBars(req('ZTSTB'));
    const before = fake.requests.length;
    const many = await history.getBarsMany!([req('ZTSTA'), req('ZTSTB'), req('ZTSTA', '15m')]);
    // One request for the two daily series, one for the 15-minute one (N955).
    expect(fake.requests.length - before).toBe(2);
    expect(fake.requests.at(-2)?.url).toContain('symbols=ZTSTA%2CZTSTB');
    expect(many[0]).toEqual(one);
    expect(many[1]).toEqual(two);
    expect(many[2]).toEqual(await history.getBars(req('ZTSTA', '15m')));
    expect(one.bars.length).toBe(5);
  });

  it('a batch of 5-minute bars pages through like one symbol', async () => {
    const now = { t: new Date('2026-10-05T00:00:00Z') };
    const { client } = setup(now);
    const history = createAlpacaHistory(client, { now: () => now.t });
    const [a] = await history.getBarsMany!([req('ZTSTA', '5m'), req('ZTSTB', '5m')]);
    expect(a).toEqual(await history.getBars(req('ZTSTA', '5m')));
  });
});

describe('Alpaca 1-minute bars (N945)', () => {
  const req = (symbol: string, interval: '5m' | '1m') => ({
    instrumentId: symbol,
    symbol,
    assetClass: 'stock',
    interval,
    from: '2026-09-28',
    to: '2026-10-02',
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  });
  it('loads 1-minute bars that join back to the 5-minute ones', async () => {
    const now = { t: new Date('2026-10-05T00:00:00Z') };
    const { client } = setup(now);
    const history = createAlpacaHistory(client, { now: () => now.t });
    expect(history.intervals).toContain('1m');
    const one = await history.getBars(req('ZTSTA', '1m'));
    const five = await history.getBars(req('ZTSTA', '5m'));
    expect(one.bars.length).toBe(five.bars.length * 5);
    const first = one.bars.slice(0, 5);
    expect(Date.parse(first[0]!.end) - Date.parse(first[0]!.start)).toBe(60_000);
    expect(first[0]!.open.toString()).toBe(five.bars[0]!.open.toString());
    expect(first[4]!.close.toString()).toBe(five.bars[0]!.close.toString());
    expect(first[4]!.end).toBe(five.bars[0]!.end);
  });
});

describe('Alpaca quotes for many symbols (ADR 0087)', () => {
  it('answers many symbols in one snapshots request, each like its own', async () => {
    const now = { t: new Date('2026-10-06T15:00:00Z') };
    const { fake, client } = setup(now);
    const quotes = createAlpacaQuotes(client, { now: () => now.t });
    const a = { instrumentId: 'i-a', symbol: 'ZTSTA' };
    const b = { instrumentId: 'i-b', symbol: 'ZTSTB' };
    const none = { instrumentId: 'i-x', symbol: 'NOPE' };
    const one = await quotes.latestQuote(a);
    const before = fake.requests.length;
    const many = await quotes.latestQuotes!([a, b, none]);
    expect(fake.requests.length - before).toBe(1);
    expect(many.get('i-a')?.last.toString()).toBe(one?.last.toString());
    expect(many.get('i-b')?.symbol).toBe('ZTSTB');
    expect(many.has('i-x')).toBe(false);
  });
});

describe('Alpaca 15-, 30-minute, 4-hour and weekly bars (N955)', () => {
  type Size = '5m' | '15m' | '30m' | '1h' | '4h' | '1d' | '1w';
  const req = (interval: Size, from = '2026-09-28', to = '2026-10-02') => ({
    instrumentId: 'ZTSTA',
    symbol: 'ZTSTA',
    assetClass: 'stock',
    interval,
    from,
    to,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  });
  const history = () => {
    const now = { t: new Date('2026-12-30T00:00:00Z') };
    const { client } = setup(now);
    return createAlpacaHistory(client, { now: () => now.t });
  };
  const minutes = (b: { start: string; end: string }) =>
    (Date.parse(b.end) - Date.parse(b.start)) / 60_000;
  const nyTime = (iso: string) =>
    new Date(iso).toLocaleTimeString('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  /** Every bar of `big` joins the bars of `small` that fall inside it. */
  const joins = (
    big: Awaited<ReturnType<ReturnType<typeof history>['getBars']>>['bars'],
    small: Awaited<ReturnType<ReturnType<typeof history>['getBars']>>['bars'],
  ) => {
    let used = 0;
    for (const b of big) {
      const inside = small.filter((s) => s.start >= b.start && s.end <= b.end);
      expect(inside.length).toBeGreaterThan(0);
      used += inside.length;
      expect(b.open.toString()).toBe(inside[0]!.open.toString());
      expect(b.close.toString()).toBe(inside.at(-1)!.close.toString());
      expect(b.high.toString()).toBe(
        inside.reduce((m, s) => (s.high.gt(m) ? s.high : m), inside[0]!.high).toString(),
      );
      expect(b.low.toString()).toBe(
        inside.reduce((m, s) => (s.low.lt(m) ? s.low : m), inside[0]!.low).toString(),
      );
      expect(b.volume.toString()).toBe(
        inside
          .reduce((v, s) => v.plus(s.volume), inside[0]!.volume.minus(inside[0]!.volume))
          .toString(),
      );
    }
    expect(used).toBe(small.length);
  };

  it('serves every bar size a rule may pick', () => {
    expect(history().intervals).toEqual(['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']);
  });

  it('15-minute bars join three 5-minute bars, from 9:30', async () => {
    const h = history();
    const fifteen = (await h.getBars(req('15m'))).bars;
    const five = (await h.getBars(req('5m'))).bars;
    expect(fifteen.length).toBe(26 * 5);
    expect(fifteen.every((b) => minutes(b) === 15)).toBe(true);
    expect(nyTime(fifteen[0]!.start)).toBe('09:30');
    joins(fifteen, five);
  });

  it('30-minute bars run 9:30, 10:00 … 15:30', async () => {
    const thirty = (await history().getBars(req('30m'))).bars;
    expect(thirty.length).toBe(13 * 5);
    expect(thirty.every((b) => minutes(b) === 30)).toBe(true);
    expect(thirty.slice(0, 13).map((b) => nyTime(b.start))).toEqual([
      '09:30',
      '10:00',
      '10:30',
      '11:00',
      '11:30',
      '12:00',
      '12:30',
      '13:00',
      '13:30',
      '14:00',
      '14:30',
      '15:00',
      '15:30',
    ]);
  });

  it('4-hour bars cut at 13:00 and join the 30-minute bars', async () => {
    const h = history();
    const four = await h.getBars(req('4h'));
    expect(four.bars.length).toBe(10);
    expect(four.bars.slice(0, 2).map((b) => `${nyTime(b.start)}-${nyTime(b.end)}`)).toEqual([
      '09:30-13:00',
      '13:00-16:00',
    ]);
    expect(four.warnings.some((w) => w.startsWith('4-hour bars cover 9:30–13:00'))).toBe(true);
    joins(four.bars, (await h.getBars(req('30m'))).bars);
  });

  it('a half day has one 4-hour bar, 9:30 to 13:00', async () => {
    const four = (await history().getBars(req('4h', '2026-11-27', '2026-11-27'))).bars;
    expect(four.map((b) => `${nyTime(b.start)}-${nyTime(b.end)}`)).toEqual(['09:30-13:00']);
  });

  it('a weekly bar joins Monday to Friday and ends at the last close', async () => {
    const h = history();
    const week = await h.getBars(req('1w'));
    const days = (await h.getBars(req('1d'))).bars;
    expect(week.bars).toHaveLength(1);
    expect(week.bars[0]!.start).toBe(days[0]!.start);
    expect(week.bars[0]!.end).toBe(days.at(-1)!.end);
    joins(week.bars, days);
  });

  it('a week not over by the last day is never read, and one begun before the first is whole', async () => {
    const h = history();
    expect((await h.getBars(req('1w', '2026-09-28', '2026-10-01'))).bars).toHaveLength(0);
    const two = (await h.getBars(req('1w', '2026-09-30', '2026-10-09'))).bars;
    const days = (await h.getBars(req('1d', '2026-09-28', '2026-10-09'))).bars;
    expect(two).toHaveLength(2);
    joins(two, days);
  });

  it('a week cut short by a holiday ends at its last session (Good Friday 2026)', async () => {
    const week = (await history().getBars(req('1w', '2026-03-30', '2026-04-03'))).bars;
    expect(week).toHaveLength(1);
    expect(nyTime(week[0]!.end)).toBe('16:00');
    expect(new Date(week[0]!.end).toISOString().slice(0, 10)).toBe('2026-04-02');
  });

  it('a weekly bar is not read before its week has closed', async () => {
    const now = { t: new Date('2026-10-01T18:00:00Z') };
    const { client } = setup(now);
    const h = createAlpacaHistory(client, { now: () => now.t });
    expect((await h.getBars(req('1w', '2026-09-21', '2026-10-02'))).bars).toHaveLength(1);
  });
});
