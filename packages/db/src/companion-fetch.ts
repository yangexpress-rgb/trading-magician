import type { InstrumentRef } from '@tm/backtest';
import {
  BAR_INTERVALS,
  PRICE_ADJUSTMENTS,
  SESSIONS,
  UnsupportedBarRequestError,
  type BarSeries,
  type DealSignal,
  type EarningsSignal,
  type EventData,
  type FundamentalObservation,
  type OptionSignal,
  type RatePoint,
  type ScheduledEarnings,
  type SeriesPoint,
  type ShortInterestPoint,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Transaction } from './client';
import { COMPANION_OFFLINE_AFTER_MS } from './companion';
import { CoreMirrorRequest, type CoreMirrorAnswer } from './core-mirror';
import type { OutlookCallsAnswer } from './index-outlook';
import type { LabRunsAnswer } from './lab';
import { RESEARCH_TABLES, STUDY_TABLES, type ResearchTable } from './research';
import { agentConnections, companionFetches } from './schema';

/**
 * What the Local Companion asks the cloud for (ADR 0118, S2 step 3b).
 *
 * The companion writes the ML feature snapshots and labels into its own
 * Research Store with the cloud's code, but the data they read stays in the
 * cloud: a model universe's members and their instruments, daily bars through
 * the person's price feed (or the sharing admin's), point-in-time filings
 * through the company data feed, and earnings from the events store. The web
 * app queues each request as the person; the worker answers it with the same
 * functions the cloud's own snapshot job calls, so a feature computed on the
 * companion equals the cloud's. The companion polls for the answer, which is
 * deleted once read.
 */

export const COMPANION_FETCH_KINDS = [
  'members',
  'bars',
  'filings',
  'events',
  'pattern_members',
  'option_signals',
  'pattern_scan',
  'pattern_decay_due',
  'research_export',
  'trackb_sip',
  /** Pattern Lab discovery runs waiting for the ML host (P1, N744, ADR 0208). */
  'lab_runs',
  /**
   * Daily bars for listed or delisted symbols by ticker, for the ML host's own
   * bar store (P1, N745): admins only, through the admin's Alpaca key.
   */
  'lab_symbol_bars',
  /** The owner's pre-open calls on the index outlook, for the ML host's daily record (N793). */
  'index_outlook_calls',
  /**
   * The indices strip's Cboe quotes for SPX, NDX and the VIX, read now (ADR 0146): after the
   * close they are the day's closing values, hours before the publishers' daily files carry
   * them. The index outlook's 16:30 snapshot reads them (N795, ADR 0216).
   */
  'index_quotes',
  /**
   * A one-off, read-only check of what the admin's Alpaca plan covers for the index outlook
   * (outlook-model 4, owner 2026-12-19): index values and bars for SPX, NDX and the VIX, and
   * SPX option snapshots. Fixed GET requests only; nothing is subscribed or signed.
   */
  'alpaca_probe',
  /**
   * One page of Core's non-bar inputs (earnings, deals, rates, short interest, option
   * signals, filings, ML predictions, membership, instruments) for the Mac Studio's
   * market-data store, read as Railway's back tests read them (ADR 0223, N816). Admins only.
   */
  'core_mirror',
  /**
   * N817: the Mac Studio (the ML host) asks for the next back test waiting for it. The worker
   * claims it, builds its work package from Core (buildWorkPackage) and hands it over.
   */
  'backtest_claim',
] as const;
export type CompanionFetchKind = (typeof COMPANION_FETCH_KINDS)[number];

/** Symbols in one lab_symbol_bars request, so an answer stays a few MB. */
export const LAB_SYMBOL_BARS_MAX = 10;
/**
 * Symbols in one intraday lab_symbol_bars request (one day, one time window):
 * 100 symbols of 5-minute bars over 04:00-09:05 is at most ~6,100 rows
 * (index outlook spec v1.3 §5, member pre-market bars).
 */
export const LAB_INTRADAY_SYMBOLS_MAX = 100;
/** Bar sizes the ML host may ask for by ticker: daily, or 1- and 5-minute within one day. */
export const LAB_BAR_TIMEFRAMES = ['1Day', '5Min', '1Min'] as const;
/** Open requests one companion may have at once. */
export const COMPANION_FETCH_OPEN_LIMIT = 4;
/**
 * Open Track B SIP pages (admin only) one companion may have at once, counted
 * apart from its other requests so a study download never blocks the
 * companion's own (N706, ADR 0195).
 */
