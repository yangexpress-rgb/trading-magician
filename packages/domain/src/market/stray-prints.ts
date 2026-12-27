/**
 * Daily bars whose high or low no trade of the day made (N912).
 *
 * A daily bar of the price feed can keep a print that was cancelled or reported in error, while the
 * minute bars of the same day leave it out: NVIDIA's bar of 2024-06-10, the day of its ten-for-one
 * split, has a high of $195.95, and no minute of that day traded above $123.10. Such a price
 * widens the day's range, moves the 52-week high or low, and fills orders nobody could have filled.
 *
 * Each entry is a stock, a day, the side that is wrong, and how far it lies beyond every minute of
 * the day, before and after hours and the closing auction included: the daily high over the minutes'
 * highest price, or the minutes' lowest price over the daily low. Listed from 5% on (the owner's
 * choice, 2026-12-27), on days with at least half the session's minutes. The daily prices stay the
 * feed's: only the wrong side is brought back to the minutes' own. Found by `compare --minute-days`
 * in the Mac Studio's market store. Both the app and that store read bars through `sourcedData` in
 * @tm/alpaca, so both correct the same days.
 */

export type StraySide = 'high' | 'low';
/** The symbol, the day, the side, and how many times too far out it is. */
export type StrayPrint = readonly [symbol: string, day: string, side: StraySide, off: number];

export const STRAY_PRINTS: readonly StrayPrint[] = [
  ['ANSS', '2022-03-04', 'low', 1.197267],
  ['AUB', '2016-07-21', 'low', 1.091273],
  ['BE', '2026-03-27', 'high', 1.087181],
  ['BMY', '2019-05-01', 'high', 1.06262],
  ['BT', '2019-08-12', 'high', 1.095595],
  ['CCL', '2022-08-24', 'high', 1.082016],
  ['CENTA', '2016-06-02', 'low', 1.069267],
  ['CFR', '2026-06-12', 'low', 1.054382],
  ['CLF', '2017-03-16', 'low', 1.067816],
  ['CLF', '2022-04-06', 'low', 1.112727],
  ['CSCO', '2026-08-05', 'low', 1.053795],
  ['DIOD', '2025-10-22', 'low', 1.1148],
  ['DISCA', '2018-09-11', 'low', 1.06874],
  ['DUK', '2016-09-14', 'high', 1.09811],
  ['ECHO', '2017-04-04', 'low', 1.050008],
  ['ENSG', '2017-04-20', 'low', 1.097849],
  ['EQT', '2026-03-17', 'low', 1.077731],
  ['FLEX', '2017-11-09', 'low', 1.052295],
  ['GE', '2019-08-16', 'high', 1.111364],
  ['GILD', '2025-04-23', 'low', 1.058296],
  ['GILD', '2025-04-25', 'low', 1.081932],
  ['GLD', '2026-02-26', 'low', 1.066035],
  ['GPOR', '2017-07-11', 'low', 1.066038],
  ['HFWA', '2017-07-31', 'low', 1.072699],
  ['HQY', '2016-05-25', 'low', 1.103774],
  ['HWC', '2025-12-22', 'low', 1.05917],
  ['HWC', '2026-10-14', 'low', 1.053918],
  ['IBM', '2019-08-16', 'high', 1.075266],
  ['ITRI', '2016-07-11', 'low', 1.065055],
  ['JNPR', '2022-01-31', 'low', 1.0566],
  ['KHC', '2020-03-26', 'high', 1.10004],
  ['LBRT', '2024-10-21', 'high', 1.144376],
  ['LKFN', '2020-04-09', 'low', 1.073566],
  ['LNT', '2018-01-03', 'high', 1.126881],
  ['LNTH', '2018-04-11', 'low', 1.066869],
  ['LSXMK', '2016-04-28', 'high', 1.055917],
  ['LUMN', '2023-01-24', 'high', 1.052721],
  ['META', '2016-06-02', 'high', 1.135298],
  ['META', '2025-12-12', 'high', 1.089071],
  ['MKSI', '2026-06-08', 'high', 1.06225],
  ['MO', '2023-01-24', 'high', 1.052664],
  ['MPC', '2020-06-26', 'high', 1.055405],
  ['MRCY', '2016-10-18', 'low', 1.070372],
  ['MRK', '2021-06-11', 'low', 4.934726],
  ['MRO', '2023-01-24', 'high', 1.052734],
  ['NEM', '2023-01-24', 'high', 1.052558],
  ['NKE', '2023-01-24', 'low', 1.050018],
  ['NMIH', '2016-10-04', 'low', 1.051966],
  ['NVDA', '2024-06-10', 'high', 1.591795],
  ['OLLI', '2025-11-18', 'low', 1.2025],
  ['OMCL', '2026-01-13', 'high', 1.057692],
  ['PATK', '2017-07-27', 'high', 1.070831],
  ['PCH', '2016-07-12', 'low', 1.090276],
  ['PEB', '2026-10-14', 'low', 1.11261],
  ['PRIM', '2016-11-10', 'low', 1.07256],
  ['SAIA', '2017-08-01', 'high', 1.058394],
  ['SCSC', '2026-04-27', 'low', 1.066825],
  ['SHOP', '2023-01-24', 'high', 1.096264],
  ['SIGI', '2017-09-11', 'low', 1.068335],
  ['SJM', '2017-10-09', 'high', 1.050731],
  ['SLV', '2026-02-26', 'low', 1.064442],
  ['SMPL', '2018-01-09', 'low', 1.112],
  ['SUN', '2020-08-24', 'high', 1.098262],
  ['TSLA', '2021-03-01', 'high', 1.202029],
  ['TSLA', '2021-03-04', 'high', 1.307413],
  ['TSM', '2023-01-24', 'high', 1.08602],
  ['TSM', '2026-02-12', 'low', 1.130798],
  ['TT', '2023-01-24', 'high', 1.052615],
  ['UAA', '2016-08-22', 'high', 1.102812],
  ['UCB', '2018-02-07', 'low', 1.086909],
  ['UCTT', '2016-10-20', 'low', 1.078347],
  ['UCTT', '2024-08-08', 'high', 1.09559],
  ['UMBF', '2026-06-16', 'low', 1.076751],
  ['V', '2023-01-24', 'high', 1.052636],
  ['VECO', '2017-05-05', 'low', 1.050172],
  ['VRRM', '2020-06-11', 'high', 1.096322],
  ['VZ', '2026-01-08', 'low', 3.779705],
  ['WBA', '2016-12-22', 'high', 1.19767],
  ['WFC', '2021-02-08', 'low', 1.061098],
  ['WMT', '2023-01-24', 'high', 1.052604],
  ['XLF', '2017-03-17', 'low', 1.105909],
  ['ZD', '2016-11-22', 'low', 1.056031],
];

