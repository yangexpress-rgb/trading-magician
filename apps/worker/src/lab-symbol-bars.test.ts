import { describe, expect, it, vi } from 'vitest';
import { companionFetchAnswerer } from './companion-fetch';
import { fetchLabSymbolBars } from './trackb-sip';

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
});
