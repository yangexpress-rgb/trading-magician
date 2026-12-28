import { addDays, tradingDays, type PriceSource } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { asAlpacaRounds } from './price-adjustment';
import { sourcedData, type DataCall } from './price-sources';

/**
 * A small Alpaca: tickers with companies by day. Like the real one it answers a ticker with the
 * company that had it on `asof`, and multiplies adjusted bars by what later owners did as well.
 */
interface Company {
  ticker: string;
  from: string;
  to: string;
  price: number;
  /** Own dividends: earlier days are multiplied by the factor, in fully adjusted bars. */
  dividends?: [string, number][];
  /** What the ticker's later owner multiplies every adjusted price by. */
  foreign?: number;
}

const COMPANIES: Company[] = [
  { ticker: 'AAA', from: '2016-01-04', to: '2017-08-31', price: 60, foreign: 1000 },
  { ticker: 'AAA', from: '2020-01-02', to: '2024-12-31', price: 5 },
  {
    ticker: 'OLD',
    from: '2016-01-04',
    to: '2021-10-01',
    price: 20,
    dividends: [['2021-03-01', 0.98]],
    foreign: 2,
  },
  { ticker: 'OLD', from: '2023-01-03', to: '2024-12-31', price: 3 },
  {
    ticker: 'NEW',
    from: '2021-10-04',
    to: '2024-12-31',
    price: 21,
    dividends: [
      ['2022-03-01', 0.97],
      ['2023-03-01', 0.96],
    ],
  },
  { ticker: 'NEW', from: '2016-01-04', to: '2021-10-01', price: 99, dividends: [] },
  { ticker: 'SPY', from: '2016-01-04', to: '2024-12-31', price: 400 },
  {
    ticker: 'TWO',
    from: '2016-01-04',
    to: '2024-12-31',
    price: 50,
    // 6% paid once and taken off twice, and an ordinary payment later.
    dividends: [
      ['2020-03-02', 0.94 * 0.94],
      ['2022-03-01', 0.99],
    ],
  },
];
const SOURCES: PriceSource[] = [
  {
    symbol: 'AAA.2017',
    name: 'Old A',
    segments: [{ ticker: 'AAA', asOf: '2017-08-31' }],
    last: '2017-08-31',
    note: '',
  },
  {
    symbol: 'NEW',
    name: 'New',
    segments: [{ ticker: 'OLD', asOf: '2021-10-01', until: '2021-10-04' }, { ticker: 'NEW' }],
    note: '',
  },
  {
    symbol: 'PAID',
    name: 'New, with a payment on the day of the join',
    segments: [
      { ticker: 'OLD', asOf: '2021-10-01', until: '2021-10-04', worth: 2 },
      { ticker: 'NEW' },
    ],
    note: '',
  },
  {
    symbol: 'PART',
    name: 'New, with shares worth a quarter of the last price given at the join',
    segments: [
      { ticker: 'OLD', asOf: '2021-10-01', until: '2021-10-04', part: 0.25 },
      { ticker: 'NEW' },
    ],
    note: '',
  },
  {
    symbol: 'THIRD',
    name: 'New, one share for three',
    segments: [
      { ticker: 'OLD', asOf: '2021-10-01', until: '2021-10-04', shares: 1 / 3 },
      { ticker: 'NEW' },
    ],
    note: '',
  },
  {
    symbol: 'AAA',
    name: 'New A, on a ticker another company had',
    first: '2020-01-02',
    segments: [{ ticker: 'AAA' }],
    note: '',
  },
];
const sourceOf = (s: string) => SOURCES.find((x) => x.symbol === s);

/** Prices that move from day to day, so that a constant can be read from them. */
const rawOf = (c: Company, day: string) => {
  const n = Date.parse(day) / 86_400_000;
  const base = c.price * (1 + 0.1 * Math.sin(n / 9)) + (n % 7) * 0.01;
  // A high can have more decimals than a cent.
  return [base, base * 1.01, base * 0.99, base * 1.003].map((x, i) =>
    Number(x.toFixed(i === 1 ? 4 : 2)),
  );
};

