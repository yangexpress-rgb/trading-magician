import Decimal from 'decimal.js';
import { zonedWallTimeToIso } from '../time';
import type { Bar } from './bars';
import { isTradingDay, nyDate, regularSession, tradingDaysBetween } from './calendar';

/**
 * CNN's Fear & Greed Index as a stored platform series (Fear & Greed brief
 * v0.2, ADR 0140). The worker reads CNN's dataviz endpoint once each evening
 * and stores each trading day's final score once; strategies read it as the
 * daily bars of the indicator-only index FNG, and the Research › Sentiment tab
 * shows it. Nothing here calls CNN.
 *
 * What the step-0 spike found on 2026-12-01 (brief v0.2 corrections):
 * - every history point but the last is dated midnight UTC of its trading day,
 *   so a point's day is the UTC date of `x` (its New York date is a day early);
 * - the point dated today is today's still-moving value, and the last point
 *   repeats it with the real time: neither is ever stored as a day;
 * - CNN lists some NYSE holidays (Thanksgiving 2026): they are dropped;
 * - `previous_close` matches no history point (CNN snapshots it near the
 *   close and revises the day afterwards), but `previous_1_week`, `_1_month`
 *   and `_1_year` each equal a stored day exactly;
 * - the nine component keys carry a 0–100 score for now only; their history
 *   holds raw inputs (S&P 500 level, put/call ratio, ...), so component scores
 *   exist from the first poll on.
 */

export const FNG_SYMBOL = 'FNG';
export const FNG_SERIES = 'cnn_fear_greed';

export const CNN_FNG_URL = 'https://production.dataviz.cnn.io/index/fearandgreed/graphdata';

/**
 * The headers without which CNN answers 418 "You're a bot" (brief v0.2 §2, §8):
 * the server presents itself as CNN's own page. Yong's decision, recorded in
 * ADR 0140: staging and his own research only until CNN's terms are read.
 */
export const CNN_FNG_HEADERS: Readonly<Record<string, string>> = {
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  referer: 'https://www.cnn.com/markets/fear-and-greed',
  origin: 'https://www.cnn.com',
  accept: 'application/json',
};

/**
 * When a trading day's value counts as final and known, New York time (brief
 * v0.2 §3): the evening poll runs then, and each FNG daily bar ends then, so a
 * strategy deciding before it, a daily one at the 16:00 close included, reads
 * the previous day in back tests and live alike.
 */
export const FNG_PUBLISH_AT = '18:00';
/** The retry the morning after an evening poll that failed (brief v0.2 §4). */
export const FNG_RETRY_AT = '08:00';
/** A value older than this many NYSE trading days at decision time reads unknown (§5). */
export const FNG_MAX_AGE_TRADING_DAYS = 3;
/** How far back the one-time backfill asks; CNN refuses much older starts (spike: 2018 → 500). */
export const FNG_BACKFILL_YEARS = 5;

export type FngRating = 'extreme fear' | 'fear' | 'neutral' | 'greed' | 'extreme greed';
export const FNG_RATINGS: readonly FngRating[] = [
  'extreme fear',
  'fear',
  'neutral',
  'greed',
  'extreme greed',
];

/** The standard bands, for a score CNN gave no rating word for. */
export function fngRatingOf(score: number): FngRating {
  if (score < 25) return 'extreme fear';
  if (score < 45) return 'fear';
  if (score <= 55) return 'neutral';
  if (score < 75) return 'greed';
  return 'extreme greed';
}

/**
 * The payload's component keys (nine, spike finding b) and the seven
 * indicators the tab shows: momentum and volatility each arrive as a pair
 * that carries one score.
 */
export const FNG_COMPONENT_KEYS = [
  'market_momentum_sp500',
  'market_momentum_sp125',
  'stock_price_strength',
  'stock_price_breadth',
  'put_call_options',
  'market_volatility_vix',
  'market_volatility_vix_50',
  'junk_bond_demand',
  'safe_haven_demand',
] as const;
export type FngComponentKey = (typeof FNG_COMPONENT_KEYS)[number];

