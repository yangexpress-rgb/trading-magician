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
});
export type MarketStoreCoveragePush = z.infer<typeof MarketStoreCoveragePush>;
