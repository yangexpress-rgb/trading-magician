import { ownAdjustment, type OwnMove } from '@tm/alpaca';
import { addDays, nyDate } from '@tm/domain';
import type { Adjustment, VendorBar } from './adjust';
import { nyDayStart } from './intraday';
import type { IntradayVendor, MarketDataVendor } from './vendor';

const PRICES = ['o', 'h', 'l', 'c'] as const;
/** Requests under way at a time; the store's allowance paces them. */
const AT_ONCE = 8;

/** A former member whose own bars Alpaca gives only for its ticker as of a day. */
export interface FormerMember {
  /** The ticker in the member list. */
  ticker: string;
  /** The last trading day under it, also the day Alpaca is asked as of. */
  last: string;
  name: string;
  /**
   * The symbol of `PRICE_SOURCES` the bars are read under in place of the ticker as of `last` (N880).
   * Its adjusted prices are today's, so that they run on into the company's present series.
   */
  under?: string;
}

/**
 * The stays the sweep of 2026-12-26 found to hold another company's bars, or none. For a company
 * that changed its ticker while a member (CBS, VIAC, PARA) each ticker has an entry of its own.
 */
export const FORMER_MEMBERS: readonly FormerMember[] = [
  { ticker: 'ANDV', last: '2018-09-28', name: 'Andeavor, before August 2017 Tesoro' },
  { ticker: 'APTV', last: '2017-12-04', name: 'Delphi Automotive, now Aptiv', under: 'APTV' },
  {
    ticker: 'ARNC',
    last: '2020-04-03',
    name: 'Alcoa Inc., then Arconic Inc., now Howmet Aerospace',
    under: 'HWM',
  },
  { ticker: 'CB.2016', last: '2016-01-14', name: 'The Chubb Corporation', under: 'CB.2016' },
  { ticker: 'CBS', last: '2019-12-04', name: 'CBS Corporation' },
  { ticker: 'CDAY', last: '2024-01-31', name: 'Ceridian HCM, now Dayforce' },
  { ticker: 'COG', last: '2021-10-01', name: 'Cabot Oil & Gas, now Coterra Energy' },
  { ticker: 'DD', last: '2017-08-31', name: 'E. I. du Pont de Nemours' },
  { ticker: 'FTI', last: '2017-01-13', name: 'FMC Technologies, now TechnipFMC', under: 'FTI' },
  { ticker: 'LB', last: '2021-08-02', name: 'L Brands, now Bath & Body Works' },
  { ticker: 'PARA', last: '2025-08-06', name: 'Paramount Global' },
  {
    ticker: 'QVCA',
    last: '2018-04-06',
    name: 'Liberty Interactive QVC Group, now Qurate Retail',
    under: 'QRTEA',
  },
  { ticker: 'SATS', last: '2026-06-23', name: 'EchoStar' },
  { ticker: 'SNDK', last: '2016-05-11', name: 'SanDisk, bought by Western Digital in 2016' },
  { ticker: 'STI', last: '2019-12-06', name: 'SunTrust Banks' },
  { ticker: 'TE', last: '2016-06-30', name: 'TECO Energy' },
  { ticker: 'VIAC', last: '2022-02-16', name: 'ViacomCBS' },
];

const NY_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/** Minutes after midnight in New York. */
const nyMinute = (t: string): number => {
  const [h, m] = NY_TIME.format(new Date(t)).split(':');
  return Number(h) * 60 + Number(m);
};

/**
 * The bars of `members` from `from` to each one's last day, for a trial on a copy: daily bars raw,
 * split-adjusted and fully adjusted to its last day, and 1-minute raw bars. Lines go out in order;
 * nothing is stored.
 */