export const TRACKB_FETCH_OPEN_LIMIT = 16;
/** Items in one request (bar series, companies or instruments). */
export const COMPANION_FETCH_MAX_ITEMS = 200;
/** An answer nobody read, or a request nobody answered, is cleared after this long. */
export const COMPANION_FETCH_KEEP_MS = 3_600_000;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uuid = z.uuid();
/** An RFC 3339 UTC instant with up to nanosecond precision. */
/** A New York wall-clock time within the extended session, 04:00 to 20:00. */
const hhmm = z.string().regex(/^(0[4-9]|1\d|20):[0-5]\d$/);
const rfc3339 = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/);
/** The Track B study's symbols (brief v0.2 §2): SPY first, QQQ second. */
export const TRACKB_SYMBOLS = ['SPY', 'QQQ'] as const;

/**
 * The research tables the data move copies to the companion, parents first
 * (ADR 0122). Back test trades and position timelines stay in the cloud (S2
 * plan, Yong 2026-11-25; ADR 0133), as does the coverage report the
 * companion itself sends up (N499), and so do the study records (brief v0.2
 * §6.3, N568): `STUDY_TABLES` are cloud-resident only, by name.
 */
export const CLOUD_ONLY_TABLES = [
  'backtest_trade',
  'backtest_position_page',
  // A traced run's session-by-session record (N997): cloud-resident like the timeline.
  'backtest_trace_page',
  'factor_coverage_report',
  ...STUDY_TABLES,
  // The IV/RV screen's output (N644): read on the page, never needed on the Mac.
  'option_screen_run',
  // Pattern Lab artifacts (N740): the host made them; they never go back to it.
  'lab_artifact',
] as const satisfies readonly ResearchTable[];
type CloudOnly = (typeof CLOUD_ONLY_TABLES)[number];
export const RESEARCH_EXPORT_TABLES = RESEARCH_TABLES.filter(
  (t): t is Exclude<ResearchTable, CloudOnly> =>
    !(CLOUD_ONLY_TABLES as readonly string[]).includes(t),
) as [Exclude<ResearchTable, CloudOnly>, ...Exclude<ResearchTable, CloudOnly>[]];
export type ResearchExportTable = (typeof RESEARCH_EXPORT_TABLES)[number];
/** Heap pages in one slice: 2 MB, so an answer stays a few MB of JSON. */
export const RESEARCH_EXPORT_PAGES = 256;

const BarRequestSchema = z.object({
  instrumentId: uuid,
  symbol: z.string().min(1).max(40),
  assetClass: z.string().min(1).max(40),
  interval: z.enum(BAR_INTERVALS),
  from: day,
  to: day,
  adjustment: z.enum(PRICE_ADJUSTMENTS),
  session: z.enum(SESSIONS),
});