export const FNG_INDICATORS: readonly { id: FngComponentKey; label: string; what: string }[] = [
  {
    id: 'market_momentum_sp500',
    label: 'Market momentum',
    what: 'The S&P 500 against its 125-day moving average',
  },
  {
    id: 'stock_price_strength',
    label: 'Stock price strength',
    what: 'Stocks at 52-week highs against those at 52-week lows',
  },
  {
    id: 'stock_price_breadth',
    label: 'Stock price breadth',
    what: 'Volume in rising stocks against falling ones (McClellan volume summation)',
  },
  { id: 'put_call_options', label: 'Put and call options', what: 'The 5-day put/call ratio' },
  {
    id: 'market_volatility_vix',
    label: 'Market volatility',
    what: 'The VIX against its 50-day moving average',
  },
  {
    id: 'safe_haven_demand',
    label: 'Safe haven demand',
    what: 'Stock returns against Treasury bond returns over 20 days',
  },
  {
    id: 'junk_bond_demand',
    label: 'Junk bond demand',
    what: 'The yield spread of junk bonds over investment grade',
  },
];

export interface FngComponent {
  score: number;
  rating: FngRating;
  /** UTC ISO instant CNN stamped the score with. */
  at: string;
}

export interface FngReading {
  score: number;
  rating: FngRating;
  /** UTC ISO instant of CNN's headline reading. */
  at: string;
  previousClose: number;
  previous1Week: number;
  previous1Month: number;
  previous1Year: number;
  components: Partial<Record<FngComponentKey, FngComponent>>;
}

export interface FngDay {
  /** The trading day, `YYYY-MM-DD`. */
  date: string;
  score: number;
  rating: FngRating;
}

export interface ParsedFng {
  reading: FngReading;
  /**
   * Every dated history point on an NYSE trading day, oldest first, without
   * the last point (the live reading stamped with the real time). The point
   * dated today is still moving until its publication time: `finalDays` keeps
   * only the days that are final.
   */
  days: FngDay[];
  /** History dates CNN lists that the NYSE was closed on, dropped. */
  droppedDates: string[];
}

export class FngShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FngShapeError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function score(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100)
    throw new FngShapeError(`${where} is not a score from 0 to 100`);
  return v;
}

function rating(v: unknown, s: number, where: string): FngRating {
  if (v === undefined || v === null) return fngRatingOf(s);
  if (typeof v !== 'string') throw new FngShapeError(`${where} is not a rating word`);
  const r = v.trim().toLowerCase();
  if (!(FNG_RATINGS as readonly string[]).includes(r))
    throw new FngShapeError(`${where} is an unknown rating "${v.slice(0, 30)}"`);
  return r as FngRating;
}

function instant(v: unknown, where: string): string {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new FngShapeError(`${where} is not a time`);
  return new Date(ms).toISOString();
}

/** Points expected per year of history; far fewer means the series is not what we expect. */
const MIN_POINTS_PER_YEAR = 200;

/**
 * Parses CNN's graphdata payload strictly (brief v0.2 §2): any missing field,
 * score outside 0–100 (0 itself is allowed), unparseable time or thin history
 * refuses the whole payload, so nothing is stored from it.
 */