export async function memberBars(
  vendor: Pick<MarketDataVendor, 'dailyBars'> & Pick<IntradayVendor, 'intradayBars'>,
  members: readonly FormerMember[],
  from: string,
  write: { daily: (lines: string[]) => void; minutes: (lines: string[]) => void },
): Promise<{ requests: number; moves: (OwnMove & { ticker: string; adjustment: string })[] }> {
  let requests = 0;
  const moves: (OwnMove & { ticker: string; adjustment: string })[] = [];
  const jobs: { minutes: boolean; run: () => Promise<string[]> }[] = [];
  for (const m of members) {
    jobs.push({
      minutes: false,
      run: async () => {
        const symbol = m.under ?? m.ticker;
        const on = m.under ? undefined : m.last;
        const ask = async (adjustment: Adjustment) => {
          const got = await vendor.dailyBars([symbol], from, m.last, adjustment, on);
          requests += got.requests;
          return (got.data.get(symbol) ?? []).filter((b) => b.t.slice(0, 10) <= m.last);
        };
        const [raw, split, all] = await Promise.all([ask('raw'), ask('split'), ask('all')]);
        const line = (adjustment: Adjustment, b: VendorBar, price: number, volume: number) =>
          [
            m.ticker,
            b.t.slice(0, 10),
            adjustment,
            ...PRICES.map((f) => Number((b[f] * price).toFixed(6))),
            Math.trunc(b.v / volume),
          ].join(',');
        if (m.under)
          return [
            ...raw.map((b) => line('raw', b, 1, 1)),
            ...split.map((b) => line('split', b, 1, 1)),
            ...all.map((b) => line('all', b, 1, 1)),
          ];
        const own = (adjustment: 'split' | 'all', served: readonly VendorBar[]) => {
          const at = new Map(served.map((b) => [b.t, b]));
          const found = ownAdjustment(
            raw.flatMap((b) => {
              const s = at.get(b.t);
              if (!s) return [];
              const four = (x: VendorBar) => PRICES.map((f) => x[f]);
              return [{ day: b.t.slice(0, 10), raw: four(b), served: four(s) }];
            }),
          );
          for (const x of found.moves) moves.push({ ticker: m.ticker, adjustment, ...x });
          return found.factors;
        };
        const splits = own('split', split);
        const alls = own('all', all);
        const factor = (by: ReadonlyMap<string, number>, b: VendorBar) =>
          by.get(b.t.slice(0, 10)) ?? 1;
        return [
          ...raw.map((b) => line('raw', b, 1, 1)),
          ...raw.map((b) => line('split', b, factor(splits, b), factor(splits, b))),
          ...raw.map((b) => line('all', b, factor(alls, b), factor(splits, b))),
        ];
      },
    });
    // A quarter a request series, so that the requests of one stock run side by side.
    for (let start = from; start <= m.last;) {
      const next = addDays(start, 91);
      const first = start;
      const end = next <= m.last ? next : addDays(m.last, 1);
      jobs.push({
        minutes: true,
        run: async () => {
          const lines: string[] = [];
          const to = new Date(Date.parse(nyDayStart(end)) - 1_000).toISOString();
          const symbol = m.under ?? m.ticker;
          const got = await vendor.intradayBars(
            [symbol],
            '1Min',
            nyDayStart(first),
            to,
            async (page) => {
              for (const b of page.get(symbol) ?? [])
                lines.push([m.ticker, nyDate(b.t), nyMinute(b.t), b.c, b.v].join(','));
            },
            'raw',
            m.under ? undefined : m.last,
          );
          requests += got.requests;
          return lines;
        },
      });
      start = end;
    }
  }
  const done: (string[] | undefined)[] = [];
  let next = 0;
  let written = 0;
  const work = async () => {
    for (let k = next++; k < jobs.length; k = next++) {
      done[k] = await (jobs[k] as (typeof jobs)[number]).run();
      for (let lines = done[written]; lines; lines = done[written]) {
        (jobs[written]?.minutes ? write.minutes : write.daily)(lines);
        done[written] = [];
        written += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return { requests, moves };
}
