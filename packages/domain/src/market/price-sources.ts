/**
 * Companies whose prices are not simply what a ticker gives today (N880).
 *
 * The price feed answers for a ticker with the company that has it now, and joins that company's
 * days under its former tickers only where its own records say so. Three kinds of company need
 * more:
 *
 * - One whose ticker another company took over later (E. I. du Pont and DD, Paramount Global and
 *   PARA). It has a symbol of its own here, the ticker and the year it ended: `DD.2017`.
 * - One that the feed keeps in parts under two tickers (Coterra: COG to 2021-10-01, then CTRA).
 * - One whose spin-off or dividend the feed takes for something else, so that its adjusted prices
 *   jump on a day its holders made nothing of the kind (N905): RTX, TGNA, WRK, EQT and AIV.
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
   * What a share received at the join besides the share itself, in dollars of the last price before
   * it. Prices adjusted for dividends too are lowered by it before the join. For a special
   * dividend it is the dividend. For shares of a company spun off, it is the part of the last price
   * they stood for by both closes of the first day, so that the adjusted return of that day is what
   * a holder of both made.
   */
  worth?: number;
  /** The same as a part of the last price, 0 to 1, in place of `worth`. */
  part?: number;
  /**
   * Shares held after the join for one before it, where the feed does not join the two itself: a
   * third after a one-for-three reverse split. Prices and share counts before the join follow it.
   */
  shares?: number;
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
  {
    symbol: 'CB.2016',
    name: 'The Chubb Corporation (to January 2016)',
    segments: [{ ticker: 'CB', asOf: '2016-01-14' }],
    last: '2016-01-14',
    note: 'Bought by ACE, which took its name and ticker the next day; the feed gives ACE for CB before that',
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
  {
    symbol: 'APTV',
    name: 'Aptiv',
    segments: [
      // The feed gives Delphi Automotive's last days before the spin-off under another entry.
      { ticker: 'DLPH', asOf: '2017-11-16', until: '2017-11-17' },
      // DLPH closed at 56.50 and APTV at 88.77 on 2017-12-05: 104.30 x 18.8333 / 107.6033.
      { ticker: 'DLPH', asOf: '2017-12-04', until: '2017-12-05', worth: 18.2553 },
      { ticker: 'APTV' },
    ],
    note: 'Delphi Automotive (DLPH) to 2017-12-04; one share of Delphi Technologies for three was spun off',
  },
  {
    symbol: 'BBWI',
    name: 'Bath & Body Works',
    segments: [
      // VSCO closed at 58.23 and BBWI at 66.00 on 2021-08-03: 79.92 x 19.41 / 85.41.
      { ticker: 'LB', asOf: '2021-08-02', until: '2021-08-03', worth: 18.1625 },
      { ticker: 'BBWI' },
    ],
    note: "L Brands (LB) to 2021-08-02; one share of Victoria's Secret for three was spun off",
  },
  {
    symbol: 'BKR',
    name: 'Baker Hughes',
    segments: [
      { ticker: 'BHI', asOf: '2017-07-03', until: '2017-07-05', worth: 17.5 },
      { ticker: 'BKR' },
    ],
    note: 'Baker Hughes Incorporated (BHI) to 2017-07-03, then joined with GE Oil & Gas; $17.50 a share was paid',
  },
  {
    symbol: 'FTI',
    name: 'TechnipFMC',
    segments: [{ ticker: 'FTI', asOf: '2017-01-13', until: '2017-01-17' }, { ticker: 'FTI' }],
    note: 'FMC Technologies to 2017-01-13, one share for one',
  },
  {
    symbol: 'HWM',
    name: 'Howmet Aerospace',
    segments: [
      // Alcoa Inc.'s one-for-three reverse split; the feed keeps the days before it apart.
      { ticker: 'AA', asOf: '2016-10-05', until: '2016-10-06', shares: 1 / 3 },
      // AA closed at 23.00 and ARNC at 18.92 on 2016-11-01: 28.72 x 7.6667 / 26.5867.
      { ticker: 'AA', asOf: '2016-10-31', until: '2016-11-01', worth: 8.2818 },
      // ARNC closed at 6.92 and HWM at 13.20 on 2020-04-01: 16.06 x 1.73 / 14.93.
      { ticker: 'ARNC', asOf: '2020-03-31', until: '2020-04-01', worth: 1.8609 },
      { ticker: 'HWM' },
    ],
    note: 'Alcoa Inc. (AA) to 2016-10-31, Arconic Inc. (ARNC) to 2020-03-31. Alcoa Corporation (one share for three) and Arconic Corporation (one for four) were spun off and took over the tickers',
  },
  {
    symbol: 'UAA',
    name: 'Under Armour, class A',
    segments: [
      // Class C closed at 43.54 and class A at 44.02 on 2016-04-08: 85.97 x 43.54 / 87.56.
      { ticker: 'UA', asOf: '2016-04-07', until: '2016-04-08', worth: 42.7494 },
      { ticker: 'UAA' },
    ],
    note: 'Class A had the ticker UA to 2016-04-07; one share of class C was given for each',
  },
  {
    symbol: 'QRTEA',
    name: 'Qurate Retail, series A',
    segments: [
      { ticker: 'QVCA', asOf: '2018-03-09', until: '2018-03-12' },
      // The feed takes $2.00 off here, the quarterly dividend of the preferred shares (N905).
      { ticker: 'QRTEA', asOf: '2021-02-25', until: '2021-02-26' },
      { ticker: 'QRTEA' },
    ],
    note: 'Liberty Interactive QVC Group (QVCA) to 2018-03-09, the same shares',
  },
  // Companies with a day the feed adjusts wrongly (N905), found by `tm-store compare --jumps`. The
  // feed divides the days before a spin-off by a number of shares, as for a split. `part` is what
  // the shares given stood for in the value of all by the raw closes of the first day.
  {
    symbol: 'RTX',
    name: 'RTX',
    segments: [
      // One share of Carrier and half a share of Otis for each.
      { ticker: 'UTX', asOf: '2020-04-02', until: '2020-04-03', part: 0.4483 },
      { ticker: 'RTX' },
    ],
    note: 'United Technologies (UTX) to 2020-04-02; Carrier and Otis were spun off',
  },
  {
    symbol: 'TGNA',
    name: 'TEGNA',
    segments: [
      // One share of Cars.com for three.
      { ticker: 'TGNA', asOf: '2017-05-31', until: '2017-06-01', part: 0.372 },
      { ticker: 'TGNA' },
    ],
    note: 'Cars.com was spun off on 2017-06-01',
  },
  {
    symbol: 'WRK',
    name: 'WestRock',
    segments: [
      // One share of Ingevity for six.
      { ticker: 'WRK', asOf: '2016-05-13', until: '2016-05-16', part: 0.1015 },
      { ticker: 'WRK' },
    ],
    note: 'Ingevity was spun off on 2016-05-16',
  },
  {
    symbol: 'EQT',
    name: 'EQT',
    segments: [
      // Four shares of Equitrans Midstream for five.
      { ticker: 'EQT', asOf: '2018-11-12', until: '2018-11-13', part: 0.4738 },
      { ticker: 'EQT' },
    ],
    note: 'Equitrans Midstream was spun off on 2018-11-13',
  },
  {
    symbol: 'AIV',
    name: 'Aimco',
    segments: [
      { ticker: 'AIV', asOf: '2020-11-02', until: '2020-11-03', worth: 8.2 },
      { ticker: 'AIV' },
    ],
    note: 'The feed lists the special dividend of $8.20 of 2020-11-03 twice and takes it off twice',
  },
  // The same for stocks that were in no index of ours that day.
  {
    symbol: 'SW',
    name: 'Smurfit Westrock',
    segments: [
      { ticker: 'WRK', asOf: '2016-05-13', until: '2016-05-16', part: 0.1015 },
      { ticker: 'SW' },
    ],
    note: "WestRock's days before 2024-07-08; Ingevity was spun off on 2016-05-16",
  },
  {
    symbol: 'AA',
    name: 'Alcoa Corporation',
    segments: [
      { ticker: 'AA', asOf: '2016-10-05', until: '2016-10-06', shares: 1 / 3 },
      // One share of Alcoa Corporation for three of Alcoa Inc., which went on as ARNC.
      { ticker: 'AA', asOf: '2016-10-31', until: '2016-11-01', shares: 1 / 3, part: 0.7116 },
      { ticker: 'AA' },
    ],
    note: 'Alcoa Inc. to 2016-10-31, whose holders got a third of a share of the new AA',
  },
  {
    symbol: 'ARNC',
    name: 'Arconic Corporation',
    segments: [
      { ticker: 'AA', asOf: '2016-10-05', until: '2016-10-06', shares: 1 / 3 },
      { ticker: 'AA', asOf: '2016-10-31', until: '2016-11-01', part: 0.2884 },
      // One share of Arconic Corporation for four of Arconic Inc., which went on as HWM.
      { ticker: 'ARNC', asOf: '2020-03-31', until: '2020-04-01', shares: 1 / 4, part: 0.8841 },
      { ticker: 'ARNC' },
    ],
    note: 'Alcoa Inc. (AA) to 2016-10-31 and Arconic Inc. to 2020-03-31, whose holders got a quarter of a share of the new ARNC',
  },
  {
    symbol: 'AWI',
    name: 'Armstrong World Industries',
    segments: [
      { ticker: 'AWI', asOf: '2016-04-01', until: '2016-04-04', part: 0.1257 },
      { ticker: 'AWI' },
    ],
    note: 'One share of Armstrong Flooring for two was spun off on 2016-04-04',
  },
  {
    symbol: 'CNX',
    name: 'CNX Resources',
    segments: [
      { ticker: 'CNX', asOf: '2017-11-28', until: '2017-11-29', part: 0.177 },
      { ticker: 'CNX' },
    ],
    note: 'One share of CONSOL Energy for eight was spun off on 2017-11-29',
  },
  {
    symbol: 'DDR',
    name: 'DDR',
    segments: [
      { ticker: 'DDR', asOf: '2018-06-29', until: '2018-07-02', part: 0.1865 },
      { ticker: 'DDR' },
    ],
    note: 'One share of Retail Value for ten was spun off on 2018-07-02',
  },
  {
    symbol: 'ENOV',
    name: 'Enovis',
    segments: [
      // One share of ESAB for three, then one share for three in a reverse split.
      { ticker: 'CFX', asOf: '2022-04-04', until: '2022-04-05', shares: 1 / 3, part: 0.3891 },
      { ticker: 'ENOV' },
    ],
    note: 'Colfax (CFX) to 2022-04-04; ESAB was spun off',
  },
  {
    symbol: 'FNF',
    name: 'Fidelity National Financial',
    segments: [
      { ticker: 'FNF', asOf: '2017-09-29', until: '2017-10-02', part: 0.2724 },
      { ticker: 'FNF' },
    ],
    note: '0.30663 shares of Black Knight for each were given on 2017-10-02',
  },
  {
    symbol: 'RRD',
    name: 'R. R. Donnelley & Sons',
    segments: [
      // One share of LSC and one of Donnelley Financial for eight, and a one-for-three reverse split.
      { ticker: 'RRD', asOf: '2016-09-30', until: '2016-10-03', shares: 1 / 3, part: 0.4482 },
      { ticker: 'RRD' },
    ],
    note: 'LSC Communications and Donnelley Financial were spun off on 2016-10-03',
  },
  {
    symbol: 'TRN',
    name: 'Trinity Industries',
    segments: [
      { ticker: 'TRN', asOf: '2018-10-31', until: '2018-11-01', part: 0.2875 },
      { ticker: 'TRN' },
    ],
    note: 'One share of Arcosa for three was spun off on 2018-11-01',
  },
  {
    symbol: 'VYX',
    name: 'NCR Voyix',
    segments: [
      { ticker: 'NCR', asOf: '2023-10-16', until: '2023-10-17', part: 0.3974 },
      { ticker: 'VYX' },
    ],
    note: 'NCR to 2023-10-16; one share of NCR Atleos for two was spun off',
  },
  {
    symbol: 'LGND',
    name: 'Ligand Pharmaceuticals',
    segments: [
      { ticker: 'LGND', asOf: '2022-11-01', until: '2022-11-02', part: 0.148 },
      { ticker: 'LGND' },
    ],
    note: '4.90007 shares of OmniAb for each were given on 2022-11-02',
  },
  {
    symbol: 'HR',
    name: 'Healthcare Realty',
    segments: [{ ticker: 'HR', asOf: '2022-07-20', until: '2022-07-21' }, { ticker: 'HR' }],
    note: 'Its own days before Healthcare Trust of America (HTA) took it over and its name; the feed gives HTA for HR before that, with a dividend of $4.82 that only HTA paid',
  },
  {
    symbol: 'MAC',
    name: 'Macerich',
    segments: [
      { ticker: 'MAC', asOf: '2020-04-20', until: '2020-04-21', worth: 0.5 },
      { ticker: 'MAC' },
    ],
    note: 'The dividend of $0.50 of 2020-04-21; the feed takes off $1.40 more, which Macerich did not declare',
  },
  {
    symbol: 'SNT',
    name: 'Senstar Technologies',
    segments: [
      { ticker: 'MAGS', asOf: '2021-09-22', until: '2021-09-23', worth: 1.725 },
      { ticker: 'SNT' },
    ],
    note: 'Magal Security Systems (MAGS) before; the feed takes the dividend of $1.725 off twice',
  },
  {
    symbol: 'AZN',
    name: 'AstraZeneca',
    segments: [
      { ticker: 'AZN', asOf: '2026-01-30', until: '2026-02-02', shares: 1 / 2 },
      { ticker: 'AZN' },
    ],
    note: 'Two American depositary shares became one ordinary share on 2026-02-02',
  },
  {
    symbol: 'UNIT',
    name: 'Uniti Group',
    segments: [
      { ticker: 'UNIT', asOf: '2025-08-01', until: '2025-08-04', shares: 0.6029 },
      { ticker: 'UNIT' },
    ],
    note: '0.6029 shares of the company merged with Windstream for each on 2025-08-04',
  },
  {
    symbol: 'POM',
    name: 'Pomdoctor',
    segments: [
      // The feed has the exchange a day early, so that its last day before is a part of its own.
      { ticker: 'POM', asOf: '2026-10-19', until: '2026-10-20' },
      { ticker: 'POM', asOf: '2026-10-20', until: '2026-10-21', shares: 0.3 },
      { ticker: 'POM' },
    ],
    note: 'Ten depositary shares became three ordinary shares on 2026-10-21',
  },
];

const bySymbol = new Map(PRICE_SOURCES.map((s) => [s.symbol, s]));

/** How a symbol's prices are read, when it is not simply by its ticker. */
export const priceSourceOf = (symbol: string): PriceSource | undefined => bySymbol.get(symbol);

/** Whether a symbol is this app's own name for a former company, which no feed or broker knows. */
export const isFormerCompany = (symbol: string): boolean => /^[A-Z]+\.\d{4}$/.test(symbol);
