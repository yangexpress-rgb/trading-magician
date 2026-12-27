/**
 * Companies whose prices are not simply what a ticker gives today (N880).
 *
 * The price feed answers for a ticker with the company that has it now, and joins that company's
 * days under its former tickers only where its own records say so. Four kinds of company need
 * more:
 *
 * - One whose ticker another company took over later (E. I. du Pont and DD, Paramount Global and
 *   PARA). It has a symbol of its own here, the ticker and the year it ended: `DD.2017`.
 * - One that the feed keeps in parts under two tickers (Coterra: COG to 2021-10-01, then CTRA).
 * - One whose spin-off or dividend the feed takes for something else, so that its adjusted prices
 *   jump on a day its holders made nothing of the kind (N905): RTX, TGNA, WRK, EQT and AIV. Or
 *   which the feed passes over altogether (N910): JCI, MRK, PFE, PNR and YUM.
 * - One on a ticker another company had before, whose days the feed gives too (N910): LB, DV.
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
  /**
   * The company's first day under its ticker, where the feed gives another company's days before it;
   * absent where the feed starts with the company's own.
   */
  first?: string;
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
      // One share of Versigent for three (N910).
      { ticker: 'APTV', asOf: '2026-03-31', until: '2026-04-01', part: 0.1301 },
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
    segments: [
      { ticker: 'FTI', asOf: '2017-01-13', until: '2017-01-17' },
      // One share of Technip Energies for five, quoted at 12.875 euros in Paris that afternoon (N910).
      { ticker: 'FTI', asOf: '2021-02-12', until: '2021-02-16', part: 0.2781 },
      { ticker: 'FTI' },
    ],
    note: 'FMC Technologies to 2017-01-13, one share for one; Technip Energies was spun off on 2021-02-16',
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
  // Days the feed does not adjust at all, or takes from another company (N910).
  {
    symbol: 'ADEA',
    name: 'Adeia',
    segments: [
      { ticker: 'XPER', asOf: '2022-09-30', until: '2022-10-03', part: 0.4544 },
      { ticker: 'ADEA' },
    ],
    note: 'Xperi Holding (XPER) to 2022-09-30; 0.4 shares of the new Xperi for each were given',
  },
  {
    symbol: 'ASH',
    name: 'Ashland',
    segments: [
      { ticker: 'ASH', asOf: '2017-05-12', until: '2017-05-15', part: 0.5004 },
      { ticker: 'ASH' },
    ],
    note: '2.745338 shares of Valvoline for each were given on 2017-05-15',
  },
  {
    symbol: 'IAC',
    name: 'IAC',
    segments: [
      { ticker: 'IAC', asOf: '2020-06-30', until: '2020-07-01', part: 0.6813 },
      { ticker: 'IAC', asOf: '2021-05-24', until: '2021-05-25', part: 0.317 },
      { ticker: 'IAC', asOf: '2025-03-31', until: '2025-04-01', part: 0.1643 },
      { ticker: 'IAC' },
    ],
    note: 'One share of the new IAC and 2.1584 of Match Group for each on 2020-07-01; 1.6235 shares of Vimeo for each were given on 2021-05-25, and shares of Angi on 2025-04-01',
  },
  {
    symbol: 'PPLI',
    name: 'People Inc.',
    segments: [
      { ticker: 'IAC', asOf: '2020-06-30', until: '2020-07-01', part: 0.6813 },
      { ticker: 'IAC', asOf: '2021-05-24', until: '2021-05-25', part: 0.317 },
      { ticker: 'IAC', asOf: '2025-03-31', until: '2025-04-01', part: 0.1643 },
      { ticker: 'PPLI' },
    ],
    note: 'IAC to 2026-06-03, the same shares',
  },
  {
    symbol: 'MSGK',
    name: 'Madison Square Garden Sports',
    segments: [
      { ticker: 'MSG', asOf: '2020-04-17', until: '2020-04-20', part: 0.2637 },
      { ticker: 'MSGK' },
    ],
    note: 'The Madison Square Garden Company (MSG) to 2020-04-17; one share of Madison Square Garden Entertainment for each was given',
  },
  {
    symbol: 'MTW',
    name: 'Manitowoc',
    segments: [
      { ticker: 'MTW', asOf: '2016-03-03', until: '2016-03-04', part: 0.7735 },
      { ticker: 'MTW' },
    ],
    note: 'One share of Manitowoc Foodservice for each was given on 2016-03-04; the reverse split of 2017 is the feed’s',
  },
  {
    symbol: 'NC',
    name: 'NACCO Industries',
    segments: [
      { ticker: 'NC', asOf: '2017-09-29', until: '2017-10-02', part: 0.6493 },
      { ticker: 'NC' },
    ],
    note: 'Two shares of Hamilton Beach Brands for each were given on 2017-10-02',
  },
  {
    symbol: 'OPLN',
    name: 'OPENLANE',
    segments: [
      { ticker: 'KAR', asOf: '2019-06-27', until: '2019-06-28', part: 0.608 },
      { ticker: 'OPLN' },
    ],
    note: 'KAR Auction Services (KAR) then; one share of IAA for each was given on 2019-06-28',
  },
  {
    symbol: 'SNX',
    name: 'TD Synnex',
    segments: [
      { ticker: 'SNX', asOf: '2020-11-30', until: '2020-12-01', part: 0.5801 },
      { ticker: 'SNX' },
    ],
    note: 'One share of Concentrix for each was given on 2020-12-01',
  },
  {
    symbol: 'TNL',
    name: 'Travel + Leisure',
    segments: [
      { ticker: 'WYN', asOf: '2018-05-31', until: '2018-06-01', part: 0.5576 },
      { ticker: 'TNL' },
    ],
    note: 'Wyndham Worldwide (WYN) to 2018-05-31; one share of Wyndham Hotels for each was given',
  },
  {
    symbol: 'UA',
    name: 'Under Armour, class C',
    segments: [
      { ticker: 'UA', asOf: '2016-04-07', until: '2016-04-08', part: 0.5027 },
      { ticker: 'UA' },
    ],
    note: 'Class A had the ticker to 2016-04-07; one share of class C for each was given, so its days before stand for the half that class C became',
  },
  {
    symbol: 'XPO',
    name: 'XPO',
    segments: [
      { ticker: 'XPO', asOf: '2021-07-30', until: '2021-08-02', part: 0.429 },
      { ticker: 'XPO', asOf: '2022-10-31', until: '2022-11-01', part: 0.3697 },
      { ticker: 'XPO' },
    ],
    note: 'One share of GXO Logistics for each was given on 2021-08-02 and one of RXO on 2022-11-01',
  },
  {
    symbol: 'ZWS',
    name: 'Zurn Elkay Water Solutions',
    segments: [
      { ticker: 'RXN', asOf: '2021-10-04', until: '2021-10-05', part: 0.4859 },
      { ticker: 'ZWS' },
    ],
    note: 'Rexnord (RXN) to 2021-10-04; 0.22296 shares of Regal Rexnord for each were given',
  },
  {
    symbol: 'WLL',
    name: 'Whiting Petroleum',
    segments: [
      // 1,233,495 new shares and warrants worth $29.36 million, $23.80 a new share, for 91,642,000 old.
      { ticker: 'WLL', asOf: '2020-09-01', until: '2020-09-02', shares: 0.01346, part: 0.5497 },
      { ticker: 'WLL' },
    ],
    note: 'New shares and warrants for the old shares on 2020-09-02, after its reorganisation',
  },
  {
    symbol: 'EVHC',
    name: 'Envision Healthcare',
    segments: [
      { ticker: 'EVHC', asOf: '2016-12-01', until: '2016-12-02', shares: 0.334 },
      { ticker: 'EVHC' },
    ],
    note: '0.334 shares of the company merged with AmSurg for each on 2016-12-02',
  },
  {
    symbol: 'KG',
    name: 'Kestrel Group',
    segments: [
      { ticker: 'MHLD', asOf: '2025-05-27', until: '2025-05-28', shares: 1 / 20 },
      { ticker: 'KG' },
    ],
    note: 'Maiden Holdings (MHLD) to 2025-05-27, one share for twenty',
  },
  {
    symbol: 'LB',
    name: 'LandBridge',
    first: '2024-06-28',
    segments: [{ ticker: 'LB' }],
    note: 'Began on 2024-06-28; the feed gives L Brands, now Bath & Body Works, for LB before',
  },
  {
    symbol: 'SLGN',
    name: 'Silgan Holdings',
    segments: [
      { ticker: 'SLGN', asOf: '2017-05-26', until: '2017-05-30', shares: 2 },
      { ticker: 'SLGN' },
    ],
    note: 'Two shares for one on 2017-05-30',
  },
  // Spin-offs the feed leaves out or counts wrongly by more than a hundredth of the price; most of
  // these companies were S&P 500 members that day.
  {
    symbol: 'ARMK',
    name: 'Aramark',
    segments: [
      { ticker: 'ARMK', asOf: '2023-09-29', until: '2023-10-02', part: 0.2537 },
      { ticker: 'ARMK' },
    ],
    note: 'One share of Vestis for two was spun off on 2023-10-02',
  },
  {
    symbol: 'BDX',
    name: 'Becton Dickinson',
    segments: [
      { ticker: 'BDX', asOf: '2022-03-31', until: '2022-04-01', part: 0.0227 },
      { ticker: 'BDX', asOf: '2026-02-09', until: '2026-02-10', part: 0.205 },
      { ticker: 'BDX' },
    ],
    note: 'One share of Embecta for five was spun off on 2022-04-01, and 0.13534 shares of Waters for each were given on 2026-02-10',
  },
  {
    symbol: 'BIIB',
    name: 'Biogen',
    segments: [
      { ticker: 'BIIB', asOf: '2017-02-01', until: '2017-02-02', part: 0.0784 },
      { ticker: 'BIIB' },
    ],
    note: 'One share of Bioverativ for two was spun off on 2017-02-02',
  },
  {
    symbol: 'BWA',
    name: 'BorgWarner',
    segments: [
      { ticker: 'BWA', asOf: '2023-07-03', until: '2023-07-05', part: 0.1455 },
      { ticker: 'BWA' },
    ],
    note: 'One share of PHINIA for five was spun off on 2023-07-05',
  },
  {
    symbol: 'CR',
    name: 'Crane',
    segments: [
      { ticker: 'CR', asOf: '2023-04-03', until: '2023-04-04', part: 0.3407 },
      { ticker: 'CR' },
    ],
    note: 'Crane Holdings to 2023-04-03, which went on as Crane NXT; one share of each for one',
  },
  {
    symbol: 'DD',
    name: 'DuPont',
    segments: [
      { ticker: 'DWDP', asOf: '2019-04-01', until: '2019-04-02', part: 0.3394 },
      { ticker: 'DWDP', asOf: '2019-05-31', until: '2019-06-03', shares: 1 / 3, part: 0.2459 },
      { ticker: 'DD' },
    ],
    note: 'DowDuPont (DWDP) to 2019-05-31; one share of Dow for three was spun off on 2019-04-02, and one of Corteva for three with a one-for-three reverse split on 2019-06-03',
  },
  {
    symbol: 'DELL',
    name: 'Dell Technologies',
    segments: [
      { ticker: 'DELL', asOf: '2021-11-01', until: '2021-11-02', part: 0.5211 },
      { ticker: 'DELL' },
    ],
    note: '0.440626 shares of VMware for each were given on 2021-11-02',
  },
  {
    symbol: 'DHR',
    name: 'Danaher',
    segments: [
      { ticker: 'DHR', asOf: '2016-07-01', until: '2016-07-05', part: 0.2321 },
      { ticker: 'DHR', asOf: '2023-09-29', until: '2023-10-02', part: 0.1172 },
      { ticker: 'DHR' },
    ],
    note: 'One share of Fortive for two was spun off on 2016-07-05 and one of Veralto for three on 2023-10-02',
  },
  {
    symbol: 'DOV',
    name: 'Dover',
    segments: [
      { ticker: 'DOV', asOf: '2018-05-08', until: '2018-05-09', part: 0.2101 },
      { ticker: 'DOV' },
    ],
    note: 'One share of Apergy for two was spun off on 2018-05-09',
  },
  {
    symbol: 'DTE',
    name: 'DTE Energy',
    segments: [
      { ticker: 'DTE', asOf: '2021-06-30', until: '2021-07-01', part: 0.1581 },
      { ticker: 'DTE' },
    ],
    note: 'One share of DT Midstream for two was spun off on 2021-07-01',
  },
  {
    symbol: 'FBIN',
    name: 'Fortune Brands Innovations',
    segments: [
      { ticker: 'FBIN', asOf: '2022-12-15', until: '2022-12-15', part: 0.1179 },
      { ticker: 'FBIN' },
    ],
    note: 'Fortune Brands Home & Security (FBHS) to 2022-12-14; one share of MasterBrand for each was spun off. As of the last day of FBHS the feed leaves out its dividend of 2022-11-23, so those days are read as of the first day of FBIN',
  },
  {
    symbol: 'FTV',
    name: 'Fortive',
    segments: [
      { ticker: 'FTV', asOf: '2020-10-08', until: '2020-10-09', part: 0.1387 },
      { ticker: 'FTV', asOf: '2025-06-27', until: '2025-06-30', part: 0.2367 },
      { ticker: 'FTV' },
    ],
    note: 'Two shares of Vontier for five were spun off on 2020-10-09 and one of Ralliant for three on 2025-06-30',
  },
  {
    symbol: 'HLT',
    name: 'Hilton Worldwide',
    segments: [
      { ticker: 'HLT', asOf: '2017-01-03', until: '2017-01-04', shares: 1 / 3, part: 0.307 },
      { ticker: 'HLT' },
    ],
    note: 'One share of Park Hotels for five, one of Hilton Grand Vacations for ten, and a one-for-three reverse split on 2017-01-04',
  },
  {
    symbol: 'IBM',
    name: 'IBM',
    segments: [
      { ticker: 'IBM', asOf: '2021-11-03', until: '2021-11-04', part: 0.0418 },
      { ticker: 'IBM' },
    ],
    note: 'One share of Kyndryl for five was spun off on 2021-11-04',
  },
  {
    symbol: 'IP',
    name: 'International Paper',
    segments: [
      { ticker: 'IP', asOf: '2021-09-30', until: '2021-10-01', part: 0.0533 },
      { ticker: 'IP', asOf: '2026-12-04', until: '2026-12-07', part: 0.0893 },
      { ticker: 'IP' },
    ],
    note: 'One share of Sylvamo for eleven was spun off on 2021-10-01, and shares of its European packaging business on 2026-12-07',
  },
  {
    symbol: 'JCI',
    name: 'Johnson Controls',
    segments: [
      { ticker: 'JCI', asOf: '2016-10-28', until: '2016-10-31', part: 0.1014 },
      { ticker: 'JCI' },
    ],
    note: 'One share of Adient for ten was spun off on 2016-10-31',
  },
  {
    symbol: 'LH',
    name: 'Labcorp',
    segments: [
      { ticker: 'LH', asOf: '2023-06-30', until: '2023-07-03', part: 0.1499 },
      { ticker: 'LH' },
    ],
    note: 'One share of Fortrea for each was spun off on 2023-07-03',
  },
  {
    symbol: 'LKFN',
    name: 'Lakeland Financial',
    segments: [
      { ticker: 'LKFN', asOf: '2016-08-05', until: '2016-08-08', shares: 1.5 },
      { ticker: 'LKFN' },
    ],
    note: 'Three shares for two on 2016-08-08',
  },
  {
    symbol: 'MMM',
    name: '3M',
    segments: [
      { ticker: 'MMM', asOf: '2024-03-28', until: '2024-04-01', part: 0.1552 },
      { ticker: 'MMM' },
    ],
    note: 'One share of Solventum for four was spun off on 2024-04-01',
  },
  {
    symbol: 'MRK',
    name: 'Merck',
    segments: [
      { ticker: 'MRK', asOf: '2021-06-02', until: '2021-06-03', part: 0.0477 },
      { ticker: 'MRK' },
    ],
    note: 'One share of Organon for ten was spun off on 2021-06-03',
  },
  {
    symbol: 'O',
    name: 'Realty Income',
    segments: [
      { ticker: 'O', asOf: '2021-11-12', until: '2021-11-15', part: 0.0291 },
      { ticker: 'O' },
    ],
    note: 'One share of Orion Office for ten was spun off on 2021-11-15',
  },
  {
    symbol: 'PFE',
    name: 'Pfizer',
    segments: [
      { ticker: 'PFE', asOf: '2020-11-16', until: '2020-11-17', part: 0.0533 },
      { ticker: 'PFE' },
    ],
    note: '0.124079 shares of Viatris for each were given on 2020-11-17',
  },
  {
    symbol: 'PNR',
    name: 'Pentair',
    segments: [
      { ticker: 'PNR', asOf: '2018-04-30', until: '2018-05-01', part: 0.3364 },
      { ticker: 'PNR' },
    ],
    note: 'One share of nVent for each was spun off on 2018-05-01',
  },
  {
    symbol: 'TT',
    name: 'Trane Technologies',
    segments: [
      { ticker: 'IR', asOf: '2020-02-28', until: '2020-03-02', part: 0.2235 },
      { ticker: 'TT' },
    ],
    note: 'Ingersoll-Rand (IR) to 2020-02-28; 0.8824 shares of the new Ingersoll Rand for each were given',
  },
  {
    symbol: 'WDC',
    name: 'Western Digital',
    segments: [
      { ticker: 'WDC', asOf: '2025-02-21', until: '2025-02-24', part: 0.2484 },
      { ticker: 'WDC' },
    ],
    note: 'One share of Sandisk for three was spun off on 2025-02-24',
  },
  {
    symbol: 'WOR',
    name: 'Worthington Enterprises',
    segments: [
      { ticker: 'WOR', asOf: '2023-11-30', until: '2023-12-01', part: 0.3276 },
      { ticker: 'WOR' },
    ],
    note: 'One share of Worthington Steel for each was spun off on 2023-12-01',
  },
  {
    symbol: 'XRX',
    name: 'Xerox',
    segments: [
      { ticker: 'XRX', asOf: '2016-12-30', until: '2017-01-03', part: 0.2848 },
      { ticker: 'XRX' },
    ],
    note: 'One share of Conduent for five was spun off on 2017-01-03',
  },
  {
    symbol: 'ZBH',
    name: 'Zimmer Biomet',
    segments: [
      { ticker: 'ZBH', asOf: '2022-02-28', until: '2022-03-01', part: 0.0202 },
      { ticker: 'ZBH' },
    ],
    note: 'One share of ZimVie for ten was spun off on 2022-03-01',
  },
  {
    symbol: 'ZD',
    name: 'Ziff Davis',
    segments: [
      { ticker: 'JCOM', asOf: '2021-10-07', until: '2021-10-08', part: 0.1593 },
      { ticker: 'ZD' },
    ],
    note: 'J2 Global (JCOM) to 2021-10-07; one share of Consensus Cloud for three was spun off',
  },
  {
    symbol: 'CTXS',
    name: 'Citrix Systems',
    segments: [
      { ticker: 'CTXS', asOf: '2017-01-31', until: '2017-02-01', part: 0.2045 },
      { ticker: 'CTXS' },
    ],
    note: '0.171844 shares of LogMeIn for each were given on 2017-02-01',
  },
  {
    symbol: 'FDX',
    name: 'FedEx',
    segments: [
      { ticker: 'FDX', asOf: '2026-05-29', until: '2026-06-01', part: 0.1809 },
      { ticker: 'FDX' },
    ],
    note: 'One share of FedEx Freight for two was spun off on 2026-06-01',
  },
  {
    symbol: 'HON',
    name: 'Honeywell',
    segments: [
      { ticker: 'HON', asOf: '2026-06-26', until: '2026-06-29', shares: 1 / 2, part: 0.4915 },
      { ticker: 'HON' },
    ],
    note: 'One share of Honeywell Aerospace for two, and a one-for-two reverse split, on 2026-06-29',
  },
  {
    symbol: 'POST',
    name: 'Post Holdings',
    segments: [
      { ticker: 'POST', asOf: '2022-03-10', until: '2022-03-11', part: 0.3179 },
      { ticker: 'POST' },
    ],
    note: '1.267788 shares of BellRing Brands for each were given on 2022-03-11',
  },
  {
    symbol: 'YUM',
    name: 'Yum! Brands',
    segments: [
      { ticker: 'YUM', asOf: '2016-10-31', until: '2016-11-01', part: 0.3015 },
      { ticker: 'YUM' },
    ],
    note: 'One share of Yum China for each was spun off on 2016-11-01',
  },
  {
    symbol: 'ADS',
    name: 'Alliance Data Systems (to April 2022)',
    segments: [
      { ticker: 'ADS', asOf: '2021-11-05', until: '2021-11-08', part: 0.2075 },
      { ticker: 'ADS' },
    ],
    note: 'Shares of Loyalty Ventures were given on 2021-11-08; Bread Financial (BFH) from 2022-04-04',
  },
  {
    symbol: 'BFH',
    name: 'Bread Financial',
    segments: [
      { ticker: 'ADS', asOf: '2021-11-05', until: '2021-11-08', part: 0.2075 },
      { ticker: 'BFH' },
    ],
    note: 'Alliance Data Systems (ADS) then; shares of Loyalty Ventures were given on 2021-11-08',
  },
  {
    symbol: 'ALKS',
    name: 'Alkermes',
    segments: [
      { ticker: 'ALKS', asOf: '2023-11-15', until: '2023-11-16', part: 0.016 },
      { ticker: 'ALKS' },
    ],
    note: 'Shares of Mural Oncology were given on 2023-11-16',
  },
  {
    symbol: 'CENT',
    name: 'Central Garden & Pet',
    segments: [
      { ticker: 'CENT', asOf: '2024-02-08', until: '2024-02-09', part: 0.1781 },
      { ticker: 'CENT' },
    ],
    note: 'One share of class A (CENTA) for four was given on 2024-02-09',
  },
  {
    symbol: 'CTVA',
    name: 'Corteva',
    segments: [
      { ticker: 'CTVA', asOf: '2026-09-30', until: '2026-10-01', part: 0.8445 },
      { ticker: 'CTVA' },
    ],
    note: 'Shares of Vylor were given on 2026-10-01',
  },
  {
    symbol: 'FLEX',
    name: 'Flex',
    segments: [
      { ticker: 'FLEX', asOf: '2024-01-02', until: '2024-01-03', part: 0.254 },
      { ticker: 'FLEX' },
    ],
    note: 'Shares of Nextracker were given on 2024-01-03',
  },
  {
    symbol: 'LILA',
    name: 'Liberty Latin America, class A',
    segments: [
      { ticker: 'LILA', asOf: '2026-06-16', until: '2026-06-17', part: 0.2973 },
      { ticker: 'LILA' },
    ],
    note: 'Preferred shares (LILAP) were given on 2026-06-17',
  },
  {
    symbol: 'LILAK',
    name: 'Liberty Latin America, class C',
    segments: [
      { ticker: 'LILAK', asOf: '2026-06-16', until: '2026-06-17', part: 0.2993 },
      { ticker: 'LILAK' },
    ],
    note: 'Preferred shares (LILAP) were given on 2026-06-17',
  },
  {
    symbol: 'REZI',
    name: 'Resideo Technologies',
    segments: [
      { ticker: 'REZI', asOf: '2026-08-03', until: '2026-08-04', part: 0.2959 },
      { ticker: 'REZI' },
    ],
    note: 'Shares of ADI Global (ADIG) were given on 2026-08-04',
  },
  {
    symbol: 'LBTYA',
    name: 'Liberty Global, class A',
    segments: [
      { ticker: 'LBTYA', asOf: '2024-11-12', until: '2024-11-13', part: 0.4317 },
      { ticker: 'LBTYA' },
    ],
    note: 'One share of Sunrise for five was given on 2024-11-13',
  },
  {
    symbol: 'LBTYK',
    name: 'Liberty Global, class C',
    segments: [
      { ticker: 'LBTYK', asOf: '2024-11-12', until: '2024-11-13', part: 0.4254 },
      { ticker: 'LBTYK' },
    ],
    note: 'One share of Sunrise for five was given on 2024-11-13',
  },
  {
    symbol: 'MIDD',
    name: 'Middleby',
    segments: [
      { ticker: 'MIDD', asOf: '2026-07-06', until: '2026-07-07', part: 0.2081 },
      { ticker: 'MIDD' },
    ],
    note: 'Shares of its food processing business (MFP) were given on 2026-07-07',
  },
  {
    symbol: 'CBSH',
    name: 'Commerce Bancshares',
    segments: [
      // A stock dividend of 5% each December beside the quarterly one in cash. The feed leaves the shares
      // out and takes $1.05 off in most years.
      { ticker: 'CBSH', asOf: '2020-11-30', until: '2020-12-01', shares: 1.05, worth: 0.27 },
      { ticker: 'CBSH', asOf: '2021-11-30', until: '2021-12-01', shares: 1.05, worth: 0.2625 },
      { ticker: 'CBSH', asOf: '2022-11-30', until: '2022-12-01', shares: 1.05, worth: 0.265 },
      { ticker: 'CBSH', asOf: '2023-11-30', until: '2023-12-01', shares: 1.05, worth: 0.27 },
      { ticker: 'CBSH', asOf: '2024-12-02', until: '2024-12-03', shares: 1.05, worth: 0.27 },
      { ticker: 'CBSH', asOf: '2025-12-01', until: '2025-12-02', shares: 1.05, worth: 0.275 },
      { ticker: 'CBSH', asOf: '2026-11-30', until: '2026-12-01', shares: 1.05, worth: 0.275 },
      { ticker: 'CBSH' },
    ],
    note: 'A stock dividend of 5% every year',
  },
  {
    symbol: 'TR',
    name: 'Tootsie Roll Industries',
    segments: [
      { ticker: 'TR', asOf: '2026-03-04', until: '2026-03-05', shares: 1.03, worth: 0.09 },
      { ticker: 'TR' },
    ],
    note: 'A stock dividend of 3% on 2026-03-05, on the day of the one in cash',
  },
  {
    symbol: 'FOXA',
    name: 'Fox Corporation, class A',
    segments: [
      // 0.263183 of an old share became a third of a new one; the rest, priced as TFCFA that day, went
      // to Disney.
      { ticker: 'FOXA', asOf: '2019-03-18', until: '2019-03-19', shares: 1 / 3, part: 0.7314 },
      { ticker: 'FOXA' },
    ],
    note: '21st Century Fox to 2019-03-18, whose holders got a third of a share of the new company',
  },
  {
    symbol: 'FOX',
    name: 'Fox Corporation, class B',
    segments: [
      // 0.263183 of an old share became a third of a new one; the rest, priced as TFCF that day, went
      // to Disney.
      { ticker: 'FOX', asOf: '2019-03-18', until: '2019-03-19', shares: 1 / 3, part: 0.7349 },
      { ticker: 'FOX' },
    ],
    note: '21st Century Fox to 2019-03-18, whose holders got a third of a share of the new company',
  },
  {
    symbol: 'SKYD',
    name: 'Skydance',
    segments: [
      { ticker: 'SKYD', asOf: '2026-10-13', until: '2026-10-14', part: 0.2615 },
      { ticker: 'SKYD' },
    ],
    note: 'Warrants were given on 2026-10-14; Paramount Skydance (PSKY) to 2026-10-05',
  },
  {
    symbol: 'CNH',
    name: 'CNH Industrial',
    segments: [
      // One share of Iveco for five, which opened at 11.26 euros in Milan.
      { ticker: 'CNHI', asOf: '2021-12-31', until: '2022-01-03', part: 0.1327 },
      { ticker: 'CNH' },
    ],
    note: 'CNHI to 2024-05-17; Iveco Group was spun off on 2022-01-03',
  },
  {
    symbol: 'LMCA',
    name: 'Liberty Media, class A',
    segments: [
      // The feed has the last day before the exchange apart from the days before it.
      { ticker: 'LMCA', asOf: '2016-04-14', until: '2016-04-15' },
      { ticker: 'LMCA', asOf: '2016-04-15', until: '2016-04-18', shares: 1 / 4, part: 0.8747 },
      { ticker: 'LMCA' },
    ],
    note: 'One share of Liberty SiriusXM, a tenth of Liberty Braves and a quarter of the new Liberty Media for each on 2016-04-18',
  },
  {
    symbol: 'LMCK',
    name: 'Liberty Media, class C',
    segments: [
      { ticker: 'LMCK', asOf: '2016-04-15', until: '2016-04-18', shares: 1 / 4, part: 0.8756 },
      { ticker: 'LMCK' },
    ],
    note: 'The same as class A on 2016-04-18',
  },
  {
    symbol: 'DV',
    name: 'DoubleVerify',
    first: '2021-04-21',
    segments: [{ ticker: 'DV' }],
    note: 'Began on 2021-04-21; the feed gives DeVry for DV before',
  },
];

const bySymbol = new Map(PRICE_SOURCES.map((s) => [s.symbol, s]));

/** How a symbol's prices are read, when it is not simply by its ticker. */
export const priceSourceOf = (symbol: string): PriceSource | undefined => bySymbol.get(symbol);

/** Whether a symbol is this app's own name for a former company, which no feed or broker knows. */
export const isFormerCompany = (symbol: string): boolean => /^[A-Z]+\.\d{4}$/.test(symbol);
