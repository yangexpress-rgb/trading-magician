import { describe, expect, it } from 'vitest';
import { createAlpacaVendor, dateRanges, toVendorAction } from './alpaca';
import { TokenBucket, type Clock } from './rate-limit';
import { WindowGuard } from './windows';

const clock = (start: number) => {
  const c = { t: start, now: () => c.t, sleep: async (ms: number) => void (c.t += ms) };
  return c as Clock & { t: number };
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

function vendor(
  fetch: (url: string) => Response | Promise<Response>,
  start = Date.parse('2026-12-22T23:00:00Z'),
) {
  const c = clock(start);
  const calls: { url: URL; at: number; headers: Headers }[] = [];
  const v = createAlpacaVendor({
    credentials: { keyId: 'AKTESTKEYID', secretKey: 'secret-never-printed' },
    bucket: new TokenBucket(1_000, 5, c),
    guard: new WindowGuard(c),
    clock: c,
    dataUrl: 'http://localhost:9',
    tradingUrl: 'http://localhost:8',
    fetch: async (url, init) => {
      calls.push({ url: new URL(url), at: c.t, headers: new Headers(init.headers) });
      return fetch(url);
    },
  });
  return { v, c, calls };
}

describe('Alpaca adapter', () => {
  it('asks for raw SIP daily bars one symbol a request, as back tests do, and follows pages', async () => {
    const symbols = ['DD', 'DOW', 'KO'];
    const { v, calls } = vendor((url) => {
      const u = new URL(url);
      const asked = u.searchParams.get('symbols')!;
      if (!u.searchParams.get('page_token'))
        return json({
          bars: {
            [asked]: [{ t: '2024-06-07T04:00:00Z', o: 1, h: 1, l: 1, c: 1, v: 1, n: 1, vw: 1 }],
          },
          next_page_token: 'p2',
        });
      return json({
        bars: {
          [asked]: [{ t: '2024-06-10T04:00:00Z', o: 2, h: 2, l: 2, c: 2, v: 2, n: 2, vw: 2 }],
        },
        next_page_token: null,
      });
    });
    const r = await v.dailyBars(symbols, '2024-06-07', '2024-06-10', 'raw');
    expect(r.requests).toBe(6);
    expect(calls).toHaveLength(6);
    expect(calls.map((c) => c.url.searchParams.get('symbols'))).toEqual([
      'DD',
      'DD',
      'DOW',
      'DOW',
      'KO',
      'KO',
    ]);
    const q = calls[0]!.url.searchParams;
    expect(q.get('adjustment')).toBe('raw');
    expect(q.get('feed')).toBe('sip');
    expect(q.get('timeframe')).toBe('1Day');
    expect(q.get('end')).toBe('2024-06-12T00:00:00.000Z');
    for (const s of symbols) expect(r.data.get(s)!.map((b) => b.c)).toEqual([1, 2]);
    // A ticker's company is Alpaca's to choose, unless a day is given (N877).
    expect(q.has('asof')).toBe(false);
    await v.dailyBars(['DD'], '2017-06-07', '2017-06-08', 'raw', '2017-08-31');
    expect(calls[6]!.url.searchParams.get('asof')).toBe('2017-08-31');
    // The key goes in headers only, never the URL.
    expect(calls.every((c) => !c.url.toString().includes('secret'))).toBe(true);
    expect(calls[0]!.headers.get('APCA-API-SECRET-KEY')).toBe('secret-never-printed');
  });

  it('waits out an outlook window before any request', async () => {
    // 2026-12-22 21:10 New York is inside the evening window (21:00–21:50).
    const start = Date.parse('2026-12-23T02:10:00Z');
    const { v, calls } = vendor(() => json({ bars: {}, next_page_token: null }), start);
    await v.dailyBars(['SPY'], '2026-12-22', '2026-12-22', 'raw');
    expect(calls[0]!.at).toBeGreaterThanOrEqual(Date.parse('2026-12-23T02:50:00Z'));
  });

  it('holds and retries after a 429', async () => {
    let n = 0;
    const { v, calls } = vendor(() =>
      ++n === 1
        ? json({ message: 'too many' }, 429, { 'retry-after': '3' })
        : json({ bars: { SPY: [] }, next_page_token: null }),
    );
    const r = await v.dailyBars(['SPY'], '2026-12-22', '2026-12-22', 'raw');
    expect(r.requests).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(3_250);
  });

  it('reads corporate actions in 90-day ranges of 50 symbols, every kind', async () => {
    const { v, calls } = vendor((url) => {
      const u = new URL(url);
      return u.searchParams.get('start') === '2024-04-26'
        ? json({
            corporate_actions: {
              forward_splits: [
                {
                  id: 'a1',
                  symbol: 'NVDA',
                  old_rate: 1,
                  new_rate: 10,
                  ex_date: '2024-06-10',
                  process_date: '2024-06-10',
                },
              ],
              cash_dividends: [
                {
                  id: 'a2',
                  symbol: 'KO',
                  rate: 0.485,
                  ex_date: '2024-06-14',
                  record_date: '2024-06-14',
                  payable_date: '2024-07-01',
                },
              ],
            },
            next_page_token: null,
          })
        : json({ corporate_actions: {}, next_page_token: null });
    });
    const r = await v.corporateActions(['NVDA', 'KO'], '2024-01-27', '2024-07-31');
    expect(calls.map((c) => c.url.searchParams.get('start'))).toEqual([
      '2024-01-27',
      '2024-04-26',
      '2024-07-25',
    ]);
    expect(calls[0]!.url.searchParams.get('types')).toContain('cash_dividend');
    expect(calls[0]!.url.searchParams.get('types')).toContain('spin_off');
    expect(
      r.data.map((a) => [a.kind, a.symbol, a.exDate, a.oldRate, a.newRate, a.cashRate]),
    ).toEqual([
      ['forward_split', 'NVDA', '2024-06-10', '1', '10', null],
      ['cash_dividend', 'KO', '2024-06-14', null, null, '0.485'],
    ]);
  });

  it('check-key reports SIP or not without the key', async () => {
    const ok = vendor(() => json({ bars: { SPY: [{ t: 'x' }] } }));
    expect(await ok.v.checkFeed()).toEqual({
      ok: true,
      detail: 'SIP data comes back for this key.',
    });
    expect(ok.calls).toHaveLength(1);
    const no = vendor(() =>
      json({ message: 'subscription does not permit querying recent SIP data' }, 403),
    );
    expect((await no.v.checkFeed()).ok).toBe(false);
    const bad = vendor(() => json({ message: 'unauthorized' }, 401));
    expect(await bad.v.checkFeed()).toEqual({ ok: false, detail: 'Alpaca refused the key.' });
  });
});

describe('actions and ranges', () => {
  it('maps spin-offs, renames and mergers', () => {
    expect(
      toVendorAction('spin_off', {
        id: 's',
        source_symbol: 'MMM',
        source_rate: 4,
        new_symbol: 'SOLV',
        new_rate: 1,
        ex_date: '2024-04-01',
      }),
    ).toMatchObject({
      symbol: 'MMM',
      otherSymbol: 'SOLV',
      oldRate: '4',
      newRate: '1',
      exDate: '2024-04-01',
    });
    expect(
      toVendorAction('name_change', {
        id: 'n',
        old_symbol: 'FB',
        new_symbol: 'META',
        process_date: '2022-06-09',
      }),
    ).toMatchObject({ symbol: 'FB', otherSymbol: 'META', exDate: '2022-06-09' });
    expect(
      toVendorAction('cash_merger', {
        id: 'm',
        acquiree_symbol: 'ATVI',
        acquirer_symbol: 'MSFT',
        rate: 95,
      }),
    ).toMatchObject({
      symbol: 'ATVI',
      cashRate: '95',
    });
    expect(toVendorAction('cash_dividend', { symbol: 'KO', rate: 1 })).toBeUndefined();
  });

  it('splits date ranges', () => {
    expect(dateRanges('2024-01-01', '2024-01-10', 4)).toEqual([
      ['2024-01-01', '2024-01-04'],
      ['2024-01-05', '2024-01-08'],
      ['2024-01-09', '2024-01-10'],
    ]);
  });
});