export const FETCH_REQUESTS = {
  members: z.object({ universe: z.string().min(1).max(40) }),
  bars: z.object({ requests: z.array(BarRequestSchema).min(1).max(COMPANION_FETCH_MAX_ITEMS) }),
  filings: z.object({
    instruments: z
      .array(
        z.object({
          id: uuid,
          symbol: z.string().min(1).max(40),
          /** A company's SEC number, in place of today's ticker's (a former holding company's filings). */
          cik: z.number().int().positive().max(9_999_999_999).optional(),
        }),
      )
      .min(1)
      .max(COMPANION_FETCH_MAX_ITEMS),
    /** Read a company's filings again when they were last read before this instant (a new field since). */
    syncedSince: z.string().datetime().optional(),
  }),
  /** The events metrics read for every id; earnings (all the ML feature set reads) by default. */
  events: z.object({
    ids: z.array(uuid).min(1).max(COMPANION_FETCH_MAX_ITEMS),
    metrics: z
      .array(
        z
          .string()
          .regex(/^[a-z0-9_.]+$/)
          .max(60),
      )
      .min(1)
      .max(40)
      .optional(),
  }),
  /** The factor store's members (ADR 0119): stock groups, former members and the options universe. */
  pattern_members: z.object({}),
  /** Daily options signals from a date on (ADR 0119). */
  option_signals: z.object({
    ids: z.array(uuid).min(1).max(COMPANION_FETCH_MAX_ITEMS),
    from: day,
  }),
  /** Claim the oldest queued pattern scan to run on the companion (ADR 0120). */
  pattern_scan: z.object({}),
  /** The Verified patterns due a decay score, to score on the companion (ADR 0121). */
  pattern_decay_due: z.object({ today: day }),
  /** One slice of a cloud research table, for the data move to the companion (ADR 0122). */
  research_export: z.object({
    table: z.enum(RESEARCH_EXPORT_TABLES),
    fromPage: z.number().int().min(0),
    /** Count the table's rows too (the first slice of each pass). */
    count: z.boolean().optional(),
  }),
  /**
   * One page of Alpaca's consolidated (SIP) trades, quotes or daily bars for the
   * Track B order-flow study (brief v0.2 §2, N559, ADR 0153), through the admin's
   * Alpaca feed key. Only a platform admin's companion is answered.
   */
  trackb_sip: z.object({
    symbol: z.enum(TRACKB_SYMBOLS),
    stream: z.enum(['trades', 'quotes', 'bars']),
    start: rfc3339,
    end: rfc3339,
    pageToken: z.string().min(1).max(1000).optional(),
  }),
  /** The runs an admin asked for, handed to the ML host only (P1, N744). */
  lab_runs: z.object({
    benchmarks: z.boolean().optional(),
    /**
     * The objective parts the host's engine knows (N898). Left out, the host is an older
     * companion: it is handed day runs from a search with the first two win kinds only.
     */
    knows: z
      .object({
        periods: z.array(z.string().max(10)).max(10),
        sources: z.array(z.string().max(20)).max(10),
        wins: z.array(z.string().max(30)).max(10),
        /** Newer parts of a type of run (N976): `event-minutes`, `event-ladder`. */
        features: z.array(z.string().max(30)).max(20).optional(),
      })
      .optional(),
  }),
  /**
   * Daily bars by ticker (N745), or minute bars within one New York day and
   * time window (`from`..`to`, 04:00-20:00, ET), e.g. the members' pre-market
   * 04:00-09:05 for the index outlook (spec v1.3 §5).
   */
  lab_symbol_bars: z
    .object({
      symbols: z
        .array(z.string().regex(/^[A-Z][A-Z0-9.-]{0,11}$/))
        .min(1)
        .max(LAB_INTRADAY_SYMBOLS_MAX),
      start: day,
      end: day,
      adjustment: z.enum(['raw', 'all']),
      timeframe: z.enum(LAB_BAR_TIMEFRAMES).optional(),
      from: hhmm.optional(),
      to: hhmm.optional(),
    })
    .superRefine((r, ctx) => {
      const intraday = r.timeframe !== undefined && r.timeframe !== '1Day';
      if (!intraday) {
        if (r.symbols.length > LAB_SYMBOL_BARS_MAX)
          ctx.addIssue({
            code: 'custom',
            message: `At most ${LAB_SYMBOL_BARS_MAX} symbols for daily bars`,
          });
        if (r.from !== undefined || r.to !== undefined)
          ctx.addIssue({ code: 'custom', message: 'A time window needs a minute bar size' });
        return;
      }
      if (r.start !== r.end)
        ctx.addIssue({ code: 'custom', message: 'Minute bars are asked for one day at a time' });
      if (r.from === undefined || r.to === undefined || r.from >= r.to)
        ctx.addIssue({ code: 'custom', message: 'Minute bars need a time window, from before to' });
    }),
  /** The owner's calls for sessions from `from` on (N793, ADR 0214). */
  index_outlook_calls: z.object({ from: day }),
  /** The strip's index quotes, read now (N795). */
  index_quotes: z.object({}),
  /** The fixed Alpaca coverage check: no parameters, so it can ask for nothing else. */
  /** `second`: the owner's second, options-only check (2026-12-19); fixed requests either way. */
  alpaca_probe: z.object({ check: z.enum(['first', 'second']).optional() }),
  /** One page of a mirrored Core dataset (N816): dataset, cursor, updatedSince, limit. */
  core_mirror: CoreMirrorRequest,
  /**
   * N817: the Studio's commit and its market store, recorded on the run it is handed. `commit`
   * is the engine's (ran_commit), read at this ask (N836); N820: `runnerCommit`, the companion's
   * own, as it started, when it differs
   * (runner_commit). Optional, so companions from before N820 still ask.
   */
  backtest_claim: z.object({
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .nullable(),
    runnerCommit: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .nullable()
      .optional(),
    store: z.object({ version: z.string().min(1).max(64), dataThrough: day.nullable() }),
    /**
     * N947: near the afternoon outlook runs the Studio asks only for short back tests; the
     * worker hands longer ones back marked, and skips them until a claim without it.
     */
    shortOnly: z.boolean().optional(),
  }),
} as const;

