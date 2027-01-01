import { z } from 'zod';

/**
 * The Mac Studio market-data store's coverage summary (ADR 0223, spec rule L4,
 * N816). The store pushes it outbound through the Local Companion's push
 * channel after each nightly update and backfill pass; the app keeps the
 * latest summaries and a short history, and Admin › Market data store shows
 * them. Figures only: no price ever leaves the Studio in this push.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = (max: number) => z.string().max(max);

/** Datasets in one summary (daily, 1-minute and options daily bars, actions, factors, mirrors…). */
export const MARKET_STORE_MAX_DATASETS = 60;
/** Gaps listed per dataset; the count says how many there are in all. */
export const MARKET_STORE_GAP_SAMPLE_MAX = 200;
/** Known events listed per dataset (N835); the count says how many there are in all. */
export const MARKET_STORE_KNOWN_MAX = 1_000;
/** Differences listed in one price check (N849); the count says how many bars differ in all. */
export const MARKET_STORE_DIFFERENCES_MAX = 200;
/** Summaries kept per pairing: the latest and a short history. */
export const MARKET_STORE_COVERAGE_KEEP = 60;

/** One missing stretch: a symbol (or the whole dataset when null) and the days missing. */
export const MarketStoreGap = z.object({
  symbol: text(40).nullable(),
  from: day,
  to: day,
  /** Trading days missing in from..to. */
  days: z.number().int().min(1).optional(),
});
export type MarketStoreGap = z.infer<typeof MarketStoreGap>;

/** An event the store knows it could not use, e.g. a spin-off with no price for the new company. */
export const MarketStoreKnownEvent = z.object({
  symbol: text(40),
  day,
  /** What happened, e.g. "spin-off". */
  event: text(120).min(1),
  /** Why it could not be used, in one line and without prices. */
  reason: text(200).min(1),
  /** Whether a bar the store holds would be adjusted by it. */
  affectsBars: z.boolean(),
});
export type MarketStoreKnownEvent = z.infer<typeof MarketStoreKnownEvent>;

export const MarketStoreDatasetCoverage = z.object({
  /** Stable id, e.g. daily_bars, minute_bars, option_daily_bars, corporate_actions, mirror_earnings. */
  id: z.string().regex(/^[a-z0-9_]{1,40}$/),
  /** What the page shows, e.g. "Daily bars (raw)". */
  label: text(120).min(1),
  /** Where the rows came from, e.g. "alpaca"; "core" for the mirror of Core's inputs. */
  vendor: text(40).min(1),
  /** The vendor's feed, e.g. "sip" or "opra"; null when it has none. */
  feed: text(40).nullable(),
  symbols: z.number().int().min(0),
  rows: z.number().int().min(0),
  firstDay: day.nullable(),
  lastDay: day.nullable(),
  /** The last day the dataset is complete through (every symbol it should hold). */
  dataThrough: day.nullable(),
  /** When the store last wrote this dataset. */
  updatedAt: z.iso.datetime({ offset: true }).nullable(),
  /** N911: its tables' size on disk, indexes included; absent from a store older than this. */
  bytes: z.number().int().min(0).nullable().optional(),
  /** Stretches of trading days missing inside first..last, counted over every symbol. */
  gapCount: z.number().int().min(0),
  gapSample: z.array(MarketStoreGap).max(MARKET_STORE_GAP_SAMPLE_MAX),
  /** Events the store could not use (N835): how many, and a list. */
  knownCount: z.number().int().min(0).optional(),
  known: z.array(MarketStoreKnownEvent).max(MARKET_STORE_KNOWN_MAX).optional(),
  /** The dataset's own version where it has one (e.g. a factor table's re-adjustment stamp). */
  version: text(80).nullable().optional(),
  /** One plain line from the store, e.g. why a dataset is behind. */
  note: text(400).nullable().optional(),
});
export type MarketStoreDatasetCoverage = z.infer<typeof MarketStoreDatasetCoverage>;

