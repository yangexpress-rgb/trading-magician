import Decimal from 'decimal.js';
import type { Bar } from './bars';
import { regularSession } from './calendar';

/**
 * Indicator-only instruments (Design v1.2 item 5, ADR 0042): indices such as
 * the CBOE Volatility Index that a strategy can watch but never trade. They
 * have the asset class `index` and the kind `indicator_only`; conditions,
 * ranking metrics and calculated expressions may read them, but no leg can
 * trade them, no order names them and no broker account routes them.
 */

/** The asset class of an index; every instrument of it is indicator-only. */
export const INDEX_ASSET_CLASS = 'index';

export type InstrumentKind = 'tradable' | 'indicator_only';

/** The badge shown wherever an indicator-only instrument appears. */
export const INDEX_BADGE = 'Index — not tradable';

/** Whether instruments of an asset class can only be watched, never traded. */
export function isIndicatorOnlyClass(assetClass: string): boolean {
  return assetClass === INDEX_ASSET_CLASS;
}

export interface IndexListing {
  symbol: string;
  displayName: string;
  venue: string;
  /** The provider whose feed carries its history, and its id there. */
  provider: string;
  providerId: string;
  /** What a person might type for it, upper case. */
  aliases: readonly string[];
  /** FRED's daily close series for it, the fallback when the provider is unreachable. */
  fredSeries?: string;
  /**
   * Where its daily history comes from (ADR 0146): `cboe` reads Cboe's free
   * history file first and FRED only when that fails; `fred` reads FRED as
   * the source itself (NDX: Cboe publishes no history file for it). Absent: `cboe`.
   */
  history?: 'cboe' | 'fred';
  /** Cboe's delayed-quote file for it (`_SPX`), read by the indices strip's poll (ADR 0146). */
  cboeQuoteId?: string;
  /** The data owner's display terms for it (see `IndexDataTerms`). */
  terms: IndexDataTerms;
  /**
   * Words of the display name a partial search must contain to find it, upper
   * case (N498): "VOLATILITY" finds the VIX, "FEAR" finds the Fear & Greed Index.
   */
  searchWords: readonly string[];
  /**
   * A platform series (ADR 0140): the app stores it once for everyone and
   * serves its bars from that table, with no data feed or route per person.
   */
  platform?: boolean;
  /**
   * The oldest value, in NYSE trading days before the decision day, a strategy
   * may read (ADR 0140); older reads as unknown. Absent: no limit (the VIX).
   */
  maxAgeTradingDays?: number;
}

/**
 * Licensing flag for an index's data (v1.2 review). CBOE owns the VIX: its
 * free history files and FRED's VIXCLS copy are published for display, but
 * showing them to paying customers or redistributing them (CSV exports
 * included) may need a Cboe data licence. `reviewed` stays false until
 * someone has read Cboe's current display terms for this use; the launch
 * checks (docs/launch-checks.md) list it, and every series carries `attribution`.
 */
export interface IndexDataTerms {
  owner: string;
  attribution: string;
  /** Whether Cboe's display terms have been reviewed for the app's use. */
  reviewed: boolean;
  note: string;
}

export const CBOE_DISPLAY_TERMS: IndexDataTerms = {
  owner: 'Cboe Global Markets',
  attribution: 'Source: Cboe Global Markets',
  reviewed: false,
  note:
    "Cboe's display terms for its free index history have not been reviewed for a paid service " +
    'or for redistribution. Review them, or license the data, before charging for VIX-based features.',
};

/**
 * CNN's Fear & Greed Index (brief v0.2 §8, ADR 0140). CNN publishes no API:
 * until December 2026 the worker read the JSON behind CNN's own page with
 * browser-like headers, and it no longer does (N806, ADR 0218). The stored days
 * stay for staging and Yong's own research only until a person has read CNN's
 * terms; the launch checks (docs/launch-checks.md) block any paid or
 * member-facing display until then.
 */
export const CNN_DISPLAY_TERMS: IndexDataTerms = {
  owner: 'CNN (Warner Bros. Discovery)',
  attribution: 'Source: CNN Fear & Greed Index',
  reviewed: false,
  note:
    "CNN's endpoint is unofficial and its terms restrict automated collection and redistribution. " +
    'They have not been read for this use: no paid or member-facing display of FNG until a person has.',
};