export type FetchRequest<K extends CompanionFetchKind> = z.infer<(typeof FETCH_REQUESTS)[K]>;

/* ---------- Answers, as JSON ---------- */

/** [start, end, open, high, low, close, volume], prices as decimal strings. */
type BarTuple = [string, string, string, string, string, string, string];

export interface MembersAnswer {
  ids: string[];
  refs: [string, InstrumentRef][];
}

export interface BarsAnswer {
  series: (
    | { bars: BarTuple[]; dataVersion: string; warnings: string[] }
    | { error: string; unsupported: boolean }
  )[];
}

export interface FilingsAnswer {
  byId: [string, FundamentalObservation[]][];
}

export interface EventsAnswer {
  earnings: [string, EarningsSignal[]][];
  calendar: [string, ScheduledEarnings[]][];
  /** Absent in answers from before ADR 0119 (earnings only). */
  deals?: [string, DealSignal[]][];
  rates?: RatePoint[];
  rateSeries?: [string, SeriesPoint[]][] | null;
  shortInterest?: [string, ShortInterestPoint[]][] | null;
  dealsFrom?: string | null;
}

export interface PatternMembersAnswer {
  members: string[];
  sessionMembers: string[];
  refs: [string, InstrumentRef][];
  /** The factor store's first day (PATTERN_SNAPSHOT_FROM in the cloud). */
  from: string;
}

export interface OptionSignalsAnswer {
  byId: [string, OptionSignal[]][];
}

export interface PatternScanAnswer {
  scan: {
    id: string;
    userId: string;
    config: unknown;
    summary: string;
    createdAt: string;
  } | null;
}

/** A Verified pattern due a decay score, with what the miner's decay job reads (ADR 0121). */
export interface DecayDuePattern {
  id: string;
  userId: string;
  rank: number;
  rule: unknown;
  stats: Record<string, unknown>;
  decayState: string | null;
  decayStats: Record<string, unknown> | null;
  lastScored: string | null;
  scan: {
    id: string;
    userId: string;
    config: unknown;
    summary: string;
    effective: Record<string, unknown> | null;
    createdAt: string;
  };
}

export interface PatternDecayDueAnswer {
  patterns: DecayDuePattern[];
}

/** One slice of a research table (ADR 0122). */
export interface ResearchExportAnswer {
  table: string;
  /** The table's columns in order; the companion's must match. */
  columns: string[];
  /** The table's size in pages when read; slices run from 0 to here. */
  pages: number;
  fromPage: number;
  toPage: number;
  /** Rows in this slice, and the rows as a JSON array (text). */
  n: number;
  rows: string;
  /** The table's row count, when asked for. */
  rowCount?: number;
}

export interface FetchAnswers {
  members: MembersAnswer;
  bars: BarsAnswer;
  filings: FilingsAnswer;
  events: EventsAnswer;
  pattern_members: PatternMembersAnswer;
  option_signals: OptionSignalsAnswer;
  pattern_scan: PatternScanAnswer;
  pattern_decay_due: PatternDecayDueAnswer;
  research_export: ResearchExportAnswer;
  trackb_sip: TrackbSipAnswer;
  lab_runs: LabRunsAnswer;
  lab_symbol_bars: LabSymbolBarsAnswer;
  index_outlook_calls: OutlookCallsAnswer;
  /** Always refused since N833: Cboe's delayed quotes are no longer read. */
  index_quotes: never;
  alpaca_probe: AlpacaProbeAnswer;
  core_mirror: CoreMirrorAnswer;
  backtest_claim: BacktestClaimAnswer;
}

