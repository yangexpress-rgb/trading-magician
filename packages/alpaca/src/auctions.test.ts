import type { BarRequest } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { fetchOpeningAuctions, officialOpen } from './auctions';
import { AlpacaClient } from './client';
import {
  AUCTION_OPENS_MISSING_WARNING,
  AUCTION_OPENS_WARNING,
  createAlpacaHistory,
} from './market-data';

/** Back tests open at the official opening auction (N663, ADR 0182). */

const XOM = [
  { c: 'O', p: 118.54, s: 124, x: 'T' },
  { c: 'Q', p: 118.54, s: 124, x: 'T' },
  { c: 'Q', p: 118.95, s: 2, x: 'P' },
  { c: 'O', p: 118.89, s: 181275, x: 'N' },
  { c: 'Q', p: 118.89, s: 181275, x: 'N' },
];

const bar = (t: string, o: number, h: number, l: number, c: number) => ({
  t,
  o,
  h,
  l,
  c,
  v: 1000,
  n: 10,
  vw: c,
});

/** Split 2-for-1 after the test days: adjusted prices are half the raw ones. */
const DAILY = {
  all: [bar('2026-12-07T05:00:00Z', 50, 52, 49, 51), bar('2026-12-08T05:00:00Z', 51, 53, 50, 52)],
  raw: [
    bar('2026-12-07T05:00:00Z', 100, 104, 98, 102),
    bar('2026-12-08T05:00:00Z', 102, 106, 100, 104),
  ],
};
const FIVE = {
  // Under $10 Alpaca's adjusted prices have three decimals (N843).
  all: [bar('2026-12-07T14:35:00Z', 6.061, 6.123, 5.951, 6.289)],
  raw: [
    bar('2026-12-07T14:30:00Z', 100, 101, 99, 100.5),
    bar('2026-12-07T14:35:00Z', 100.5, 102, 100, 101),
  ],
};

/** Half hours of Dec 7 (New York is UTC-5): 9:00 pre-market, 9:30, 10:00, 10:30, 16:00 after hours. */
const HALVES = [
  { ...bar('2026-12-07T14:00:00Z', 90, 120, 80, 95), v: 7_000 },
  { ...bar('2026-12-07T14:30:00Z', 100, 104, 98, 101), v: 3_000 },
  { ...bar('2026-12-07T15:00:00Z', 101, 103, 99, 102), v: 2_000 },
  { ...bar('2026-12-07T15:30:00Z', 102, 107, 101, 105), v: 1_500 },
  { ...bar('2026-12-07T21:00:00Z', 105, 130, 70, 110), v: 9_000 },
];

function setup(opts: { auctions?: 'ok' | 'refused'; halves?: typeof HALVES } = {}) {
  const asked: { path: string; q: URLSearchParams }[] = [];
  const fetch = async (url: string) => {
    const u = new URL(url);
    asked.push({ path: u.pathname, q: u.searchParams });
    if (u.pathname === '/v2/stocks/auctions') {
      if (opts.auctions === 'refused')
        return new Response('{"message":"forbidden"}', { status: 403 });
      return Response.json({
        auctions: {
          SYM: [
            {
              d: '2026-12-07',
              o: [
                { c: 'O', p: 99, s: 10, x: 'T' },
                { c: 'Q', p: 106, s: 50_000, x: 'N' },
              ],
            },
            { d: '2026-12-08', o: [] },
          ],
        },
        next_page_token: null,
      });
    }
    const adj = u.searchParams.get('adjustment') ?? 'raw';
    const tf = u.searchParams.get('timeframe');
    if (tf === '30Min')
      return Response.json({ bars: { SYM: opts.halves ?? HALVES }, next_page_token: null });
    const list = tf === '1Day' ? DAILY[adj as 'all' | 'raw'] : FIVE[adj as 'all' | 'raw'];
    return Response.json({ bars: { SYM: list }, next_page_token: null });
  };
  const client = new AlpacaClient({
    credentials: { keyId: 'KEYKEYKEY', secretKey: 'SECRETSECRET' },
    fetch,
    tradingUrl: 'http://localhost:1',
    dataUrl: 'http://localhost:2',
    allowLocal: true,
  });
  const history = createAlpacaHistory(client, {
    now: () => new Date('2026-12-10T00:00:00Z'),
    openingAuctions: true,
  });
  return { asked, history, client };
}

const req = (over: Partial<BarRequest> = {}): BarRequest => ({
  instrumentId: 'i-1',
  assetClass: 'stock',
  symbol: 'SYM',
  interval: '1d',
  adjustment: 'split_and_dividend',
  session: 'regular',
  from: '2026-12-07',
  to: '2026-12-08',
  ...over,
});