/**
 * The S&P 500 (ADR 0146). S&P Dow Jones Indices owns it; the app shows Cboe's
 * free close history and Cboe's 15-minute-delayed quote, with FRED's SP500
 * copy as the fallback. None of these terms has been read for the app's use.
 */
export const SPX_DISPLAY_TERMS: IndexDataTerms = {
  owner: 'S&P Dow Jones Indices',
  attribution: 'S&P 500 index: S&P Dow Jones Indices; data via Cboe Global Markets and FRED',
  reviewed: false,
  note:
    "S&P DJI's terms for showing the S&P 500, and Cboe's for its delayed quotes and history, have not " +
    'been read for this use: staging and personal research only until a person has (ADR 0146).',
};

/** The Nasdaq-100 (ADR 0146): Nasdaq owns it; FRED's NASDAQ100 closes and Cboe's delayed quote. */
export const NDX_DISPLAY_TERMS: IndexDataTerms = {
  owner: 'Nasdaq, Inc.',
  attribution: 'Nasdaq-100 index: Nasdaq, Inc.; data via FRED and Cboe Global Markets',
  reviewed: false,
  note:
    "Nasdaq's terms for showing the Nasdaq-100, and Cboe's for its delayed quotes, have not been read " +
    'for this use: staging and personal research only until a person has (ADR 0146).',
};

/**
 * The indices the app knows. VIX first: CBOE publishes its daily history for
 * free. Searching "VIX" finds this listing, never a VIX-futures ETF such as
 * VIXY or UVXY, which are different things with different values.
 */
export const INDEX_LISTINGS: readonly IndexListing[] = [
  {
    symbol: 'VIX',
    displayName: 'CBOE Volatility Index',
    venue: 'CBOE',
    provider: 'cboe',
    providerId: 'VIX',
    aliases: ['VIX', '^VIX', '$VIX', 'CBOE VIX', 'VOLATILITY INDEX', 'CBOE VOLATILITY INDEX'],
    fredSeries: 'VIXCLS',
    terms: CBOE_DISPLAY_TERMS,
    searchWords: ['VOLATILITY', 'VIX'],
    cboeQuoteId: '_VIX',
  },
  // SPX and NDX (ADR 0146). No bare "S&P 500" or "NASDAQ 100" alias: those
  // name the stock groups and SPY/QQQ searches, and an alias matches exactly.
  // Both list under the cboe provider and venue so the existing index route
  // serves them; the owner is in `terms`.
  {
    symbol: 'SPX',
    displayName: 'S&P 500 Index',
    venue: 'CBOE',
    provider: 'cboe',
    providerId: 'SPX',
    aliases: ['SPX', '^SPX', '.SPX', '$SPX', '^GSPC', 'S&P 500 INDEX', 'S&P500 INDEX'],
    fredSeries: 'SP500',
    terms: SPX_DISPLAY_TERMS,
    // The whole name: "index" alone or "S&P 500" alone must not find it.
    searchWords: ['S&P 500 INDEX'],
    cboeQuoteId: '_SPX',
  },
  {
    symbol: 'NDX',
    displayName: 'Nasdaq-100 Index',
    venue: 'CBOE',
    provider: 'cboe',
    providerId: 'NDX',
    aliases: ['NDX', '^NDX', '.NDX', '$NDX', 'NASDAQ 100 INDEX', 'NASDAQ-100 INDEX'],
    fredSeries: 'NASDAQ100',
    history: 'fred',
    terms: NDX_DISPLAY_TERMS,
    searchWords: ['NASDAQ-100 INDEX'],
    cboeQuoteId: '_NDX',
  },
  {
    symbol: 'FNG',
    displayName: 'CNN Fear & Greed Index',
    venue: 'CNN',
    provider: 'cnn',
    providerId: 'fearandgreed',
    aliases: [
      'FNG',
      'FEAR AND GREED',
      'FEAR & GREED',
      'FEAR&GREED',
      'CNN FEAR AND GREED',
      'CNN FEAR & GREED',
    ],
    terms: CNN_DISPLAY_TERMS,
    searchWords: ['FEAR', 'GREED'],
    platform: true,
    maxAgeTradingDays: 3,
  },
];