/**
 * N817: a back test for the Mac Studio, or none. `package` is the run's work package as
 * `encodeWorkPackage` (@tm/backtest) writes it. `skipped` lists runs the worker ended or
 * handed back while looking (a data problem before the bars, options legs, or N947 a run too
 * long for a short-only claim).
 */
export interface BacktestClaimAnswer {
  run: { runId: string; leaseSeconds: number; package: string } | null;
  skipped: { runId: string; outcome: 'failed' | 'options_wait' | 'long_wait' }[];
}

/**
 * One request of the Alpaca coverage check: what was asked, Alpaca's status (or the error
 * it gave), and a short summary of what came back (counts, first and last times, a few
 * values), never the whole reply.
 */
export interface AlpacaProbeStep {
  name: string;
  path: string;
  query: Record<string, string>;
  status: number | 'error';
  message?: string;
  summary?: Record<string, unknown>;
}

export interface AlpacaProbeAnswer {
  ranAt: string;
  steps: AlpacaProbeStep[];
}

/** Alpaca's daily bars per symbol, as it delivered them (a JSON array, as text); empty when it has none. */
export interface LabSymbolBarsAnswer {
  bars: Record<string, string>;
}

/** One SIP page as Alpaca delivered its rows (a JSON array, as text), and the next page's token. */
export interface TrackbSipAnswer {
  rows: string;
  next: string | null;
}

export function encodeBars(results: readonly (BarSeries | Error)[]): BarsAnswer {
  return {
    series: results.map((r) =>
      r instanceof Error
        ? { error: r.message.slice(0, 300), unsupported: r instanceof UnsupportedBarRequestError }
        : {
            bars: r.bars.map((b): BarTuple => [
              b.start,
              b.end,
              b.open.toString(),
              b.high.toString(),
              b.low.toString(),
              b.close.toString(),
              b.volume.toString(),
            ]),
            dataVersion: r.dataVersion,
            warnings: r.warnings,
          },
    ),
  };
}

export function decodeBars(answer: BarsAnswer): (BarSeries | Error)[] {
  return answer.series.map((s) =>
    'error' in s
      ? s.unsupported
        ? new UnsupportedBarRequestError(s.error)
        : new Error(s.error)
      : {
          bars: s.bars.map(([start, end, open, high, low, close, volume]) => ({
            start,
            end,
            open: new Decimal(open),
            high: new Decimal(high),
            low: new Decimal(low),
            close: new Decimal(close),
            volume: new Decimal(volume),
          })),
          dataVersion: s.dataVersion,
          warnings: s.warnings,
        },
  );
}

const entries = <T>(m: ReadonlyMap<string, readonly T[]>): [string, T[]][] =>
  [...m].map(([id, v]) => [id, [...v]]);

export function encodeEvents(data: EventData): EventsAnswer {
  return {
    earnings: entries(data.earnings),
    calendar: entries(data.calendar),
    deals: entries(data.deals),
    rates: [...data.rates],
    rateSeries: data.rateSeries ? entries(data.rateSeries) : null,
    shortInterest: data.shortInterest ? entries(data.shortInterest) : null,
    dealsFrom: data.dealsFrom ?? null,
  };
}

/** Back to what `loadEventData` returned, including which optional parts it left out. */
export function decodeEvents(answer: EventsAnswer): EventData {
  const out: EventData = {
    earnings: new Map(answer.earnings),
    calendar: new Map(answer.calendar),
    deals: new Map(answer.deals ?? []),
    rates: answer.rates ?? [],
  };
  if (answer.rateSeries) out.rateSeries = new Map(answer.rateSeries);
  if (answer.shortInterest) out.shortInterest = new Map(answer.shortInterest);
  if (answer.dealsFrom !== undefined) out.dealsFrom = answer.dealsFrom ?? undefined;
  return out;
}

/* ---------- The queue ---------- */