function fake() {
  const asked: Record<string, unknown>[] = [];
  const ask: DataCall = async <T>(path: string, query: Record<string, unknown> = {}) => {
    asked.push({ path, ...query });
    const asOf = (query.asof as string | undefined) ?? '2024-12-31';
    const out: Record<string, unknown[]> = {};
    for (const ticker of String(query.symbols).split(',')) {
      // Without a day, another company's older days come along, as Contura's did under CTRA.
      const mine = COMPANIES.filter(
        (c) => c.ticker === ticker && (query.asof ? c.from <= asOf && c.to >= asOf : true),
      );
      const rows = mine.flatMap((c) =>
        tradingDays(c.from, c.to)
          .filter(
            (d) => d >= String(query.start).slice(0, 10) && d <= String(query.end).slice(0, 10),
          )
          .map((d) => {
            if (path.endsWith('auctions')) return { d, o: [{ c: 'O', p: rawOf(c, d)[0], s: 10 }] };
            const own = (c.dividends ?? []).reduce((f, [ex, x]) => (d < ex ? f * x : f), 1);
            const adjusted = query.adjustment !== 'raw';
            const times = adjusted ? (c.foreign ?? 1) * (query.adjustment === 'all' ? own : 1) : 1;
            const [o, h, l, cl] = rawOf(c, d).map((x) =>
              adjusted && times !== 1 ? asAlpacaRounds(x * times) : x,
            );
            const t = `${d}T05:00:00Z`;
            return { t, o, h, l, c: cl, v: 1000, n: 5, vw: o };
          }),
      );
      if (rows.length) out[ticker] = rows.sort((a, b) => ((a.t ?? a.d)! < (b.t ?? b.d)! ? -1 : 1));
    }
    const key = path.endsWith('auctions') ? 'auctions' : 'bars';
    return { [key]: out, next_page_token: null } as T;
  };
  return { ask, asked };
}

interface Bars {
  bars: Record<string, { t: string; o: number; c: number; v: number }[]>;
}
const daily = (symbols: string, adjustment: string, from: string, to: string) => ({
  symbols,
  timeframe: '1Day',
  start: `${from}T00:00:00Z`,
  end: `${addDays(to, 1)}T00:00:00Z`,
  adjustment,
  feed: 'sip',
  limit: 10_000,
  sort: 'asc',
});