describe('official opening auction', () => {
  it("takes the listing exchange's print, the largest O or Q", () => {
    expect(officialOpen(XOM)).toBe(118.89);
    expect(officialOpen([{ c: '6', p: 10, s: 1000 }])).toBeUndefined();
    expect(officialOpen([])).toBeUndefined();
  });

  it('reads every page, by symbol and date', async () => {
    const pages = [
      { auctions: { A: [{ d: '2026-12-07', o: XOM }] }, next_page_token: 'n' },
      {
        auctions: { B: [{ d: '2026-12-07', o: [{ c: 'O', p: 5, s: 9 }] }] },
        next_page_token: null,
      },
    ];
    const asked: Record<string, unknown>[] = [];
    const got = await fetchOpeningAuctions(
      {
        data: async <T>(_p: string, q: object = {}) => {
          asked.push(q as Record<string, unknown>);
          return pages[asked.length - 1] as T;
        },
      },
      ['A', 'B'],
      '2026-12-07',
      '2026-12-07',
    );
    expect(asked[1]!.page_token).toBe('n');
    expect(asked[0]).toMatchObject({ feed: 'sip', start: '2026-12-07', end: '2026-12-07' });
    expect(got.get('A')?.get('2026-12-07')).toBe(118.89);
    expect(got.get('B')?.get('2026-12-07')).toBe(5);
  });
});