/** Minute bars by ticker (index outlook §5): a bulk download like Track B's pages. */
export function isBulkFetch(kind: CompanionFetchKind, request: unknown): boolean {
  if (kind === 'trackb_sip') return true;
  if (kind !== 'lab_symbol_bars') return false;
  const timeframe = (request as { timeframe?: string } | null)?.timeframe;
  return timeframe === '5Min' || timeframe === '1Min';
}

const BULK_FETCH_SQL = sql`(${companionFetches.kind} = 'trackb_sip' or (${companionFetches.kind} = 'lab_symbol_bars' and ${companionFetches.request}->>'timeframe' in ('5Min', '1Min')))`;

export class FetchRefused extends Error {}

/** Queues one request as the person; refused while the companion already has too many open. */
export async function queueCompanionFetch<K extends CompanionFetchKind>(
  tx: Transaction,
  who: { connectionId: string; userId: string },
  kind: K,
  request: FetchRequest<K>,
): Promise<{ id: string }> {
  // Bulk downloads (Track B pages, the index outlook's minute bars) wait in their own
  // lane, so a long load never blocks the companion's own requests (lab passes).
  const study = isBulkFetch(kind, request);
  const limit = study ? TRACKB_FETCH_OPEN_LIMIT : COMPANION_FETCH_OPEN_LIMIT;
  const [open] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(companionFetches)
    .where(
      and(
        eq(companionFetches.connectionId, who.connectionId),
        isNull(companionFetches.answeredAt),
        isNull(companionFetches.error),
        study ? BULK_FETCH_SQL : sql`not (${BULK_FETCH_SQL})`,
      ),
    );
  if ((open?.n ?? 0) >= limit) {
    throw new FetchRefused(`At most ${limit} requests may wait at once; read the answers first`);
  }
  const [row] = await tx
    .insert(companionFetches)
    .values({ connectionId: who.connectionId, userId: who.userId, kind, request })
    .returning({ id: companionFetches.id });
  if (!row) throw new Error('companion fetch was not stored');
  return { id: row.id };
}

export type FetchState =
  { status: 'pending' } | { status: 'done'; answer: unknown } | { status: 'failed'; error: string };

/** Reads a request's state as the person; an answer (or a failure) is handed over once and deleted. */
export async function takeCompanionFetch(
  tx: Transaction,
  connectionId: string,
  id: string,
): Promise<FetchState | null> {
  const [row] = await tx
    .select({
      answeredAt: companionFetches.answeredAt,
      answer: companionFetches.answer,
      error: companionFetches.error,
    })
    .from(companionFetches)
    .where(and(eq(companionFetches.id, id), eq(companionFetches.connectionId, connectionId)));
  if (!row) return null;
  if (!row.answeredAt && !row.error) return { status: 'pending' };
  await tx.delete(companionFetches).where(eq(companionFetches.id, id));
  return row.error
    ? { status: 'failed', error: row.error }
    : { status: 'done', answer: row.answer };
}

export type FetchAnswerer = <K extends CompanionFetchKind>(
  kind: K,
  request: FetchRequest<K>,
  userId: string,
  /** The asking pairing (lab_runs answers only the ML host). */
  context?: { connectionId: string },
) => Promise<FetchAnswers[K]>;

/**
 * The worker's side: takes waiting requests (several side by side, N706), answers each outside
 * any transaction (bars can take minutes on the feed's background budget) and
 * stores the answer. A request whose pairing has ended is refused; a malformed
 * one fails; any other error is recorded too, and the companion asks again.
 */