export function parseFng(json: unknown, now: Date): ParsedFng {
  if (!isObject(json)) throw new FngShapeError('The payload is not a JSON object');
  const fg = json.fear_and_greed;
  if (!isObject(fg)) throw new FngShapeError('fear_and_greed is missing');
  const headline = score(fg.score, 'fear_and_greed.score');
  const reading: FngReading = {
    score: headline,
    rating: rating(fg.rating, headline, 'fear_and_greed.rating'),
    at: instant(fg.timestamp, 'fear_and_greed.timestamp'),
    previousClose: score(fg.previous_close, 'fear_and_greed.previous_close'),
    previous1Week: score(fg.previous_1_week, 'fear_and_greed.previous_1_week'),
    previous1Month: score(fg.previous_1_month, 'fear_and_greed.previous_1_month'),
    previous1Year: score(fg.previous_1_year, 'fear_and_greed.previous_1_year'),
    components: {},
  };
  for (const key of FNG_COMPONENT_KEYS) {
    const c = json[key];
    if (!isObject(c)) throw new FngShapeError(`${key} is missing`);
    const s = score(c.score, `${key}.score`);
    reading.components[key] = {
      score: s,
      rating: rating(c.rating, s, `${key}.rating`),
      at: instant(c.timestamp, `${key}.timestamp`),
    };
  }
  const hist = json.fear_and_greed_historical;
  if (!isObject(hist) || !Array.isArray(hist.data))
    throw new FngShapeError('fear_and_greed_historical.data is missing');
  const points = hist.data as unknown[];
  if (points.length < 2) throw new FngShapeError('The history is empty');
  const byDate = new Map<string, FngDay>();
  const droppedDates: string[] = [];
  let firstMs = Infinity;
  let lastMs = -Infinity;
  for (const [i, p] of points.entries()) {
    if (!isObject(p)) throw new FngShapeError(`History point ${i} is not an object`);
    if (typeof p.x !== 'number' || !Number.isFinite(p.x))
      throw new FngShapeError(`History point ${i} has no time`);
    const y = score(p.y, `History point ${i}`);
    firstMs = Math.min(firstMs, p.x);
    lastMs = Math.max(lastMs, p.x);
    // The last point is the live reading stamped with the real time.
    if (i === points.length - 1) continue;
    const iso = new Date(p.x).toISOString();
    if (!iso.endsWith('T00:00:00.000Z'))
      throw new FngShapeError(`History point ${i} is not dated at midnight UTC (${iso})`);
    const date = iso.slice(0, 10);
    // A day whose value is still moving (today's, before its publication time) stays
    // in this list; `finalDays` decides what is stored.
    if (Date.parse(iso) > now.getTime() + 86_400_000)
      throw new FngShapeError(`History point ${i} is dated in the future (${date})`);
    if (!isTradingDay(date)) {
      droppedDates.push(date);
      continue;
    }
    byDate.set(date, { date, score: y, rating: rating(p.rating, y, `History point ${i}`) });
  }
  const years = Math.max((lastMs - firstMs) / (365.25 * 86_400_000), 1 / 12);
  if (points.length < Math.min(MIN_POINTS_PER_YEAR * years, MIN_POINTS_PER_YEAR) * 0.8)
    throw new FngShapeError(
      `The history has ${points.length} points over ${years.toFixed(1)} years, too few for daily data`,
    );
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { reading, days, droppedDates };
}

/** The instant trading day `date`'s value becomes known: `FNG_PUBLISH_AT` New York that day. */
export function fngPublishInstant(date: string): string {
  const iso = zonedWallTimeToIso(`${date}T${FNG_PUBLISH_AT}:00`, 'America/New_York');
  if (!iso) throw new Error(`No publication time for ${date}`);
  return new Date(iso).toISOString();
}

/**
 * The days of a parsed payload that are final at `now`: those whose
 * publication time has passed. Before it, today's (or the last trading day's)
 * value may still move, and a stored day is never rewritten.
 */
export function finalDays(days: readonly FngDay[], now: Date): FngDay[] {
  const t = now.getTime();
  return days.filter((d) => Date.parse(fngPublishInstant(d.date)) <= t);
}

/**
 * Checks a parsed payload against itself (acceptance check 2, as restated by
 * the spike): `previous_1_week`, `_1_month` and `_1_year` must each equal the
 * score of some listed day. Returns the comparisons that found no day.
 */