describe('back test bars open at the auction', () => {
  it('replaces the daily open with the auction, adjusted like the bars', async () => {
    const { history, asked } = setup();
    const s = await history.getBars(req());
    expect(s.bars.map((b) => [b.open.toNumber(), b.high.toNumber(), b.low.toNumber()])).toEqual([
      [53, 53, 49], // 106 raw x 0.5; the high rises to the open
      [51, 53, 50], // no auction print: the first trade stays
    ]);
    expect(s.warnings).toContain(AUCTION_OPENS_WARNING);
    expect(asked.map((a) => `${a.path}:${a.q.get('adjustment') ?? ''}`)).toEqual([
      '/v2/stocks/bars:all',
      '/v2/stocks/auctions:',
      '/v2/stocks/bars:raw',
    ]);
  });

  it('uses the auction as is for unadjusted bars and changes the data version', async () => {
    const { history, asked } = setup();
    const s = await history.getBars(req({ adjustment: 'none' }));
    expect(s.bars[0]!.open.toNumber()).toBe(106);
    expect(asked.filter((a) => a.path === '/v2/stocks/bars')).toHaveLength(1);
    const plain = await createAlpacaHistory(setup().client, {
      now: () => new Date('2026-12-10T00:00:00Z'),
    }).getBars(req({ adjustment: 'none' }));
    expect(plain.bars[0]!.open.toNumber()).toBe(100);
    expect(plain.warnings).not.toContain(AUCTION_OPENS_WARNING);
    expect(plain.dataVersion).not.toBe(s.dataVersion);
  });

  it("replaces only the first 5-minute bar's open", async () => {
    const { history } = setup();
    const [s] = await history.getBarsMany!([
      req({ interval: '5m', adjustment: 'none', to: '2026-12-07' }),
    ]);
    expect(s).not.toBeInstanceOf(Error);
    const bars = (s as Exclude<typeof s, Error | undefined>).bars;
    expect(bars.map((b) => b.open.toNumber())).toEqual([106, 100.5]);
  });

  it('takes adjusted 5-minute prices exactly as Alpaca gives them (N843)', async () => {
    const { history } = setup();
    const s = await history.getBars(req({ interval: '5m', to: '2026-12-07' }));
    const [b] = s.bars;
    expect([b!.open, b!.high, b!.low, b!.close].map((p) => p.toNumber())).toEqual([
      6.061, 6.123, 5.951, 6.289,
    ]);
  });

  it('keeps first-trade opens and says so when auctions are refused', async () => {
    const { history } = setup({ auctions: 'refused' });
    const s = await history.getBars(req());
    expect(s.bars[0]!.open.toNumber()).toBe(50);
    expect(s.warnings).toContain(AUCTION_OPENS_MISSING_WARNING);
  });

  it('joins hourly bars from half hours, with nothing traded before 9:30 (N847)', async () => {
    const { history, asked } = setup();
    const s = await history.getBars(req({ interval: '1h', adjustment: 'none', to: '2026-12-07' }));
    expect(asked[0]!.q.get('timeframe')).toBe('30Min');
    expect(
      s.bars.map((b) => [
        b.start.slice(11, 16),
        b.end.slice(11, 16),
        ...[b.open, b.high, b.low, b.close, b.volume].map((x) => x.toNumber()),
      ]),
    ).toEqual([
      // The official open (106) replaces the 9:30 trade; the pre-market 120 and 80 are not in it.
      ['14:30', '15:00', 106, 106, 98, 101, 3_000],
      ['15:00', '16:00', 101, 107, 99, 105, 3_500],
    ]);
  });

  it('opens an hourly day without an auction price at the first trade from 9:30 (N847)', async () => {
    const { history } = setup({ auctions: 'refused' });
    const [s] = await history.getBarsMany!([
      req({ interval: '1h', adjustment: 'none', to: '2026-12-07' }),
    ]);
    const [first] = (s as Exclude<typeof s, Error | undefined>).bars;
    expect([first!.open, first!.high, first!.low].map((x) => x.toNumber())).toEqual([100, 104, 98]);
  });

  it('gives no first hourly bar when nothing traded from 9:30 to 10:00 (N847)', async () => {
    const { history } = setup({ halves: HALVES.filter((_, i) => i !== 1) });
    const s = await history.getBars(req({ interval: '1h', adjustment: 'none', to: '2026-12-07' }));
    expect(s.bars.map((b) => b.start.slice(11, 16))).toEqual(['15:00']);
    expect(s.bars[0]!.open.toNumber()).toBe(101);
  });

  it('says how many half hours a joined bar lacks, and nothing on a whole bar (N1002)', async () => {
    const hourly = req({ interval: '1h', adjustment: 'none', to: '2026-12-07' });
    const whole = await setup().history.getBars(hourly);
    expect(whole.bars.some((b) => 'partsMissing' in b)).toBe(false);
    // Nothing traded 10:30-11:00: the 10:00 hour keeps its slot's times and says one part is missing.
    const noSecond = await setup({ halves: HALVES.filter((_, i) => i !== 3) }).history.getBars(
      hourly,
    );
    expect(
      noSecond.bars.map((b) => [b.start.slice(11, 16), b.end.slice(11, 16), b.partsMissing]),
    ).toEqual([
      ['14:30', '15:00', undefined],
      ['15:00', '16:00', 1],
    ]);
    // Nothing traded 10:00-10:30: the same, from the second half alone.
    const noFirst = await setup({ halves: HALVES.filter((_, i) => i !== 2) }).history.getBars(
      hourly,
    );
    expect(
      noFirst.bars.map((b) => [b.start.slice(11, 16), b.end.slice(11, 16), b.partsMissing]),
    ).toEqual([
      ['14:30', '15:00', undefined],
      ['15:00', '16:00', 1],
    ]);
    // A 4-hour bar 9:30-13:00 holds 7 half hours; these bars have 3 of them.
    const four = await setup().history.getBars(
      req({ interval: '4h', adjustment: 'none', to: '2026-12-07' }),
    );
    expect(four.bars[0]).toMatchObject({ start: '2026-12-07T14:30:00.000Z', partsMissing: 4 });
  });

  it('counts distinct half hours: a repeated 10:00 bar does not hide a missing 10:30 (N1002)', async () => {
    const hourly = req({ interval: '1h', adjustment: 'none', to: '2026-12-07' });
    // 9:30, 10:00, 10:00 again, and no 10:30: the 10:00 hour still lacks one part.
    const repeated = [HALVES[0]!, HALVES[1]!, HALVES[2]!, { ...HALVES[2]! }, HALVES[4]!];
    const s = await setup({ halves: repeated }).history.getBars(hourly);
    expect(s.bars.map((b) => [b.start.slice(11, 16), b.end.slice(11, 16), b.partsMissing])).toEqual(
      [
        ['14:30', '15:00', undefined],
        ['15:00', '16:00', 1],
      ],
    );
  });

  it('counts the 9:30 half hour as whole, and early closes by their own close (N1002)', async () => {
    // Friday 27 Nov 2026 closes at 13:00 New York (18:00 UTC): hours 9:30, 10, 11, 12.
    const halfDay = Array.from({ length: 7 }, (_, i) => ({
      ...bar(
        new Date(Date.parse('2026-11-27T14:30:00Z') + i * 1_800_000)
          .toISOString()
          .replace('.000', ''),
        100,
        101,
        99,
        100,
      ),
      v: 1_000,
    }));
    const hourly = req({
      interval: '1h',
      adjustment: 'none',
      from: '2026-11-27',
      to: '2026-11-27',
    });
    const whole = await setup({ halves: halfDay }).history.getBars(hourly);
    expect(
      whole.bars.map((b) => [b.start.slice(11, 16), b.end.slice(11, 16), b.partsMissing]),
    ).toEqual([
      ['14:30', '15:00', undefined],
      ['15:00', '16:00', undefined],
      ['16:00', '17:00', undefined],
      ['17:00', '18:00', undefined],
    ]);
    // The last half hour before the early close missing: the 12:00 hour lacks one part.
    const short = await setup({ halves: halfDay.slice(0, 6) }).history.getBars(hourly);
    expect(short.bars.at(-1)).toMatchObject({ start: '2026-11-27T17:00:00.000Z', partsMissing: 1 });
    // The day's one 4-hour bar, 9:30-13:00, holds all seven half hours.
    const four = await setup({ halves: halfDay }).history.getBars(
      req({ interval: '4h', adjustment: 'none', from: '2026-11-27', to: '2026-11-27' }),
    );
    expect(four.bars).toHaveLength(1);
    expect(four.bars[0]).toMatchObject({
      start: '2026-11-27T14:30:00.000Z',
      end: '2026-11-27T18:00:00.000Z',
    });
    expect('partsMissing' in four.bars[0]!).toBe(false);
  });

  it('refuses a request whose pages never end instead of leaving bars out (N847)', async () => {
    let pages = 0;
    const history = createAlpacaHistory({
      data: async () => {
        pages += 1;
        return { bars: { SYM: [] }, next_page_token: 'more' };
      },
    } as unknown as AlpacaClient);
    await expect(history.getBars(req())).rejects.toThrow(/more bars than one request may read/);
    expect(pages).toBe(1000);
  });
});
