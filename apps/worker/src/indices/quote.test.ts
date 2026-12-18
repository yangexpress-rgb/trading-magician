import { CBOE_QUOTE_URL } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import type { Fetch } from '../cboe';
import { fakeCboeFetch } from '../cboe-fake';
import { companionFetchAnswerer } from '../companion-fetch';
import { indexQuotesReader } from './quote';

/**
 * The ML host's read of the strip's quotes (N795, ADR 0216): the same request
 * the strip sends, at most once a minute, behind the same switch, for a
 * platform admin only.
 */

const setup = (start: string) => {
  let clock = new Date(start);
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let refuse = '';
  const fake = fakeCboeFetch(() => clock);
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    if (refuse && url.endsWith(`${refuse}.json`)) return new Response('challenge', { status: 403 });
    return fake(url, init);
  };
  return {
    calls,
    fetch,
    now: () => clock,
    at: (iso: string) => (clock = new Date(iso)),
    refuse: (id: string) => (refuse = id),
  };
};

describe('index quotes for the ML host', () => {
  it('reads the three quotes as the strip does and says when each value was struck', async () => {
    const t = setup('2026-12-02T21:31:00Z'); // 16:31 New York
    const read = indexQuotesReader({ quotes: true, fetch: t.fetch, now: t.now });
    const answer = await read();
    expect(t.calls.map((c) => c.url)).toEqual(
      ['_SPX', '_NDX', '_VIX'].map((id) => `${CBOE_QUOTE_URL}/${id}.json`),
    );
    expect(t.calls[0]?.headers.referer).toBe('https://www.cboe.com/');
    expect(answer.fetchedAt).toBe('2026-12-02T21:31:00.000Z');
    expect(answer.quotes.map((q) => [q.symbol, q.lastTradeAt, q.error])).toEqual([
      ['SPX', '2026-12-02T21:00:00.000Z', null],
      ['NDX', '2026-12-02T21:00:00.000Z', null],
      ['VIX', '2026-12-02T21:00:00.000Z', null],
    ]);
    expect(answer.quotes.every((q) => (q.last ?? 0) > 0 && (q.prevClose ?? 0) > 0)).toBe(true);
  });

  it('asks Cboe at most once a minute, however often the host asks', async () => {
    const t = setup('2026-12-02T21:31:00Z');
    const read = indexQuotesReader({ quotes: true, fetch: t.fetch, now: t.now });
    const first = await read();
    t.at('2026-12-02T21:31:40Z');
    expect(await read()).toBe(first);
    expect(t.calls).toHaveLength(3);
    t.at('2026-12-02T21:32:05Z');
    expect((await read()).fetchedAt).toBe('2026-12-02T21:32:05.000Z');
    expect(t.calls).toHaveLength(6);
  });

  it('sends nothing with the kill switch, and answers the others when one index is refused', async () => {
    const t = setup('2026-12-02T21:31:00Z');
    await expect(
      indexQuotesReader({ quotes: false, fetch: t.fetch, now: t.now })(),
    ).rejects.toThrow(/INDEX_QUOTES=off/);
    expect(t.calls).toHaveLength(0);
    t.refuse('_NDX');
    const answer = await indexQuotesReader({ quotes: true, fetch: t.fetch, now: t.now })();
    expect(answer.quotes.map((q) => [q.symbol, q.last !== null, q.error])).toEqual([
      ['SPX', true, null],
      ['NDX', false, 'Cboe refused the request (403, its bot check)'],
      ['VIX', true, null],
    ]);
  });

  it('answers only a platform admin', async () => {
    const t = setup('2026-12-02T21:31:00Z');
    const deps = {
      db: {} as never,
      history: () => ({}) as never,
      fundamentals: (async () => ({})) as never,
      members: async () => [],
      patternMembers: async () => ({ members: [], sessionMembers: [], from: '2020-01-01' }),
      indexQuotes: indexQuotesReader({ quotes: true, fetch: t.fetch, now: t.now }),
    };
    const yes = companionFetchAnswerer({ ...deps, isAdmin: async () => true });
    const no = companionFetchAnswerer({ ...deps, isAdmin: async () => false });
    await expect(no('index_quotes', {}, 'u1')).rejects.toThrow(/admin/);
    expect(t.calls).toHaveLength(0);
    await expect(yes('index_quotes', {}, 'u1')).resolves.toMatchObject({
      fetchedAt: '2026-12-02T21:31:00.000Z',
    });
    const without = companionFetchAnswerer({
      ...deps,
      indexQuotes: undefined,
      isAdmin: async () => true,
    });
    await expect(without('index_quotes', {}, 'u1')).rejects.toThrow(/not set up/);
  });
});
