/**
 * Dividends the price feed takes off twice (N916).
 *
 * After a reverse split or a reorganisation the feed lists one payment under the old and the new
 * CUSIP, and now and then once as regular and once as special. Its dividend-adjusted prices then
 * count it twice: Transdigm's $90 of 2025-09-02 lowered every earlier price by 12.9% instead of
 * 6.4%, which reads as a rise of 6.9% on a day that had none.
 *
 * Each entry is a stock, the ex-date, and the payment once as a part of the close before. Where the
 * feed's adjusted prices still take that part off twice, they get it taken off once; once the
 * feed has corrected itself its prices stay as they are. Two payments of one size on one day that were
 * both made are not listed (Ford 2025-02-18, Chord Energy 2023-11-13, Host Hotels 2026-12-31).
 * Applied in `sourcedData` in @tm/alpaca, so the app and the Mac Studio's market store agree.
 */
export type DoubledDividend = readonly [symbol: string, exDate: string, part: number];

export const DOUBLED_DIVIDENDS: readonly DoubledDividend[] = [
  ['ACV', '2020-12-10', 0.0052698],
  ['ACV', '2020-12-18', 0.01144357],
  ['ACV', '2021-01-13', 0.00491176],
  ['ADEA', '2020-05-19', 0.01294498],
  ['AIV', '2020-02-13', 0.00757996],
  ['AIV', '2020-05-14', 0.01196033],
  ['AIV', '2020-08-13', 0.01094793],
  ['APA', '2021-01-21', 0.00143102],
  ['APA', '2021-04-21', 0.00147059],
  ['ARR', '2023-01-13', 0.01628664],
  ['ARR', '2023-02-14', 0.01623377],
  ['ARR', '2023-03-14', 0.015625],
  ['ARR', '2023-04-14', 0.0152381],
  ['ARR', '2023-05-12', 0.01574803],
  ['ARR', '2023-06-14', 0.01520913],
  ['ARR', '2023-07-14', 0.01526718],
  ['ARR', '2023-08-14', 0.01581028],
  ['ARR', '2023-09-14', 0.01632653],
  ['AVNT', '2020-06-11', 0.00734761],
  ['BG', '2023-02-15', 0.0062525],
  ['BG', '2023-08-17', 0.00595452],
  ['BNL', '2020-12-30', 0.0127421],
  ['BNL', '2021-03-30', 0.01355014],
  ['CBH', '2020-12-10', 0.00461384],
  ['CBH', '2021-01-13', 0.0046371],
  ['CEN', '2020-03-17', 0.05988506],
  ['CEN', '2020-06-16', 0.02008929],
  ['CHIR', '2022-06-29', 0.00715629],
  ['CSR', '2019-09-13', 0.00972357],
  ['FIZZ', '2026-07-13', 0.09609698],
  ['FRO', '2022-09-15', 0.01130369],
  ['FRT', '2020-12-31', 0.0123428],
  ['FRT', '2021-03-15', 0.00960406],
  ['FRT', '2021-06-21', 0.00903743],
  ['FRT', '2021-09-21', 0.00907318],
  ['FRT', '2021-12-31', 0.00780338],
  ['GE', '2021-06-25', 0.00076046],
  ['LAZ', '2023-02-10', 0.01323802],
  ['LAZ', '2023-08-04', 0.01469292],
  ['LAZ', '2023-11-03', 0.01774308],
  ['LIN', '2023-03-13', 0.00373309],
  ['LU', '2023-04-05', 0.02180095],
  ['MRVL', '2021-04-08', 0.00119142],
  ['NBR', '2020-03-11', 0.02272727],
  ['NLY', '2021-06-29', 0.02393906],
  ['NLY', '2021-09-29', 0.02497162],
  ['NLY', '2021-12-30', 0.02679659],
  ['NLY', '2022-03-30', 0.02960969],
  ['NLY', '2022-06-29', 0.0355412],
  ['NLY', '2022-09-29', 0.04531411],
  ['QQQ', '2022-09-19', 0.00179234],
  ['RKT', '2025-03-20', 0.05369128],
  ['SLG', '2020-10-29', 0.00702214],
  ['SLG', '2020-11-27', 0.00486157],
  ['SLG', '2020-12-14', 0.03276003],
  ['SLG', '2021-01-28', 0.0045609],
  ['SLG', '2021-02-25', 0.00425624],
  ['SLG', '2021-03-30', 0.00424968],
  ['SLG', '2021-04-29', 0.00407552],
  ['SLG', '2021-05-27', 0.00389846],
  ['SLG', '2021-06-29', 0.00370964],
  ['SLG', '2021-07-29', 0.00397562],
  ['SLG', '2021-08-30', 0.00427725],
  ['SLG', '2021-09-29', 0.00413497],
  ['SLG', '2021-10-28', 0.00431559],
  ['SLG', '2022-01-28', 0.00444254],
  ['STX', '2021-05-11', 0.00744527],
  ['TDG', '2025-09-02', 0.06433718],
  ['TEN', '2020-06-19', 0.0297619],
  ['TPL', '2020-12-10', 0.01464386],
  ['TRST', '2021-06-03', 0.00909303],
  ['UFPI', '2020-05-29', 0.00277469],
  ['VNOM', '2023-03-02', 0.01638248],
  ['VNOM', '2023-05-10', 0.01217712],
  ['XEL', '2024-06-14', 0.01007545],
  ['XLF', '2016-03-18', 0.00543504],
  ['XLF', '2016-06-17', 0.00532295],
  ['XLF', '2016-09-16', 0.00477006],
];

const bySymbol = new Map<string, DoubledDividend[]>();
for (const d of DOUBLED_DIVIDENDS) bySymbol.set(d[0], [...(bySymbol.get(d[0]) ?? []), d]);

/** A stock's dividends that the feed takes off twice; undefined when it has none. */
export const doubledDividendsOf = (symbol: string): readonly DoubledDividend[] | undefined =>
  bySymbol.get(symbol);

/**
 * What the dividend-adjusted prices before an ex-date are multiplied by to count the payment once,
 * from the step they take there. The feed takes a payment off by (1 − part), as often as it lists
 * it: the Financial Select fund's of 2016-03-18 three times. 1 when it is taken off once or not at all.
 */
export function undoubled(step: number, part: number): number {
  const times = Math.log(step) / Math.log(1 - part);
  return times > 1.5 && times < 3.5 ? (1 - part) / step : 1;
}