export function fngAlignmentProblems(p: ParsedFng): string[] {
  const scores = new Set(p.days.map((d) => d.score));
  const problems: string[] = [];
  for (const [name, v] of [
    ['previous_1_week', p.reading.previous1Week],
    ['previous_1_month', p.reading.previous1Month],
    ['previous_1_year', p.reading.previous1Year],
  ] as const) {
    if (!scores.has(v)) problems.push(name);
  }
  return problems;
}

export interface StoredFngDay {
  date: string;
  score: string;
  rating: string;
  /**
   * When the value became known (brief v0.2 §3): its publication time for a
   * backfilled day; for a day a poll stored, the later of that and when the
   * poll stored it (a failed evening poll recovered the next morning is
   * known from the morning, never backdated).
   */
  knownAt: string;
}

/** `knownAt` for a day a poll stores at `fetchedAt` (the backfill uses the publication time). */
export function fngKnownAt(date: string, fetchedAt: Date, backfill: boolean): string {
  const publish = fngPublishInstant(date);
  if (backfill) return publish;
  return fetchedAt.getTime() > Date.parse(publish) ? fetchedAt.toISOString() : publish;
}

/**
 * Daily bars from stored days (brief v0.2 §3): each spans its NYSE session's
 * open for charts but ends when the value became known, so the engine never
 * reads a day before 18:00 New York on it. One value a day, so open, high,
 * low and close are the score.
 */
export function fngBars(days: readonly StoredFngDay[], from: string, to: string, now: Date): Bar[] {
  const bars: Bar[] = [];
  for (const d of days) {
    if (d.date < from || d.date > to) continue;
    const session = regularSession(d.date);
    if (!session) continue;
    const end = new Date(d.knownAt).toISOString();
    if (Date.parse(end) > now.getTime()) continue;
    const v = new Decimal(d.score);
    bars.push({
      start: session.open,
      end,
      open: v,
      high: v,
      low: v,
      close: v,
      volume: new Decimal(0),
    });
  }
  return bars;
}

/**
 * The last trading day whose value should be in by `now`: today once its
 * publication time has passed, else the trading day before.
 */
export function latestExpectedFngDay(now: Date): string {
  let d = nyDate(now);
  if (!(isTradingDay(d) && Date.parse(fngPublishInstant(d)) <= now.getTime())) {
    do {
      d = new Date(Date.parse(`${d}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    } while (!isTradingDay(d));
  }
  return d;
}

/** The tab's stale marker (§6): the newest stored day is older than the latest that should be in. */
export function isFngStale(latestStored: string | undefined, now: Date): boolean {
  return !latestStored || latestStored < latestExpectedFngDay(now);
}

/**
 * Whether a value from trading day `valueDate` may still be read on `onDate`
 * (§5): no more than `FNG_MAX_AGE_TRADING_DAYS` trading days old.
 */
export function fngFreshEnough(
  valueDate: string,
  onDate: string,
  maxAge = FNG_MAX_AGE_TRADING_DAYS,
) {
  return tradingDaysBetween(valueDate, onDate) <= maxAge;
}

/** How long after the publication time the evening poll may take before F&G counts as behind. */
export const FNG_POLL_GRACE_MS = 15 * 60_000;

/** How current the stored F&G is (mood chart brief v0.2 §4, N505). */
export type FngFreshness = 'current' | 'behind' | 'too_old' | 'none';

/**
 * The two freshness states the Sentiment tab names: Behind once an expected
 * day is missing (the reading still shows in full colour), Too old once the
 * newest reading is more than 3 trading days old, where strategies read FNG
 * as unknown (it shows greyed).
 */
export function fngFreshness(latestStored: string | undefined, now: Date): FngFreshness {
  if (!latestStored) return 'none';
  if (!fngFreshEnough(latestStored, nyDate(now))) return 'too_old';
  // The evening poll lands a minute or so after the publication time: no Behind in between.
  return isFngStale(latestStored, new Date(now.getTime() - FNG_POLL_GRACE_MS))
    ? 'behind'
    : 'current';
}