describe('each company under its own symbol (N880)', () => {
  it('gives the company that had the ticker, with its own adjustment alone', async () => {
    const { ask } = fake();
    const get = sourcedData(ask, sourceOf);
    const from = '2016-01-04';
    const raw = await get<Bars>('/v2/stocks/bars', daily('AAA.2017', 'raw', from, '2024-12-31'));
    const all = await get<Bars>('/v2/stocks/bars', daily('AAA.2017', 'all', from, '2024-12-31'));
    const days = tradingDays(from, '2017-08-31');
    expect(raw.bars['AAA.2017']!.map((b) => b.t.slice(0, 10))).toEqual(days);
    expect(raw.bars['AAA.2017']![0]!.c).toBeGreaterThan(50);
    // The later owner's factor of 1,000 is gone: a company without events is not adjusted at all.
    expect(all.bars['AAA.2017']).toEqual(raw.bars['AAA.2017']);
  });

  it('asks nothing for days after the company ended', async () => {
    const { ask, asked } = fake();
    const got = await sourcedData(ask, sourceOf)<Bars>(
      '/v2/stocks/bars',
      daily('AAA.2017', 'all', '2020-01-02', '2024-12-31'),
    );
    expect(got).toEqual({ bars: {}, next_page_token: null });
    expect(asked).toEqual([]);
  });

  it('joins a company across its two tickers, adjusted as one series', async () => {
    const { ask } = fake();
    const get = sourcedData(ask, sourceOf);
    const from = '2020-01-02';
    const raw = (await get<Bars>('/v2/stocks/bars', daily('NEW', 'raw', from, '2024-06-28'))).bars
      .NEW!;
    const all = (await get<Bars>('/v2/stocks/bars', daily('NEW', 'all', from, '2024-06-28'))).bars
      .NEW!;
    expect(raw.map((b) => b.t.slice(0, 10))).toEqual(tradingDays(from, '2024-06-28'));
    expect(Math.max(...raw.map((b) => b.c))).toBeLessThan(30);
    const ratio = (day: string) => {
      const i = raw.findIndex((b) => b.t.startsWith(day));
      return all[i]!.c / raw[i]!.c;
    };
    expect(ratio('2024-01-03')).toBe(1);
    expect(ratio('2021-10-04')).toBeCloseTo(0.97 * 0.96, 3);
    expect(ratio('2021-10-01')).toBeCloseTo(0.97 * 0.96, 3);
    expect(ratio('2020-06-01')).toBeCloseTo(0.98 * 0.97 * 0.96, 3);
  });

  it('leaves out the days of the company that had the ticker before (N910)', async () => {
    const { ask, asked } = fake();
    const get = sourcedData(ask, sourceOf);
    for (const adjustment of ['raw', 'split', 'all']) {
      const q = daily('AAA', adjustment, '2017-08-01', '2020-01-31');
      const got = (await get<Bars>('/v2/stocks/bars', q)).bars.AAA!;
      expect(got.map((b) => b.t.slice(0, 10))).toEqual(tradingDays('2020-01-02', '2020-01-31'));
    }
    const before = daily('AAA', 'all', '2017-08-01', '2017-08-31');
    expect((await get<Bars>('/v2/stocks/bars', before)).bars.AAA).toBeUndefined();
    asked.length = 0;
    // From its first day on it is asked for as any other symbol.
    const own = daily('AAA', 'all', '2020-01-02', '2020-01-31');
    await get('/v2/stocks/bars', own);
    expect(asked).toEqual([{ path: '/v2/stocks/bars', ...own }]);
    const auctions = await get<{ auctions: Record<string, { d: string }[]> }>(
      '/v2/stocks/auctions',
      { symbols: 'AAA', start: '2017-08-30', end: '2020-01-03', feed: 'sip' },
    );
    expect(auctions.auctions.AAA!.map((d) => d.d)).toEqual(['2020-01-02', '2020-01-03']);
  });

  it('gives a day the same price whatever days are asked for', async () => {
    const get = sourcedData(fake().ask, sourceOf);
    const long = await get<Bars>(
      '/v2/stocks/bars',
      daily('NEW', 'all', '2018-01-02', '2024-06-28'),
    );
    const short = await get<Bars>(
      '/v2/stocks/bars',
      daily('NEW', 'all', '2021-05-03', '2021-05-28'),
    );
    const wanted = new Set(short.bars.NEW!.map((b) => b.t));
    expect(long.bars.NEW!.filter((b) => wanted.has(b.t))).toEqual(short.bars.NEW);
  });

  it('lowers the prices before the join by what a share was paid that day', async () => {
    const get = sourcedData(fake().ask, sourceOf);
    const ask = (s: string) =>
      get<Bars>('/v2/stocks/bars', daily(s, 'all', '2021-10-01', '2021-10-04'));
    const [plain, paid] = [(await ask('NEW')).bars.NEW!, (await ask('PAID')).bars.PAID!];
    const close = rawOf(COMPANIES[2]!, '2021-10-01')[3]!;
    expect(paid[0]!.c / plain[0]!.c).toBeCloseTo((close - 2) / close, 3);
    expect(paid[1]).toEqual(plain[1]);
  });

  it('lowers them by a part of the last price where that is given (N905)', async () => {
    const get = sourcedData(fake().ask, sourceOf);
    const ask = async (s: string, adjustment: string) =>
      (await get<Bars>('/v2/stocks/bars', daily(s, adjustment, '2021-10-01', '2021-10-04'))).bars[
        s
      ]!;
    const [plain, given] = [await ask('NEW', 'all'), await ask('PART', 'all')];
    expect(given[0]!.c / plain[0]!.c).toBeCloseTo(0.75, 3);
    expect(given[1]).toEqual(plain[1]);
    expect(await ask('PART', 'split')).toEqual(await ask('NEW', 'split'));
  });

  it('leaves split-adjusted prices and share counts alone where a share was paid', async () => {
    const get = sourcedData(fake().ask, sourceOf);
    for (const adjustment of ['split', 'all']) {
      const bars = async (s: string) =>
        (await get<Bars>('/v2/stocks/bars', daily(s, adjustment, '2021-10-01', '2021-10-04'))).bars[
          s
        ]!;
      const [plain, paid] = [await bars('NEW'), await bars('PAID')];
      expect(paid.map((b) => b.v)).toEqual(plain.map((b) => b.v));
      if (adjustment === 'split') expect(paid).toEqual(plain);
    }
  });

  it('follows a reverse split at the join, in prices and share counts', async () => {
    const get = sourcedData(fake().ask, sourceOf);
    for (const adjustment of ['split', 'all']) {
      const bars = async (s: string) =>
        (await get<Bars>('/v2/stocks/bars', daily(s, adjustment, '2021-10-01', '2021-10-04'))).bars[
          s
        ]!;
      const [plain, third] = [await bars('NEW'), await bars('THIRD')];
      expect(third[0]!.c / plain[0]!.c).toBeCloseTo(3, 2);
      expect(third[0]!.v).toBe(Math.floor(plain[0]!.v / 3 + 1e-6));
      expect(third[1]).toEqual(plain[1]);
    }
  });

  it('passes on what is only the living ticker, and every other symbol, as it was asked', async () => {
    const { ask, asked } = fake();
    const get = sourcedData(ask, sourceOf);
    const q = daily('SPY', 'all', '2024-01-02', '2024-02-01');
    await get('/v2/stocks/bars', q);
    expect(asked).toEqual([{ path: '/v2/stocks/bars', ...q }]);
    asked.length = 0;
    const both = await get<Bars>('/v2/stocks/bars', {
      ...q,
      start: '2021-09-01T00:00:00Z',
      symbols: 'SPY,AAA.2017',
    });
    // The former company had no days then, so nothing is asked for it.
    expect(Object.keys(both.bars)).toEqual(['SPY']);
    expect(asked.map((a) => [a.symbols, a.adjustment, a.asof])).toEqual([
      ['SPY', 'all', undefined],
    ]);
    asked.length = 0;
    // A question about a ticker on a day is not about a company.
    await get('/v2/stocks/bars', { ...q, symbols: 'NEW', asof: '2021-10-01' });
    expect(asked).toHaveLength(1);
  });

  it('reads opening auctions company by company too', async () => {
    const { ask } = fake();
    const got = await sourcedData(ask, sourceOf)<{ auctions: Record<string, { d: string }[]> }>(
      '/v2/stocks/auctions',
      { symbols: 'NEW,AAA.2017', start: '2021-09-30', end: '2021-10-05', feed: 'sip' },
    );
    expect(got.auctions).toHaveProperty('NEW');
    expect(got.auctions.NEW!.map((d) => d.d)).toEqual([
      '2021-09-30',
      '2021-10-01',
      '2021-10-04',
      '2021-10-05',
    ]);
    expect(got.auctions).not.toHaveProperty('AAA.2017');
  });

  it('asks once and as it was asked when only today’s ticker is needed', async () => {
    const { ask, asked } = fake();
    await sourcedData(ask, sourceOf)(
      '/v2/stocks/bars',
      daily('NEW,SPY', 'all', '2024-06-03', '2024-06-28'),
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ symbols: 'NEW,SPY', adjustment: 'all' });
  });

  it('never asks for splits or snapshots of a former company', async () => {
    const { ask, asked } = fake();
    const data = sourcedData(ask, sourceOf);
    expect(await data('/v1/corporate-actions', { symbols: 'AAA.2017' })).toEqual({});
    expect(asked).toHaveLength(0);
    await data('/v2/stocks/snapshots', { symbols: 'AAA.2017,SPY' });
    expect(asked[0]).toMatchObject({ symbols: 'SPY' });
  });

  it('takes a stray print off a daily bar in every adjustment, and off nothing else (N921)', async () => {
    const bars = (f: number) => [
      { t: '2024-06-07T04:00:00Z', o: 100 * f, h: 180 * f, l: 99 * f, c: 101 * f, v: 5 },
      { t: '2024-06-10T04:00:00Z', o: 100 * f, h: 180 * f, l: 60 * f, c: 101 * f, v: 5 },
    ];
    const ask: DataCall = async <T>(_: string, q: Record<string, unknown> = {}) =>
      ({
        bars: { XYZ: bars(q.adjustment === 'all' ? 0.5 : 1), QQQ: bars(1) },
        next_page_token: 'more',
      }) as T;
    const strays = (symbol: string) =>
      symbol === 'XYZ'
        ? new Map([['2024-06-10', [['XYZ', '2024-06-10', 'high', 1.757813] as const]]])
        : undefined;
    const data = sourcedData(ask, () => undefined, { strays, doubled: () => undefined });
    const get = (query: Record<string, string>) =>
      data<{ bars: Record<string, { h: number; l: number }[]>; next_page_token: string }>(
        '/v2/stocks/bars',
        { symbols: 'XYZ,QQQ', timeframe: '1Day', ...query },
      );
    const raw = await get({ adjustment: 'raw' });
    expect(raw.bars.XYZ!.map((b) => [b.h, b.l])).toEqual([
      [180, 99],
      [102.4, 60],
    ]);
    expect(raw.bars.QQQ![1]!.h).toBe(180);
    expect(raw.next_page_token).toBe('more');
    expect((await get({ adjustment: 'all' })).bars.XYZ![1]!.h).toBe(51.2);
    // Minute bars leave the print out themselves, and a ticker asked for as of a day is as it is.
    expect((await get({ timeframe: '1Min' })).bars.XYZ![1]!.h).toBe(180);
    expect((await get({ asof: '2024-06-10' })).bars.XYZ![1]!.h).toBe(180);
  });

  it('takes a dividend off once where the feed takes it off twice (N922)', async () => {
    const { ask, asked } = fake();
    const doubled = (symbol: string, part: number) =>
      symbol === 'TWO' ? [['TWO', '2020-03-02', part] as const] : undefined;
    const get = (part: number) =>
      sourcedData(ask, sourceOf, { strays: () => undefined, doubled: (x) => doubled(x, part) });
    const range = ['2019-06-03', '2023-06-01'] as const;
    const raw = (await get(0.06)<Bars>('/v2/stocks/bars', daily('TWO,SPY', 'raw', ...range))).bars;
    expect(asked).toHaveLength(1);
    const all = (await get(0.06)<Bars>('/v2/stocks/bars', daily('TWO,SPY', 'all', ...range))).bars;
    const want = (b: { t: string; c: number }) => {
      const day = b.t.slice(0, 10);
      return day < '2020-03-02' ? 0.94 * 0.99 : day < '2022-03-01' ? 0.99 : 1;
    };
    for (const [i, b] of raw.TWO!.entries())
      expect(all.TWO![i]!.c, b.t).toBe(want(b) === 1 ? b.c : asAlpacaRounds(b.c * want(b)));
    expect(all.SPY).toEqual(raw.SPY);
    // Prices that do not take the payment off twice are the feed's own, as after its correction.
    const other = (await get(0.12)<Bars>('/v2/stocks/bars', daily('TWO', 'all', ...range))).bars;
    const plain = (await ask<Bars>('/v2/stocks/bars', daily('TWO', 'all', ...range))).bars;
    expect(other.TWO).toEqual(plain.TWO);
    // Days after the payment need nothing but the request itself.
    asked.length = 0;
    await get(0.06)('/v2/stocks/bars', daily('TWO', 'all', '2021-01-04', '2023-06-01'));
    expect(asked).toHaveLength(1);
  });
});
