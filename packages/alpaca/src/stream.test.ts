import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { LiveQuoteProvider, Quote, QuoteRequest } from '@tm/domain';
import { AlpacaStockStream, withStream, type StreamSocket } from './stream';

/** Alpaca's live stock stream (N660, ADR 0179) against a fake socket. */

class FakeSocket implements StreamSocket {
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.closed = true;
  }
  push(...msgs: object[]) {
    this.onmessage?.({ data: JSON.stringify(msgs) });
  }
}

function setup(options: { sessionOpen?: boolean } = {}) {
  let t = 1_000_000;
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const logs: string[] = [];
  const logger = {
    info: (o: object) => logs.push((o as { event: string }).event),
    warn: (o: object) => logs.push((o as { event: string }).event),
  };
  const stream = new AlpacaStockStream({
    keyId: 'KEY',
    secretKey: 'SECRET',
    socket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    now: () => t,
    logger,
    sessionOpen: () => options.sessionOpen ?? true,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => undefined,
  });
  return {
    stream,
    sockets,
    timers,
    logs,
    advance: (ms: number) => (t += ms),
    now: () => t,
    /** Connects, authenticates and confirms these symbols. */
    open(symbols: string[]) {
      stream.want(symbols);
      const s = sockets.at(-1)!;
      s.push({ T: 'success', msg: 'connected' });
      s.push({ T: 'success', msg: 'authenticated' });
      s.push({ T: 'subscription', trades: symbols, quotes: symbols });
      return s;
    },
  };
}

const ref = (symbol: string): QuoteRequest => ({ instrumentId: `id-${symbol}`, symbol });

function restQuote(symbol: string, last: number, at: string): Quote {
  return {
    instrumentId: `id-${symbol}`,
    symbol,
    bid: new Decimal(last - 0.01),
    ask: new Decimal(last + 0.01),
    last: new Decimal(last),
    size: new Decimal(100),
    at,
    receivedAt: at,
    source: 'alpaca-iex',
    marketOpen: true,
  };
}

function fakeRest(prices: Record<string, number>) {
  const asked: string[][] = [];
  const rest: LiveQuoteProvider = {
    id: 'alpaca-iex',
    async latestQuote(r) {
      asked.push([r.symbol]);
      const p = prices[r.symbol];
      return p === undefined ? undefined : restQuote(r.symbol, p, '2026-12-09T15:00:00.000Z');
    },
    async latestQuotes(refs) {
      asked.push(refs.map((r) => r.symbol));
      const out = new Map<string, Quote>();
      for (const r of refs) {
        const p = prices[r.symbol];
        if (p !== undefined)
          out.set(r.instrumentId, restQuote(r.symbol, p, '2026-12-09T15:00:00.000Z'));
      }
      return out;
    },
  };
  return { rest, asked };
}