/** How many bars of one size a price check compared, and how many the store reproduced (N849). */
export const MarketStorePriceCount = z.object({
  stocks: z.number().int().min(0),
  bars: z.number().int().min(0),
  reproduced: z.number().int().min(0),
  /** Of the bars compared, those a split or dividend changes: only they test the rounding rule. */
  adjustedBars: z.number().int().min(0),
});
export type MarketStorePriceCount = z.infer<typeof MarketStorePriceCount>;

/** One stock whose bars differ from Alpaca's, without the prices (N849). */
export const MarketStorePriceDifference = z.object({
  symbol: text(40).min(1),
  series: z.enum(['1d', '5m']),
  adjustment: z.enum(['split', 'all']),
  bars: z.number().int().min(1),
  /** The first bar that differs. */
  first: z.iso.datetime({ offset: true }),
  /**
   * Why, when it is known (N929): Alpaca re-adjusted the stock's whole history for this event and
   * the store has not counted it yet. Absent when the cause is not known.
   */
  cause: z.object({ kind: z.literal('readjusted'), event: text(60).min(1), day }).optional(),
});
export type MarketStorePriceDifference = z.infer<typeof MarketStorePriceDifference>;

/**
 * What differs in plain words (N929): the stocks Alpaca re-adjusted for an event the store counts
 * with its next update, by event, and the others by name. Null when nothing differs.
 */
export function differencesInWords(
  differences: readonly MarketStorePriceDifference[],
): string | null {
  const groups = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  for (const d of differences)
    if (d.cause) {
      const key = `${d.cause.event} on ${d.cause.day}`;
      groups.set(key, (groups.get(key) ?? new Set()).add(d.symbol));
    } else unknown.add(d.symbol);
  const names = (s: ReadonlySet<string>) =>
    [...s].slice(0, 10).join(', ') + (s.size > 10 ? ` and ${s.size - 10} more` : '');
  const stocks = (s: ReadonlySet<string>) => `${s.size} ${s.size === 1 ? 'stock' : 'stocks'}`;
  const known = [...groups].map(
    ([event, s]) =>
      `Alpaca re-adjusted ${stocks(s)} for a ${event}; the store follows with its next update: ${names(s)}.`,
  );
  if (unknown.size) known.push(`Cause not known yet for ${stocks(unknown)}: ${names(unknown)}.`);
  return known.length ? known.join(' ') : null;
}

/** A member's stay in an index whose stored bars are not the ones of the company it was (N879). */
export const MarketStoreMemberStay = z.object({
  symbol: text(40).min(1),
  from: day,
  /** The last day as a member. */
  to: day,
  /** Trading days with other prices, without a bar, or with a bar that is not the company's. */
  days: z.number().int().min(1),
});
export type MarketStoreMemberStay = z.infer<typeof MarketStoreMemberStay>;

/**
 * The nightly check that the store's adjusted prices are Alpaca's (N849), on a sample that moves
 * every night: how many bars it compared, how many differ and which stocks they belong to.
 */