const bySymbol = new Map<string, Map<string, StrayPrint[]>>();
for (const p of STRAY_PRINTS) {
  const days = bySymbol.get(p[0]) ?? new Map<string, StrayPrint[]>();
  days.set(p[1], [...(days.get(p[1]) ?? []), p]);
  bySymbol.set(p[0], days);
}

/** A stock's wrong highs and lows by day; undefined when it has none. */
export const strayPrintsOf = (symbol: string): ReadonlyMap<string, StrayPrint[]> | undefined =>
  bySymbol.get(symbol);

/** How far a corrected high may lie under the open or close, for auctions the minutes miss. */
const BODY = 0.01;

/**
 * A day's high or low with its stray print taken off. The day's open and close lie within its
 * range, so where the price would fall inside them the feed has corrected its bar meanwhile: then
 * the price is left as it is.
 */
export function withoutStray(
  bar: { o: number; h: number; l: number; c: number },
  side: StraySide,
  off: number,
  round: (price: number) => number,
): number {
  const top = Math.max(bar.o, bar.c);
  const bottom = Math.min(bar.o, bar.c);
  if (side === 'high') {
    const high = bar.h / off;
    return high < top * (1 - BODY) ? bar.h : Math.max(round(high), top);
  }
  const low = bar.l * off;
  return low > bottom * (1 + BODY) ? bar.l : Math.min(round(low), bottom);
}