describe('the Alpaca stock stream', () => {
  it('authenticates, then subscribes trades and quotes for the wanted symbols', () => {
    const h = setup();
    const s = h.open(['SPY', 'QQQ']);
    expect(s.sent[0]).toEqual({ action: 'auth', key: 'KEY', secret: 'SECRET' });
    expect(s.sent[1]).toMatchObject({
      action: 'subscribe',
      trades: ['SPY', 'QQQ'],
      quotes: ['SPY', 'QQQ'],
    });
    expect(h.stream.ready).toBe(true);
    expect(JSON.stringify(h.stream)).not.toContain('SECRET');
  });

  it('serves a symbol only after a REST seed taken after its confirmation, then follows trades and quotes', async () => {
    const h = setup();
    h.open(['SPY']);
    const { rest, asked } = fakeRest({ SPY: 600 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    // First ask: REST answers and seeds.
    expect((await p.latestQuote(ref('SPY')))?.last.toString()).toBe('600');
    expect(asked).toHaveLength(1);
    h.sockets[0]!.push({ T: 't', S: 'SPY', p: 601.5, s: 10, t: '2026-12-09T15:00:01Z' });
    h.sockets[0]!.push({
      T: 'q',
      S: 'SPY',
      bp: 601.4,
      ap: 601.6,
      bs: 3,
      as: 5,
      t: '2026-12-09T15:00:02Z',
    });
    const q = await p.latestQuote(ref('SPY'));
    expect(asked).toHaveLength(1); // no REST this time
    expect(q?.last.toString()).toBe('601.5');
    expect(q?.bid.toString()).toBe('601.4');
    expect(q?.ask.toString()).toBe('601.6');
    expect(q?.size.toString()).toBe('3');
    expect(q?.at).toBe('2026-12-09T15:00:02.000Z');
  });

  it('ignores a trade older than the one it holds', async () => {
    const h = setup();
    h.open(['SPY']);
    const { rest } = fakeRest({ SPY: 600 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    await p.latestQuote(ref('SPY'));
    h.sockets[0]!.push({ T: 't', S: 'SPY', p: 610, t: '2026-12-09T15:00:05Z' });
    h.sockets[0]!.push({ T: 't', S: 'SPY', p: 590, t: '2026-12-09T15:00:04Z' });
    expect((await p.latestQuote(ref('SPY')))?.last.toString()).toBe('610');
  });

  it('a REST seed fetched before the confirmation does not count', () => {
    const h = setup();
    h.stream.want(['SPY']);
    const s = h.sockets[0]!;
    s.push({ T: 'success', msg: 'connected' }, { T: 'success', msg: 'authenticated' });
    const before = h.now();
    h.advance(10);
    s.push({ T: 'subscription', trades: ['SPY'], quotes: ['SPY'] });
    h.stream.seed('SPY', restQuote('SPY', 600, '2026-12-09T15:00:00Z'), before);
    expect(h.stream.quote(ref('SPY'), true)).toBeUndefined();
    h.stream.seed('SPY', restQuote('SPY', 600, '2026-12-09T15:00:00Z'), h.now());
    expect(h.stream.quote(ref('SPY'), true)?.last.toString()).toBe('600');
  });

  it('goes back to REST when the connection drops, and reconnects with growing waits', async () => {
    const h = setup();
    h.open(['SPY']);
    const { rest, asked } = fakeRest({ SPY: 600 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    await p.latestQuote(ref('SPY'));
    h.sockets[0]!.onclose?.({});
    expect(h.stream.ready).toBe(false);
    await p.latestQuote(ref('SPY'));
    expect(asked).toHaveLength(2);
    expect(h.timers.map((t) => t.ms)).toEqual([1_000]);
    h.timers[0]!.fn();
    expect(h.sockets).toHaveLength(2);
    h.sockets[1]!.onclose?.({});
    expect(h.timers.map((t) => t.ms)).toEqual([1_000, 2_000]);
    expect(h.logs).toContain('alpaca.stream_lost');
  });

  it('resubscribes every wanted symbol after a reconnect', () => {
    const h = setup();
    h.open(['SPY', 'QQQ']);
    h.sockets[0]!.onclose?.({});
    h.timers[0]!.fn();
    const s = h.sockets[1]!;
    s.push({ T: 'success', msg: 'connected' }, { T: 'success', msg: 'authenticated' });
    expect(s.sent[1]).toMatchObject({
      action: 'subscribe',
      trades: ['SPY', 'QQQ'],
      quotes: ['SPY', 'QQQ'],
    });
  });

  it('a stream silent for a minute in the session is dropped and prices go back to REST', async () => {
    const h = setup({ sessionOpen: true });
    h.open(['SPY']);
    const { rest, asked } = fakeRest({ SPY: 600 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    await p.latestQuote(ref('SPY'));
    h.advance(61_000);
    await p.latestQuote(ref('SPY'));
    expect(asked).toHaveLength(2);
    expect(h.sockets[0]!.closed).toBe(true);
    expect(h.logs).toContain('alpaca.stream_quiet');
  });

  it('a quiet stream outside the session stays', async () => {
    const h = setup({ sessionOpen: false });
    h.open(['SPY']);
    const { rest, asked } = fakeRest({ SPY: 600 });
    const p = withStream(rest, h.stream, { marketOpen: () => false });
    await p.latestQuote(ref('SPY'));
    h.advance(10 * 60_000);
    h.stream.want(['SPY']);
    expect((await p.latestQuote(ref('SPY')))?.marketOpen).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it('gives up for good when Alpaca refuses the plan (409), and REST answers', async () => {
    const h = setup();
    h.stream.want(['SPY']);
    const s = h.sockets[0]!;
    s.push({ T: 'success', msg: 'connected' }, { T: 'success', msg: 'authenticated' });
    s.push({ T: 'error', code: 409, msg: 'insufficient subscription' });
    expect(h.stream.refused).toBe(true);
    expect(s.closed).toBe(true);
    const { rest, asked } = fakeRest({ SPY: 600 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    expect((await p.latestQuote(ref('SPY')))?.last.toString()).toBe('600');
    expect(asked).toHaveLength(1);
    expect(h.timers).toEqual([]);
    expect(h.logs).toContain('alpaca.stream_refused');
  });

  it('waits and tries again over the connection limit (406), as during a deploy', () => {
    const h = setup();
    h.stream.want(['SPY']);
    const s = h.sockets[0]!;
    s.push({ T: 'error', code: 406, msg: 'connection limit exceeded' });
    expect(h.stream.refused).toBe(false);
    expect(h.timers).toHaveLength(1);
  });

  it('drops symbols no one has wanted lately and keeps to its cap', () => {
    const h = setup();
    h.open(['SPY', 'QQQ']);
    h.advance(6 * 60_000);
    h.stream.want(['SPY']);
    const s = h.sockets[0]!;
    expect(s.sent.at(-1)).toEqual({
      action: 'unsubscribe',
      trades: ['QQQ'],
      quotes: ['QQQ'],
      statuses: ['QQQ'],
      lulds: ['QQQ'],
    });
  });

  it('serves several symbols in one ask, REST only for the ones it lacks', async () => {
    const h = setup();
    h.open(['SPY', 'QQQ']);
    const { rest, asked } = fakeRest({ SPY: 600, QQQ: 500, IWM: 200 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    await p.latestQuotes!([ref('SPY'), ref('QQQ')]);
    const got = await p.latestQuotes!([ref('SPY'), ref('QQQ'), ref('IWM')]);
    expect(got.size).toBe(3);
    expect(asked).toEqual([['SPY', 'QQQ'], ['IWM']]);
  });

  it('subscribes trading status and LULD bands, and marks a halt until trading resumes', async () => {
    const h = setup();
    const s = h.open(['XYZ']);
    expect(s.sent[1]).toEqual({
      action: 'subscribe',
      trades: ['XYZ'],
      quotes: ['XYZ'],
      statuses: ['XYZ'],
      lulds: ['XYZ'],
    });
    const { rest } = fakeRest({ XYZ: 10 });
    const p = withStream(rest, h.stream, { marketOpen: () => true });
    expect((await p.latestQuote(ref('XYZ')))?.halted).toBeUndefined();
    s.push({ T: 'l', S: 'XYZ', u: 10.5, d: 9.5, i: 'B', t: '2026-12-09T15:00:01Z' });
    s.push({ T: 's', S: 'XYZ', sc: 'P', sm: 'Volatility Trading Pause', rc: 'LUDP', rm: 'LULD' });
    let q = await p.latestQuote(ref('XYZ'));
    expect(q?.halted).toBe(true);
    expect(q?.tradingStatus).toBe('Volatility Trading Pause');
    expect(q?.luld?.up.toString()).toBe('10.5');
    // Quotes resuming is not trading resuming.
    s.push({ T: 's', S: 'XYZ', sc: 'Q', sm: 'Quotation Resumption' });
    expect((await p.latestQuote(ref('XYZ')))?.halted).toBe(true);
    s.push({ T: 's', S: 'XYZ', sc: 'T', sm: 'Trading Resumption' });
    q = await p.latestQuote(ref('XYZ'));
    expect(q?.halted).toBe(false);
    // An imbalance message changes nothing.
    s.push({ T: 's', S: 'XYZ', sc: '7', sm: 'Market Imbalance Buy' });
    expect((await p.latestQuote(ref('XYZ')))?.halted).toBe(false);
    expect(h.logs.filter((l) => l === 'alpaca.trading_status')).toHaveLength(3);
  });
});
