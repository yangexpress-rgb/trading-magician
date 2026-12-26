/**
 * Companies whose prices are not simply what a ticker gives today (N880).
 *
 * The price feed answers for a ticker with the company that has it now, and joins that company's
 * days under its former tickers only where its own records say so. Two kinds of company need more:
 *
 * - One whose ticker another company took over later (E. I. du Pont and DD, Paramount Global and
 *   PARA). It has a symbol of its own here, the ticker and the year it ended: `DD.2017`.
 * - One that the feed keeps in parts under two tickers (Coterra: COG to 2021-10-01, then CTRA).
 *
 * Both the app and the Mac Studio's market store ask for these symbols through `sourcedData` in
 * @tm/alpaca, so both get the same bars. Hand-kept: add an entry only after `tm-store sources` has
 * shown the bars on both sides of each join.
 */

/** A company's days under one ticker. */
export interface PriceSegment {
  ticker: string;
  /** The company is the one that had the ticker on this day; without it, today's holder. */
  asOf?: string;
  /** The first day of the next segment; absent on the last one. */
  until?: string;
  /**
   * What a share received on the day of the join besides the share itself, in dollars: a special
   * dividend, or the value of the shares of a company spun off that day. Adjusted prices before the
   * join are lowered by it, as for any dividend.
   */
  worth?: number;
}

export interface PriceSource {
  symbol: string;
  name: string;
  segments: readonly PriceSegment[];
  /** The company's last day of trading; absent while it trades. */
  last?: string;
  note: string;
}

export const PRICE_SOURCES: readonly PriceSource[] = [
  // Companies whose ticker is another company's now.
  {
    symbol: 'DD.2017',
    name: 'E. I. du Pont de Nemours (to August 2017)',
    segments: [{ ticker: 'DD', asOf: '2017-08-31' }],
    last: '2017-08-31',
    note: 'Merged with Dow Chemical into DowDuPont on 2017-09-01; the feed gives Dow Chemical for DD before that day',
  },
  {
    symbol: 'DOW.2017',
    name: 'Dow Chemical (to August 2017)',
    segments: [{ ticker: 'DOW', asOf: '2017-08-31' }],
    last: '2017-08-31',
    note: 'Merged with DuPont into DowDuPont on 2017-09-01; DOW is Dow Inc. since 2019',
  },
  {
    symbol: 'PARA.2025',
    name: 'Paramount Global (to August 2025)',
    segments: [{ ticker: 'PARA', asOf: '2025-08-06' }],
    last: '2025-08-06',
    note: 'CBS to 2019-12-04, VIAC to 2022-02-16, then PARA; the feed joins the three. PARA is another company now',
  },
  {
    symbol: 'SNDK.2016',
    name: 'SanDisk (to May 2016)',
    segments: [{ ticker: 'SNDK', asOf: '2016-05-11' }],
    last: '2016-05-11',
    note: 'Bought by Western Digital; SNDK is the Sandisk of 2025 now',
  },
  {
    symbol: 'STI.2019',
    name: 'SunTrust Banks (to December 2019)',
    segments: [{ ticker: 'STI', asOf: '2019-12-06' }],
    last: '2019-12-06',
    note: 'Merged with BB&T into Truist; STI is another company now',
  },
  {
    symbol: 'TE.2016',
    name: 'TECO Energy (to June 2016)',
    segments: [{ ticker: 'TE', asOf: '2016-06-30' }],
    last: '2016-06-30',
    note: 'Bought by Emera; TE is another company now',
  },
  {
    symbol: 'ANDV',
    name: 'Andeavor',
    segments: [{ ticker: 'ANDV', asOf: '2018-09-28' }],
    last: '2018-09-28',
    note: 'Tesoro (TSO) to 2017-07-31; the feed joins the two only when asked as of a day before the end',
  },
  // Companies the feed keeps in parts.
  {
    symbol: 'CTRA',
    name: 'Coterra Energy',
    segments: [{ ticker: 'COG', asOf: '2021-10-01', until: '2021-10-04' }, { ticker: 'CTRA' }],
    note: 'Cabot Oil & Gas (COG) to 2021-10-01, the same shares; CTRA was Contura Energy before',
  },
  {
    symbol: 'DAY',
    name: 'Dayforce',
    segments: [{ ticker: 'CDAY', asOf: '2024-01-31', until: '2024-02-01' }, { ticker: 'DAY' }],
    note: 'Ceridian HCM (CDAY) to 2024-01-31, the same shares',
  },
];

const bySymbol = new Map(PRICE_SOURCES.map((s) => [s.symbol, s]));

/** How a symbol's prices are read, when it is not simply by its ticker. */
export const priceSourceOf = (symbol: string): PriceSource | undefined => bySymbol.get(symbol);

/** Whether a symbol is this app's own name for a former company, which no feed or broker knows. */
export const isFormerCompany = (symbol: string): boolean => /^[A-Z]+\.\d{4}$/.test(symbol);