/** The index a search text names, if any: its symbol, an alias, or a word of its name. */
export function findIndexListing(text: string): IndexListing | undefined {
  const q = text.trim().toUpperCase().replace(/\s+/g, ' ');
  if (!q) return undefined;
  return INDEX_LISTINGS.find(
    (l) =>
      l.aliases.includes(q) ||
      (q.length >= 4 &&
        l.displayName.toUpperCase().includes(q) &&
        l.searchWords.some((w) => q.includes(w))),
  );
}

export function indexListingBySymbol(symbol: string): IndexListing | undefined {
  return INDEX_LISTINGS.find((l) => l.symbol === symbol);
}

/** Whether an index is a platform series the app serves itself (ADR 0140). */
export function isPlatformIndex(assetClass: string, symbol: string): boolean {
  return isIndicatorOnlyClass(assetClass) && indexListingBySymbol(symbol)?.platform === true;
}

// ---------------------------------------------------------------------------
// CBOE daily history

/** CBOE's free daily history files, one CSV per index; the worker's `CBOE_HISTORY_URL` overrides it. */
export const CBOE_HISTORY_URL = 'https://cdn.cboe.com/api/global/us_indices/daily_prices';

/** FRED's CSV download for a series; the worker's `FRED_CSV_URL` overrides it. */
export const FRED_CSV_URL = 'https://fred.stlouisfed.org/graph/fredgraph.csv';

export const fredSeriesQuery = (series: string) => `?id=${encodeURIComponent(series)}`;

export const cboeHistoryPath = (symbol: string) => `/${symbol}_History.csv`;

export interface CboeDay {
  /** `YYYY-MM-DD`. */
  date: string;
  open: string;
  high: string;
  low: string;
  close: string;
}

const NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * Whether a day's candle is possible: the high is the highest of open, low
 * and close, and the low the lowest. A row that breaks this is a bad row,
 * not a bar to repair.
 */
export function isPossibleCandle(d: CboeDay): boolean {
  const [o, h, l, c] = [d.open, d.high, d.low, d.close].map(Number) as [
    number,
    number,
    number,
    number,
  ];
  return h >= o && h >= c && h >= l && l <= o && l <= c;
}

/**
 * Parses CBOE's history CSV: a `DATE,OPEN,HIGH,LOW,CLOSE` header, or a
 * close-only `DATE,<SYMBOL>` header (the S&P 500's file, ADR 0146), and dates
 * written MM/DD/YYYY. `closeOnly` says the file had no open, high or low. Rows that don't parse, and rows with an impossible
 * candle (a high below the close, a low above the open, ...), are skipped and
 * counted. Early rows with only a close (before 1992) keep the close as the
 * open, high and low, so the bar is flat rather than zero.
 */
export function parseCboeHistory(csv: string): {
  days: CboeDay[];
  skipped: number;
  closeOnly: boolean;
} {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = (lines.shift() ?? '')
    .toUpperCase()
    .split(',')
    .map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const [iDate, iOpen, iHigh, iLow, named] = ['DATE', 'OPEN', 'HIGH', 'LOW', 'CLOSE'].map(col);
  // `DATE,SPX`: two columns, the second the close.
  const iClose = named !== undefined && named >= 0 ? named : header.length === 2 ? 1 : -1;
  const closeOnly = [iOpen, iHigh, iLow].every((i) => i === undefined || i < 0);
  if (iDate === undefined || iDate < 0 || iClose < 0) {
    throw new Error('The CBOE file has no DATE and CLOSE columns');
  }
  const days: CboeDay[] = [];
  let skipped = 0;
  for (const line of lines) {
    const cells = line.split(',').map((c) => c.trim());
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(cells[iDate] ?? '');
    const close = cells[iClose] ?? '';
    if (!m || !NUMBER.test(close) || Number(close) <= 0) {
      skipped++;
      continue;
    }
    const pick = (i: number | undefined) => {
      const v = i !== undefined && i >= 0 ? (cells[i] ?? '') : '';
      return NUMBER.test(v) && Number(v) > 0 ? v : close;
    };
    const day = {
      date: `${m[3]}-${(m[1] ?? '').padStart(2, '0')}-${(m[2] ?? '').padStart(2, '0')}`,
      open: pick(iOpen),
      high: pick(iHigh),
      low: pick(iLow),
      close,
    };
    if (!isPossibleCandle(day)) {
      skipped++;
      continue;
    }
    days.push(day);
  }
  return { days: uniqueDays(days), skipped, closeOnly };
}

