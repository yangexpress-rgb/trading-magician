import { AlpacaRequestBudget, AlpacaStockStream, dataBucket, type StreamSocket } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import { alpacaProvider, AlpacaStreams } from './alpaca';

/** N660 (ADR 0179): a key gets Alpaca's stream only once it reports a paid data plan. */

class FakeSocket implements StreamSocket {
  sent: Record<string, unknown>[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {}
  push(...msgs: object[]) {
    this.onmessage?.({ data: JSON.stringify(msgs) });
  }
}

function harness() {
  const budget = new AlpacaRequestBudget();
  const sockets: FakeSocket[] = [];
  const streams = new AlpacaStreams({
    budget,
    create: (keyId, secretKey) =>
      new AlpacaStockStream({
        keyId,
        secretKey,
        socket: () => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        },
        setTimer: () => undefined,
      }),
  });
  let restCalls = 0;
  const fetch = async (url: string) => {
    restCalls++;
    const body = url.includes('/v2/stocks/snapshots')
      ? { SPY: { latestTrade: { p: 600, s: 1, t: new Date().toISOString() }, latestQuote: null } }
      : {};
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'x-ratelimit-limit': '10000' },
    });
  };
  const provider = alpacaProvider({
    fetch,
    budget,
    streams,
    fake: { tradingUrl: 'http://localhost:1', dataUrl: 'http://localhost:2' },
  });
  const ctx = {
    credential: { provider: 'alpaca', fields: { keyId: 'KEY1', secretKey: 'S' } },
    now: () => new Date(),
  } as unknown as Parameters<NonNullable<typeof provider.quotes>>[0];
  return { budget, streams, sockets, provider, ctx, restCalls: () => restCalls };
}

const refs = [
  { instrumentId: 'i-spy', symbol: 'SPY' },
  { instrumentId: 'i-qqq', symbol: 'QQQ' },
];

describe('Alpaca streams in the worker', () => {
  it('a key that has not reported a paid limit stays on REST', () => {
    const h = harness();
    expect(h.streams.for('KEY1', 'S')).toBeUndefined();
    h.budget.learnLimit(dataBucket('KEY1'), 200);
    expect(h.streams.for('KEY1', 'S')).toBeUndefined();
  });

  it('opens one stream per paid key and serves live prices from it', async () => {
    const h = harness();
    // First pass: REST answers, and the reply reports the Plus limit.
    await h.provider.quotes!(h.ctx).latestQuotes!(refs);
    expect(h.budget.reportedLimit(dataBucket('KEY1'))).toBe(10_000);
    // Next pass opens the stream.
    await h.provider.quotes!(h.ctx).latestQuotes!(refs);
    expect(h.sockets).toHaveLength(1);
    expect(h.streams.for('KEY1', 'S')).toBe(h.streams.for('KEY1', 'S'));
    const s = h.sockets[0]!;
    s.push({ T: 'success', msg: 'connected' }, { T: 'success', msg: 'authenticated' });
    expect(s.sent.at(-1)).toMatchObject({
      action: 'subscribe',
      trades: ['SPY', 'QQQ'],
      quotes: ['SPY', 'QQQ'],
    });
    s.push({ T: 'subscription', trades: ['SPY', 'QQQ'], quotes: ['SPY', 'QQQ'] });
    await h.provider.quotes!(h.ctx).latestQuotes!(refs); // REST seeds SPY
    const before = h.restCalls();
    s.push({ T: 't', S: 'SPY', p: 601.25, s: 5, t: new Date(Date.now() + 1000).toISOString() });
    const got = await h.provider.quotes!(h.ctx).latestQuote({
      instrumentId: 'i-spy',
      symbol: 'SPY',
    });
    expect(got?.last.toString()).toBe('601.25');
    expect(h.restCalls()).toBe(before);
    h.streams.stop();
  });

  it('background asks never open a stream', async () => {
    const h = harness();
    h.budget.learnLimit(dataBucket('KEY1'), 10_000);
    await h.provider.quotes!({ ...h.ctx, background: true }).latestQuotes!(refs);
    expect(h.sockets).toHaveLength(0);
  });
});

describe('a replaced key lets go of its stream (N826)', () => {
  it('closes the stream of a key no strategy asked with for 5 minutes, then the new key gets one', () => {
    let now = 0;
    const budget = new AlpacaRequestBudget();
    const stopped: string[] = [];
    const streams = new AlpacaStreams({
      budget,
      now: () => now,
      create: (keyId, secretKey) => {
        const s = new AlpacaStockStream({
          keyId,
          secretKey,
          socket: () => new FakeSocket(),
          setTimer: () => undefined,
        });
        const stop = s.stop.bind(s);
        s.stop = () => {
          stopped.push(keyId);
          stop();
        };
        return s;
      },
    });
    for (const k of ['OLDKEY', 'NEWKEY']) budget.learnLimit(dataBucket(k), 10_000);
    const old = streams.for('OLDKEY', 'S');
    expect(old).toBeDefined();
    // The key is replaced in the app: strategies now ask with the new one only.
    now = 60_000;
    streams.for('NEWKEY', 'S');
    now = 4 * 60_000;
    streams.for('NEWKEY', 'S');
    expect(streams.closeIdle()).toEqual([]);
    now = 5 * 60_000 + 1;
    streams.for('NEWKEY', 'S');
    expect(streams.drain().map((d) => d.key)).toEqual(['DKEY', 'WKEY']);
    expect(stopped).toEqual(['OLDKEY']);
    expect(streams.drain().map((d) => d.key)).toEqual(['WKEY']);
    // Asked with again, the old key would open a new stream.
    expect(streams.for('OLDKEY', 'S')).not.toBe(old);
  });
});