export const MarketStorePriceCheck = z.object({
  /** When a nightly update made it: the app's sign that the night's update finished (N892). */
  checkedAt: z.iso.datetime({ offset: true }),
  /** When a repair of the daily bars checked them again since (N929); the rest is the night's. */
  recheckedAt: z.iso.datetime({ offset: true }).optional(),
  daily: MarketStorePriceCount,
  /** Null while the store holds no 1-minute history, or when Alpaca could not be asked. */
  fiveMinute: MarketStorePriceCount.nullable(),
  /** Bars that differ, in both sizes together. */
  differing: z.number().int().min(0),
  differences: z.array(MarketStorePriceDifference).max(MARKET_STORE_DIFFERENCES_MAX),
  /**
   * Differences that are known and count in neither figure above (N865): bars where a price lies on
   * a half and Alpaca rounded the other way, and bars of Alpaca's looked into and accepted.
   */
  known: z
    .object({
      ties: z.number().int().min(0),
      accepted: z.array(z.object({ symbol: text(40).min(1), day, why: text(200) })).max(20),
      /**
       * N884 (ADR 0225): figures within T1's tolerance, the bars beyond it that the pass rule still
       * allows, whether the check passed, the rule used, and a drift note when tonight's count is
       * more than twice the average of the seven nights before (a note, not a stop).
       */
      tolerance: z
        .object({
          within: z.number().int().min(0),
          allowed: z.number().int().min(0),
          passed: z.boolean(),
          line: text(400),
          rule: text(400),
          drift: text(300).nullable(),
        })
        .optional(),
    })
    .optional(),
  /**
   * Whether the bars of every S&P 500 and Nasdaq-100 member since 2016 are that company's (N879):
   * Alpaca is asked who had the ticker then. Absent from a store that does not check it.
   */
  members: z
    .object({
      stays: z.number().int().min(0),
      differing: z.array(MarketStoreMemberStay).max(MARKET_STORE_DIFFERENCES_MAX),
      /** Stays looked into: they raise no alert, and each says why. */
      known: z.array(MarketStoreMemberStay.extend({ why: text(200) })).max(60),
      failed: text(300).nullable(),
    })
    .optional(),
  /**
   * Prices the feed itself has wrong (N923): the last days' bars against their minutes, auctions and
   * dividends. They raise no alert. Absent from a store that does not check it.
   */
  falsePrices: z
    .object({
      from: day,
      to: day,
      count: z.number().int().min(0),
      found: z
        .array(
          z.object({
            symbol: text(40).min(1),
            day,
            kind: z.enum(['close', 'high', 'low', 'dividend', 'jump']),
            /** How many times off the price is; for a dividend, the payment as a part of the price. */
            off: z.number(),
            /** In an index on that day. */
            member: z.boolean(),
          }),
        )
        .max(100),
      failed: text(300).nullable(),
    })
    .optional(),
  /** Why the check, or its 5-minute part, could not be made. */
  failed: text(300).nullable(),
});
export type MarketStorePriceCheck = z.infer<typeof MarketStorePriceCheck>;

/** A long download the store is running now (N850): nothing else writes to it meanwhile. */
export const MarketStoreActivity = z.object({
  /** What it fetches, e.g. "1-minute bars from 2020-01-02 to 2026-12-24". */
  what: text(200).min(1),
  startedAt: z.iso.datetime({ offset: true }),
  /** Parts done of those this download had to fetch. */
  done: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type MarketStoreActivity = z.infer<typeof MarketStoreActivity>;

export const MarketStoreCoveragePush = z.object({
  /** When the store made the summary (its clock); the app also keeps its own arrival time. */
  madeAt: z.iso.datetime({ offset: true }),
  /** The store's version: what back tests record beside ran_on (ADR 0223 decision 5). */
  storeVersion: text(80).min(1),
  /** The store's own code commit, when known. */
  storeCommit: text(64).nullable().optional(),
  /** The last day every dataset that back tests read is complete through. */
  dataThrough: day.nullable(),
  datasets: z.array(MarketStoreDatasetCoverage).max(MARKET_STORE_MAX_DATASETS),
  /** The last price check, once the store has made one (N849). */
  prices: MarketStorePriceCheck.nullable().optional(),
  /** The download running as this was sent (N850); absent or null when none is. */
  activity: MarketStoreActivity.nullable().optional(),
  /** The night's second part, the options, at its last try (N992); absent before the first. */
  nightOptions: z
    .object({
      startedAt: z.iso.datetime({ offset: true }),
      endedAt: z.iso.datetime({ offset: true }),
      ok: z.boolean(),
      error: text(300).nullable(),
    })
    .nullable()
    .optional(),
});
export type MarketStoreCoveragePush = z.infer<typeof MarketStoreCoveragePush>;
