import { describe, expect, it, vi } from 'vitest';
import { companionFetchAnswerer } from './companion-fetch';
import { fetchSipPage } from './trackb-sip';

const req = {
  symbol: 'SPY' as const,
  stream: 'quotes' as const,
  start: '2026-12-02T05:00:00Z',
  end: '2026-12-02T13:59:59.999999999Z',
};

describe('Track B SIP pages (N559)', () => {
  it('asks Alpaca for the SIP feed and passes the rows on as delivered', async () => {
    const data = vi.fn().mockResolvedValue({
      quotes: [{ t: '2026-12-02T09:00:00.1Z', bp: 1 }],
      next_page_token: 'abc',
    });
    const out = await fetchSipPage({ data } as never, { ...req, pageToken: 'p1' });
    expect(data).toHaveBeenCalledWith('/v2/stocks/SPY/quotes', {
      start: req.start,
      end: req.end,
      feed: 'sip',
      limit: 10_000,
      sort: 'asc',
      page_token: 'p1',
    });
    expect(out).toEqual({ rows: '[{"t":"2026-12-02T09:00:00.1Z","bp":1}]', next: 'abc' });
  });

  it('reads the daily bar raw, from the SIP feed', async () => {
    const data = vi.fn().mockResolvedValue({ bars: { SPY: [{ v: 5 }] } });
    const out = await fetchSipPage({ data } as never, { ...req, stream: 'bars' });
    expect(data.mock.calls[0]?.[1]).toMatchObject({
      feed: 'sip',
      adjustment: 'raw',
      timeframe: '1Day',
    });
    expect(out).toEqual({ rows: '[{"v":5}]', next: null });
  });

  it('answers only a platform admin', async () => {
    const sip = vi.fn().mockResolvedValue({ rows: '[]', next: null });
    const deps = {
      db: {} as never,
      history: () => ({}) as never,
      fundamentals: (async () => ({})) as never,
      members: async () => [],
      patternMembers: async () => ({ members: [], sessionMembers: [], from: '2020-01-01' }),
      sip,
    };
    const yes = companionFetchAnswerer({ ...deps, isAdmin: async () => true });
    const no = companionFetchAnswerer({ ...deps, isAdmin: async () => false });
    await expect(no('trackb_sip', req, 'u1')).rejects.toThrow(/admin/);
    await expect(yes('trackb_sip', req, 'u1')).resolves.toEqual({ rows: '[]', next: null });
    expect(sip).toHaveBeenCalledTimes(1);
  });
});