export async function answerCompanionFetches(options: {
  core: Database;
  answer: FetchAnswerer;
  limit?: number;
  leaseSeconds?: number;
  /** Requests answered side by side (N706); each claims its own row (skip locked). */
  concurrency?: number;
}): Promise<{ id: string; kind: string; error?: string }[]> {
  const out: { id: string; kind: string; error?: string }[] = [];
  const lease = options.leaseSeconds ?? 600;
  let left = options.limit ?? 20;
  const one = async (): Promise<void> => {
    while (left > 0) {
      left -= 1;
      const claimed = await options.core.transaction(async (tx) => {
        const [row] = await tx
          .select({
            id: companionFetches.id,
            connectionId: companionFetches.connectionId,
            userId: companionFetches.userId,
            kind: companionFetches.kind,
            request: companionFetches.request,
          })
          .from(companionFetches)
          .where(
            and(
              isNull(companionFetches.answeredAt),
              isNull(companionFetches.error),
              or(
                isNull(companionFetches.claimedUntil),
                lt(companionFetches.claimedUntil, sql`now()`),
              ),
            ),
          )
          .orderBy(asc(companionFetches.requestedAt), asc(companionFetches.id))
          .limit(1)
          .for('update', { skipLocked: true });
        if (!row) return null;
        await tx
          .update(companionFetches)
          .set({ claimedUntil: sql`now() + make_interval(secs => ${lease})` })
          .where(eq(companionFetches.id, row.id));
        // The pairing is read as its owner (row-level security).
        await tx.execute(sql`select set_config('app.user_id', ${row.userId}, true)`);
        const [conn] = await tx
          .select({ scope: agentConnections.scope, revokedAt: agentConnections.revokedAt })
          .from(agentConnections)
          .where(eq(agentConnections.id, row.connectionId));
        await tx.execute(sql`select set_config('app.user_id', '', true)`);
        return { ...row, paired: !!conn && conn.scope === 'research_sync' && !conn.revokedAt };
      });
      if (!claimed) return;
      let answer: unknown = null;
      let error: string | null = null;
      if (!claimed.paired) {
        error = 'The companion was unpaired before this request was answered';
      } else {
        const kind = claimed.kind as CompanionFetchKind;
        const parsed = FETCH_REQUESTS[kind]?.safeParse(claimed.request);
        if (!parsed?.success) {
          error = 'The request is malformed';
        } else {
          try {
            answer = await options.answer(kind, parsed.data as never, claimed.userId, {
              connectionId: claimed.connectionId,
            });
          } catch (e) {
            error = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300);
          }
        }
      }
      await options.core
        .update(companionFetches)
        .set(error ? { error, claimedUntil: null } : { answeredAt: sql`now()`, answer })
        .where(eq(companionFetches.id, claimed.id));
      out.push({ id: claimed.id, kind: claimed.kind, ...(error ? { error } : {}) });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 1) }, one));
  return out;
}

/** Clears answers nobody read and requests nobody answered, after an hour. */
export async function clearStaleCompanionFetches(core: Database): Promise<number> {
  const gone = await core
    .delete(companionFetches)
    .where(
      lt(
        companionFetches.requestedAt,
        sql`now() - make_interval(secs => ${COMPANION_FETCH_KEEP_MS / 1000})`,
      ),
    )
    .returning({ id: companionFetches.id });
  return gone.length;
}

/**
 * Claims the oldest queued pattern scan in the cloud's Research Store for the
 * companion (ADR 0120), the way the cloud's miner claims one: it is `running`
 * from now until the companion pushes its result.
 */
export async function claimPatternScan(research: Database): Promise<PatternScanAnswer> {
  const [row] = await research.execute<{
    id: string;
    user_id: string;
    config: unknown;
    summary: string;
    created_at: string;
  }>(sql`
    update pattern_scan set status = 'running', started_at = now()
    where id = (select id from pattern_scan where status = 'queued'
                order by created_at limit 1 for update skip locked)
    returning id::text, user_id::text, config, summary, created_at::text`);
  return {
    scan: row
      ? {
          id: row.id,
          userId: row.user_id,
          config: row.config,
          summary: row.summary,
          createdAt: row.created_at,
        }
      : null,
  };
}

/** Days between decay scores of a Verified pattern (the miner's DECAY_EVERY_DAYS, pattern brief §10). */
export const DECAY_EVERY_DAYS = 7;

/**
 * The Verified patterns of finished scans due a decay score on `today`: not
 * scored in the last week, or with a re-verify asked for. The same rule as
 * the miner's own (`_due_patterns`), so the companion scores what the cloud
 * would have (ADR 0121).
 */