function uniqueDays(days: CboeDay[]): CboeDay[] {
  days.sort((a, b) => a.date.localeCompare(b.date));
  // A date written twice: the later row wins.
  return days.filter((d, i) => days[i + 1]?.date !== d.date);
}

/**
 * Parses a FRED series CSV (`observation_date,<SERIES>` or the older
 * `DATE,<SERIES>`, dates YYYY-MM-DD, a blank or "." for a day with no value).
 * FRED has closes only, so each day is a flat bar: open, high and low equal
 * the close.
 */
export function parseFredSeries(csv: string): { days: CboeDay[]; skipped: number } {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = (lines.shift() ?? '').split(',').map((h) => h.trim().toUpperCase());
  if (header.length < 2 || !/^(OBSERVATION_DATE|DATE)$/.test(header[0] ?? '')) {
    throw new Error('The FRED file has no date column');
  }
  const days: CboeDay[] = [];
  let skipped = 0;
  for (const line of lines) {
    const [date = '', value = ''] = line.split(',').map((c) => c.trim());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      skipped++;
      continue;
    }
    // A holiday or a day without a value: no bar, nothing wrong.
    if (value === '' || value === '.') continue;
    if (!NUMBER.test(value) || Number(value) <= 0) {
      skipped++;
      continue;
    }
    days.push({ date, open: value, high: value, low: value, close: value });
  }
  return { days: uniqueDays(days), skipped };
}

/**
 * Parses a FRED series CSV into plain dated values (N322), keeping zero and
 * negative values (a yield-curve spread can be below zero), unlike
 * `parseFredSeries`, whose values are prices. A blank or "." is a day with no
 * value; a value that is not a number is skipped and counted.
 */
export function parseFredValues(csv: string): {
  days: { date: string; value: string }[];
  skipped: number;
} {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = (lines.shift() ?? '').split(',').map((h) => h.trim().toUpperCase());
  if (header.length < 2 || !/^(OBSERVATION_DATE|DATE)$/.test(header[0] ?? '')) {
    throw new Error('The FRED file has no date column');
  }
  const byDate = new Map<string, string>();
  let skipped = 0;
  for (const line of lines) {
    const [date = '', value = ''] = line.split(',').map((c) => c.trim());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      skipped++;
      continue;
    }
    if (value === '' || value === '.') continue;
    if (!NUMBER.test(value)) {
      skipped++;
      continue;
    }
    byDate.set(date, value);
  }
  const days = [...byDate]
    .map(([date, value]) => ({ date, value }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return { days, skipped };
}

/**
 * Daily bars from CBOE days, aligned to the US trading calendar (v1.2 item 5):
 * each bar spans that day's NYSE regular session, so it lines up with every
 * stock's daily bar. A value published on a day the exchange is closed is
 * dropped; a trading day CBOE has no value for simply has no bar, and the
 * engine then reads the most recent close on or before that day.
 */
export function cboeBars(
  days: readonly CboeDay[],
  from: string,
  to: string,
  now: Date,
): { bars: Bar[]; dropped: string[] } {
  const bars: Bar[] = [];
  const dropped: string[] = [];
  for (const d of days) {
    if (d.date < from || d.date > to) continue;
    const session = regularSession(d.date);
    if (!session) {
      dropped.push(d.date);
      continue;
    }
    if (Date.parse(session.close) > now.getTime()) continue;
    // Impossible candles were refused when the file was read.
    bars.push({
      start: session.open,
      end: session.close,
      open: new Decimal(d.open),
      high: new Decimal(d.high),
      low: new Decimal(d.low),
      close: new Decimal(d.close),
      volume: new Decimal(0),
    });
  }
  return { bars, dropped };
}
