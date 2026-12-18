import { describe, expect, it, vi } from 'vitest';
import { companionFetchAnswerer } from './companion-fetch';
import { FETCH_REQUESTS } from '@tm/db';
import { fetchLabSymbolBars, labBarsSpan } from './trackb-sip';

const req = {
  symbols: ['TWTR', 'CELG', 'NOPE'],
  start: '2016-01-04',
  end: '2022-12-31',
  adjustment: 'all' as const,
};

describe('Pattern Lab bars by ticker (N745)', () => {
  it('follows the pages and returns every asked symbol, empty when Alpaca has none', async () => {
    const data = vi
      .fn()
      .mockResolvedValueOnce({
        bars: { TWTR: [{ c: 1 }], CELG: [{ c: 2 }] },
        next_page_token: 'n1',
      })
      .mockResolvedValueOnce({ bars: { CELG: [{ c: 3 }] }, next_page_token: null });
    const out = await fetchLabSymbolBars({ data } as never, req);
    expect(data).toHaveBeenCalledTimes(2);
    expect(data.mock.calls[0]?.[1]).toMatchObject({
      symbols: 'TWTR,CELG,NOPE',
      timeframe: '1Day',
      start: '2016-01-04T00:00:00Z',
      end: '2022-12-31T23:59:59Z',
      adjustment: 'all',
      feed: 'sip',
    });
    expect(data.mock.calls[1]?.[1]).toMatchObject({ page_token: 'n1' });
    expect(out.bars).toEqual({ TWTR: '[{"c":1}]', CELG: '[{"c":2},{"c":3}]', NOPE: '[]' });
  });

  it('answers only a platform admin', async () => {
    const labSymbolBars = vi.fn().mockResolvedValue({ bars: {} });
    const deps = {
      db: {} as never,
      history: () => ({}) as never,
      fundamentals: (async () => ({})) as never,
      members: async () => [],
      patternMembers: async () => ({ members: [], sessionMembers: [], from: '2020-01-01' }),
      labSymbolBars,
    };
    const yes = companionFetchAnswerer({ ...deps, isAdmin: async () => true });
    const no = companionFetchAnswerer({ ...deps, isAdmin: async () => false });
    await expect(no('lab_symbol_bars', req, 'u1')).rejects.toThrow(/admin/);
    await expect(yes('lab_symbol_bars', req, 'u1')).resolves.toEqual({ bars: {} });
    expect(labSymbolBars).toHaveBeenCalledTimes(1);
  });

  it('asks for minute bars within one New York day and window (index outlook §5)', async () => {
    const pre = {
      symbols: ['AAPL', 'MSFT'],
      start: '2016-01-04',
      end: '2016-01-04',
      adjustment: 'raw' as const,
      timeframe: '5Min' as const,
      from: '04:00',
      to: '09:05',
    };
    // January: New York is UTC-5. The 09:00 bar (ends 09:05) is the last one asked for.
    expect(labBarsSpan(pre)).toEqual({
      start: '2016-01-04T09:00:00Z',
      end: '2016-01-04T14:04:59Z',
    });
    // July: UTC-4.
    expect(labBarsSpan({ ...pre, start: '2024-07-01', end: '2024-07-01' })).toEqual({
      start: '2024-07-01T08:00:00Z',
      end: '2024-07-01T13:04:59Z',
    });
    const data = vi.fn().mockResolvedValue({ bars: { AAPL: [{ c: 1 }] }, next_page_token: null });
    await fetchLabSymbolBars({ data } as never, pre);
    expect(data.mock.calls[0]?.[1]).toMatchObject({
      timeframe: '5Min',
      feed: 'sip',
      adjustment: 'raw',
    });
  });

  it('checks intraday requests: one day, a window, at most 100 symbols; daily stays at 10', () => {
    const parse = (r: object) => FETCH_REQUESTS.lab_symbol_bars.safeParse(r).success;
    const base = { start: '2020-03-02', end: '2020-03-02', adjustment: 'raw' };
    const many = (n: number) => Array.from({ length: n }, (_, i) => `S${i}`);
    expect(
      parse({ ...base, symbols: many(100), timeframe: '5Min', from: '04:00', to: '09:05' }),
    ).toBe(true);
    expect(
      parse({ ...base, symbols: many(101), timeframe: '5Min', from: '04:00', to: '09:05' }),
    ).toBe(false);
    expect(parse({ ...base, symbols: many(11) })).toBe(false);
    expect(parse({ ...base, symbols: many(10) })).toBe(true);
    expect(
      parse({
        ...base,
        end: '2020-03-03',
        symbols: ['A'],
        timeframe: '1Min',
        from: '04:00',
        to: '09:05',
      }),
    ).toBe(false);
    expect(parse({ ...base, symbols: ['A'], timeframe: '5Min' })).toBe(false);
    expect(parse({ ...base, symbols: ['A'], timeframe: '5Min', from: '09:05', to: '04:00' })).toBe(
      false,
    );
    expect(parse({ ...base, symbols: ['A'], timeframe: '5Min', from: '03:00', to: '09:05' })).toBe(
      false,
    );
    expect(parse({ ...base, symbols: ['A'], from: '04:00', to: '09:05' })).toBe(false);
  });
});