export async function patternsDueForDecay(
  research: Database,
  today: string,
): Promise<PatternDecayDueAnswer> {
  const rows = await research.execute<{
    id: string;
    user_id: string;
    rank: number;
    rule: unknown;
    stats: Record<string, unknown>;
    decay_state: string | null;
    decay_stats: Record<string, unknown> | null;
    last_scored: string | null;
    scan_id: string;
    scan_user_id: string;
    config: unknown;
    summary: string;
    effective: Record<string, unknown> | null;
    created_at: string;
  }>(sql`
    select p.id::text, p.user_id::text, p.rank, p.rule, p.stats, p.decay_state, p.decay_stats,
           p.last_scored::text, s.id::text as scan_id, s.user_id::text as scan_user_id, s.config,
           s.summary, s.effective, s.created_at::text
    from pattern p join pattern_scan s on s.id = p.scan_id
    where p.status = 'verified' and s.status = 'done' and (
      p.last_scored is null or p.last_scored <= ${today}::date - ${DECAY_EVERY_DAYS}::int
      or p.decay_stats ? 'reverifyRequestedAt')
    order by p.scan_id, p.rank
    limit 200`);
  return {
    patterns: rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      rank: r.rank,
      rule: r.rule,
      stats: r.stats,
      decayState: r.decay_state,
      decayStats: r.decay_stats,
      lastScored: r.last_scored,
      scan: {
        id: r.scan_id,
        userId: r.scan_user_id,
        config: r.config,
        summary: r.summary,
        effective: r.effective,
        createdAt: r.created_at,
      },
    })),
  };
}

/**
 * How long a claimed scan may stay running before it goes back in the queue
 * (ADR 0121, O218): the companion that took it has been away two days, the
 * offline span the hand-over is tested over (A4). Its result, if it comes
 * later, is still taken.
 */
export const PATTERN_SCAN_RELEASE_MS = COMPANION_OFFLINE_AFTER_MS;

/** Puts scans left running too long back in the queue; returns their ids. */
export async function releaseStalledPatternScans(
  research: Database,
  olderThanMs = PATTERN_SCAN_RELEASE_MS,
): Promise<string[]> {
  const rows = await research.execute<{ id: string }>(sql`
    update pattern_scan set status = 'queued', started_at = null
    where status = 'running'
      and (started_at is null or started_at < now() - make_interval(secs => ${olderThanMs / 1000}))
    returning id::text`);
  return rows.map((r) => r.id);
}

const quoteIdent = (t: string) => `"${t.replace(/"/g, '""')}"`;

/**
 * One slice of a research table by physical pages (TID range), as JSON text,
 * the same way the S1 move reads (ADR 0115). Read with the worker's login,
 * which sees every person's rows.
 */
export async function exportResearchSlice(
  research: Database,
  request: { table: ResearchExportTable; fromPage: number; count?: boolean | undefined },
  pagesPerSlice = RESEARCH_EXPORT_PAGES,
): Promise<ResearchExportAnswer> {
  const { table, fromPage } = request;
  if (!(RESEARCH_EXPORT_TABLES as readonly string[]).includes(table))
    throw new Error(`${table} is not exported`);
  const cols = await research.execute<{ name: string }>(sql`
    select attname as name from pg_attribute
    where attrelid = ${table}::regclass and attnum > 0 and not attisdropped order by attnum`);
  const columns = cols.map((c) => c.name);
  const [size] = await research.execute<{ pages: string }>(sql`
    select (pg_relation_size(${table}::regclass) / current_setting('block_size')::int)::text as pages`);
  const pages = Number(size?.pages ?? 0);
  const toPage = fromPage + pagesPerSlice;
  const list = columns.map(quoteIdent).join(', ');
  const [slice] = await research.execute<{ n: string; rows: string }>(
    sql.raw(
      `select count(*)::text as n, coalesce(json_agg(s), '[]')::text as rows
         from (select ${list} from ${quoteIdent(table)}
               where ctid >= '(${fromPage},0)'::tid and ctid < '(${toPage},0)'::tid) s`,
    ),
  );
  const out: ResearchExportAnswer = {
    table,
    columns,
    pages,
    fromPage,
    toPage,
    n: Number(slice?.n ?? 0),
    rows: slice?.rows ?? '[]',
  };
  if (request.count) {
    const [c] = await research.execute<{ n: string }>(
      sql.raw(`select count(*)::text as n from ${quoteIdent(table)}`),
    );
    out.rowCount = Number(c?.n ?? 0);
  }
  return out;
}
