import {
  atmCoverage,
  iv30ReadingCounts,
  listOptionUniverse,
  loadOptionSnapshot,
  priorIv30,
  pruneOptionHistory,
  saveOptionSignal,
  saveOptionSnapshot,
  snapshotsAwaitingSignal,
  updateSnapshotCalc,
  updateUniverse,
  type Database,
  type UniverseRow,
} from '@tm/db';
import {
  addDays,
  cboeFileFreshness,
  computeChain,
  computeMetric,
  deriveSignals,
  diagnoseAtm,
  diagnosisText,
  IV_RANK_WINDOW,
  midQuote,
  nextTradingDay,
  nyDate,
  OPTIONS_HISTORY_DAYS_DEFAULT,
  regularSession,
  usableQuote,
  type Bar,
  type MetricReader,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import { permanentCboeError, type ChainSource } from './cboe-options';
import { dividendYieldOn, type MarketInputs } from './market-inputs';

/**
 * The daily options recording (options data brief v2 §5.1, ADR 0047). Each
 * NYSE session the worker takes one chain snapshot per underlying in the
 * universe, stores the chain, works out IV, delta and gamma with the pricing
 * package and derives that day's signal row and per-expiry rows. Everything
 * is global: one recording serves every tenant.
 *
 * N651 (Yong 2026-12-07): the snapshot is taken 5 minutes before the close
 * (15:55 New York, 12:55 on early-close days), while quotes are live. At
 * 16:45 most quotes had been pulled or widened, so 15–24% of symbols a day
 * had no usable ATM quote and no IV30. The derive step still waits for the
 * day's final close (30 minutes after it) before it prices the snapshot.
 */

export const OPTIONS_RECORDING = {
  /** Minutes before the close the day's snapshots are taken (15:55 New York). */
  beforeCloseMinutes: 5,
  /** Underlyings fetched at once, so the whole universe is read in a few minutes. */
  concurrency: 8,
  /** A failed fetch is retried 3 minutes later, twice, still close to the close. */
  retryAfterMinutes: 3,
  maxAttempts: 3,
  /** The derive step waits this long after the close, so the day's close is final. */
  deriveAfterCloseMinutes: 30,
  /** A snapshot waiting for its close is derived again at most this often. */
  deriveRetryMinutes: 15,
  /** How far back days without a signal are still derived. */
  pendingDays: 10,
} as const;

/** Raw option chains older than this are deleted; signals are kept (ADR 0115). */
export const RAW_CHAIN_DAYS = 90;

export interface OptionsJobOptions {
  db: Database;
  /**
   * Where raw chain snapshots go (ADR 0115: the Research Store). Signals and
   * the universe stay in `db`, the Core Store. Defaults to `db`.
   */
  research?: Database;
  chains: ChainSource;
  inputs: MarketInputs;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
  /** OPTIONS_HISTORY_DAYS (§3.5). */
  historyDays?: number;
  /** Days of raw chain snapshots kept (ADR 0115); defaults to RAW_CHAIN_DAYS. */
  chainDays?: number;
  /**
   * Tests only: stands in for the pricing package, so the derive step can be
   * fed the brief's worked chain (fixture F1). Production uses `computeChain`.
   */
  greeks?: typeof computeChain;
  /** Tests only: prior days of IV30 needed for rank and percentile (120). */
  ivRankMinHistory?: number;
}

/**
 * The trading day being recorded at `now`, if any: the latest session whose
 * close is at most 5 minutes away (N651), until the next session opens. A
 * fetch missed at 15:55 (worker down) is still taken later that evening,
 * with after-close quotes, rather than not at all.
 */
export function recordingDay(now: Date): string | undefined {
  for (let i = 0, d = nyDate(now); i < 10; i++, d = addDays(d, -1)) {
    const session = regularSession(d);
    if (!session) continue;
    const from = Date.parse(session.close) - OPTIONS_RECORDING.beforeCloseMinutes * 60_000;
    if (now.getTime() < from) continue;
    const next = regularSession(nextTradingDay(d));
    if (next && now.getTime() >= Date.parse(next.open)) return undefined;
    return d;
  }
  return undefined;
}

/** Whether the day's close is final enough to derive from (30 minutes after it, N651). */
export function deriveReady(day: string, now: Date): boolean {
  const session = regularSession(day);
  if (!session) return true;
  return (
    now.getTime() >= Date.parse(session.close) + OPTIONS_RECORDING.deriveAfterCloseMinutes * 60_000
  );
}

/** Whether an underlying is due a fetch for `day` (first try, or a retry 3 minutes on). */
export function fetchDue(u: UniverseRow, day: string, now: Date): boolean {
  if (u.lastSnapshotDate !== null && u.lastSnapshotDate >= day) return false;
  const tries = u.attemptDate === day ? u.attemptCount : 0;
  if (tries === 0) return true;
  if (tries >= OPTIONS_RECORDING.maxAttempts) return false;
  const last = u.lastAttemptAt?.getTime() ?? 0;
  return now.getTime() - last >= OPTIONS_RECORDING.retryAfterMinutes * 60_000;
}

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : 'The fetch failed').replace(/\s+/g, ' ').slice(0, 200);

export type RecordOutcome = 'stored' | 'stale' | 'failed';

/** Fetches, validates and stores one underlying's chain for `day`, then derives it. */
export async function recordUnderlying(
  o: OptionsJobOptions,
  u: UniverseRow,
  day: string,
): Promise<RecordOutcome> {
  const now = (o.now ?? (() => new Date()))();
  const tries = (u.attemptDate === day ? u.attemptCount : 0) + 1;
  const fail = async (message: string) => {
    await updateUniverse(o.db, u.underlyingId, {
      lastAttemptAt: now,
      attemptDate: day,
      attemptCount: tries,
      lastError: message,
    });
  };
  let fetched;
  try {
    fetched = await o.chains.chain(u.symbol);
  } catch (e) {
    const message = permanentCboeError(e)
      ? e.message
      : `${o.chains.source === 'alpaca' ? 'Alpaca' : 'CBOE'} could not be read: ${shortError(e)}`;
    o.logger.warn({ symbol: u.symbol, day, err: { message } }, 'options fetch failed');
    await fail(message);
    return 'failed';
  }
  // The stale-file guard: never store an old file as today's data.
  const fresh = cboeFileFreshness(day, fetched.chain.fileTimestamp);
  if (fresh.stale) {
    const message = `The ${u.symbol} chain is dated ${fetched.chain.fileTimestamp}, before the previous session's close; the last good snapshot stays`;
    o.logger.warn({ symbol: u.symbol, day }, 'stale options file refused');
    await fail(message);
    return 'stale';
  }
  const rows = fetched.chain.rows.map((r) => ({
    ...r,
    ivCalc: null,
    deltaCalc: null,
    gammaCalc: null,
  }));
  await saveOptionSnapshot(o.research ?? o.db, {
    underlyingId: u.underlyingId,
    asOfDate: day,
    underlyingClose: null,
    rows,
    source: o.chains.source,
    feed: o.chains.feed,
    fileTimestamp: new Date(fetched.chain.fileTimestamp),
    fetchedAt: now,
    dataVersion: fetched.dataVersion,
  });
  await updateUniverse(o.db, u.underlyingId, {
    lastSnapshotDate: day,
    lastAttemptAt: now,
    attemptDate: day,
    attemptCount: tries,
    lastSkipped: fetched.chain.skipped,
    lastError: stampedEarly(day, fetched.chain.fileTimestamp)
      ? `The ${day} chain was stamped ${fetched.chain.fileTimestamp}, over half an hour before that day's close`
      : null,
  });
  o.logger.info(
    { symbol: u.symbol, day, rows: rows.length, skipped: fetched.chain.skipped },
    'options snapshot stored',
  );
  // Taken before the close (N651): the derive waits for the final close in a later pass.
  if (!deriveReady(day, now)) return 'stored';
  try {
    if ((await deriveDay(o, u, day)) === 'derived')
      await updateUniverse(o.db, u.underlyingId, { lastSignalDate: day });
  } catch (e) {
    // The snapshot is stored; the day is derived again on a later pass.
    o.logger.warn(
      { symbol: u.symbol, day, err: { message: shortError(e) } },
      'options derive failed',
    );
  }
  return 'stored';
}

/**
 * Quotes stamped more than half an hour before the day's close: the snapshot
 * is taken at 15:55 (N651), so a chain this old means stale quotes.
 */
function stampedEarly(day: string, fileTimestamp: string): boolean {
  const close = regularSession(day)?.close;
  const t = Date.parse(fileTimestamp);
  return close !== undefined && t < Date.parse(close) - 30 * 60_000 && nyDate(fileTimestamp) <= day;
}

export type DeriveOutcome = 'derived' | 'no_snapshot' | 'no_close' | 'no_rate';

const barDate = (b: Bar) => nyDate(b.start);

/** The registry's 20-day realised volatility over a list of daily closes ending on the day. */
export function realizedVol20(closes: readonly number[]): number | null {
  const reader: MetricReader = {
    value: (_expr, barsBack) => {
      const v = closes[closes.length - 1 - barsBack];
      return v === undefined ? undefined : new Decimal(v);
    },
  };
  const v = computeMetric({ metric: 'volatility', params: { window: 20 } }, 'options', reader);
  return v ? v.toNumber() : null;
}

/**
 * Works out a stored day's IV, delta and gamma and its signal rows (§5.1's
 * order of operations). It needs that day's Alpaca close: without it the
 * snapshot stays stored and the signal is computed on a later run, never from
 * a stale close.
 */
export async function deriveDay(
  o: OptionsJobOptions,
  u: Pick<UniverseRow, 'underlyingId' | 'symbol' | 'assetClass'>,
  day: string,
): Promise<DeriveOutcome> {
  // Never price a day before its close is final (N651: the snapshot is taken at 15:55).
  if (!deriveReady(day, (o.now ?? (() => new Date()))())) return 'no_close';
  const snapshot = await loadOptionSnapshot(o.research ?? o.db, u.underlyingId, day);
  if (!snapshot) return 'no_snapshot';
  const underlying = { id: u.underlyingId, symbol: u.symbol, assetClass: u.assetClass };
  const raw = await o.inputs.dailyBars(underlying, addDays(day, -10), day, 'none');
  const close = raw.find((b) => barDate(b) === day)?.close.toNumber();
  if (close === undefined || !(close > 0)) return 'no_close';
  const r = await o.inputs.riskFreeRate(day);
  if (r === undefined) return 'no_rate';
  const q = await dividendYieldOn(o.db, u, day, close);

  const computed = (o.greeks ?? computeChain)(
    { asOfDate: day, S: close, r, q },
    snapshot.rows.map((x) => ({
      expiry: x.expiry,
      strike: x.strike,
      right: x.right,
      price: usableQuote(x.bid, x.ask) ? midQuote(x.bid, x.ask) : undefined,
    })),
  );
  const calc = new Map<string, { iv: number | null; delta: number | null; gamma: number | null }>();
  snapshot.rows.forEach((x, i) => {
    const c = computed[i];
    calc.set(x.contractId, {
      iv: c?.iv ?? null,
      delta: c?.delta ?? null,
      gamma: c?.gamma ?? null,
    });
  });
  await updateSnapshotCalc(o.research ?? o.db, u.underlyingId, day, close, calc);

  const adjusted = await o.inputs.dailyBars(
    underlying,
    addDays(day, -45),
    day,
    'split_and_dividend',
  );
  const closes = adjusted.filter((b) => barDate(b) <= day).map((b) => b.close.toNumber());
  const prior = await priorIv30(o.db, u.underlyingId, day, addDays(day, -366), IV_RANK_WINDOW);
  const deriveRows = snapshot.rows.map((x) => {
    const c = calc.get(x.contractId);
    return {
      expiry: x.expiry,
      strike: x.strike,
      right: x.right,
      bid: x.bid,
      ask: x.ask,
      volume: x.volume,
      openInterest: x.openInterest,
      iv: c?.iv ?? null,
      delta: c?.delta ?? null,
      gamma: c?.gamma ?? null,
    };
  });
  const result = deriveSignals({
    asOfDate: day,
    S: close,
    r,
    q,
    rows: deriveRows,
    realizedVol20: realizedVol20(closes),
    priorIv30: prior,
    minHistory: o.ivRankMinHistory,
  });
  await saveOptionSignal(o.db, {
    underlyingId: u.underlyingId,
    asOfDate: day,
    values: result.values,
    ivHistoryDays: result.ivHistoryDays,
    expiries: result.expiries,
    underlyingClose: close,
    riskFreeRate: r,
    dividendYield: q,
    ivBasis: result.ivBasis,
    source: 'recorded',
    feed: snapshot.feed,
    computedAt: (o.now ?? (() => new Date()))(),
  });
  // N656: why IV30 is empty, read from the same rows; changes no reading.
  if (result.values.iv30 == null)
    o.logger.info(
      {
        symbol: u.symbol,
        day,
        fetchedAt: snapshot.fetchedAt,
        fileTimestamp: snapshot.fileTimestamp,
        S: close,
        contracts: snapshot.rows.length,
        expiries: diagnoseAtm({ asOfDate: day, S: close, r, q, rows: deriveRows }).map(
          diagnosisText,
        ),
      },
      'options IV30 empty',
    );
  if (result.gexSkipped > 0)
    o.logger.info(
      { symbol: u.symbol, day, skipped: result.gexSkipped },
      'rows without gamma or open interest left out of gamma exposure',
    );
  return 'derived';
}

/**
 * Deletes rows older than the history window (§3.5); contracts stay. Raw
 * chains are kept only `chainDays` (ADR 0115: 90 days), the computed signals
 * the whole window, so no signal a strategy reads changes.
 */
export async function runRetention(o: OptionsJobOptions) {
  const now = (o.now ?? (() => new Date()))();
  const days = o.historyDays ?? OPTIONS_HISTORY_DAYS_DEFAULT;
  const cutoff = addDays(nyDate(now), -days);
  const chainDays = Math.min(days, o.chainDays ?? RAW_CHAIN_DAYS);
  const chainCutoff = addDays(nyDate(now), -chainDays);
  const pruned = await pruneOptionHistory(o.db, cutoff, {
    db: o.research ?? o.db,
    cutoffDate: chainCutoff,
  });
  if (pruned.snapshots + pruned.signals + pruned.expiries > 0)
    o.logger.info({ cutoff, chainCutoff, ...pruned }, 'old options history deleted');
  return pruned;
}

export interface PassState {
  /** When each waiting day was last derived, so it isn't tried every poll. */
  derivedAt: Map<string, number>;
  retentionDate?: string;
  /** The last day whose IV30 readings were counted in the log (N651). */
  ivCountedDate?: string;
}

/** One pass of the loop: record the day's due underlyings, derive waiting days, prune once a day. */
export async function runOptionsRecording(o: OptionsJobOptions, state: PassState) {
  const now = (o.now ?? (() => new Date()))();
  const day = recordingDay(now);
  const universe = await listOptionUniverse(o.db);
  let recorded = 0;
  if (day) {
    const started = Date.now();
    // A few underlyings at once (N651), so the universe is read near 15:55, not over half an hour.
    const due = universe.filter((u) => fetchDue(u, day, now));
    let next = 0;
    const worker = async () => {
      while (next < due.length) {
        const u = due[next++] as UniverseRow;
        await recordUnderlying(o, u, day);
        recorded++;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(OPTIONS_RECORDING.concurrency, due.length) }, worker),
    );
    // N656: how long the pass took, to see how far the request budget spreads the 15:55 read.
    if (due.length > 0)
      o.logger.info(
        {
          day,
          recorded,
          due: due.length,
          seconds: Math.round((Date.now() - started) / 1000),
        },
        'options recording pass done',
      );
  }
  const byId = new Map(universe.map((u) => [u.underlyingId, u]));
  const waiting = await snapshotsAwaitingSignal(
    o.research ?? o.db,
    o.db,
    addDays(nyDate(now), -OPTIONS_RECORDING.pendingDays),
  );
  for (const w of waiting) {
    const u = byId.get(w.underlyingId);
    const key = `${w.underlyingId}|${w.asOfDate}`;
    const last = state.derivedAt.get(key) ?? 0;
    if (!u || now.getTime() - last < OPTIONS_RECORDING.deriveRetryMinutes * 60_000) continue;
    state.derivedAt.set(key, now.getTime());
    let outcome: DeriveOutcome;
    try {
      outcome = await deriveDay(o, u, w.asOfDate);
    } catch (e) {
      o.logger.warn({ symbol: u.symbol, err: { message: shortError(e) } }, 'options derive failed');
      continue;
    }
    if (outcome === 'derived') {
      state.derivedAt.delete(key);
      await updateUniverse(o.db, u.underlyingId, { lastSignalDate: w.asOfDate });
    }
  }
  if (day && state.ivCountedDate !== day && deriveReady(day, now)) {
    const latest = await listOptionUniverse(o.db);
    const pendingFetch = latest.some((u) => fetchDue(u, day, now));
    const pendingDerive = (await snapshotsAwaitingSignal(o.research ?? o.db, o.db, day)).some(
      (w) => w.asOfDate === day,
    );
    if (!pendingFetch && !pendingDerive) {
      const count = await iv30ReadingCounts(o.db, day);
      o.logger.info(
        { day, ...count, atmCoverage: await atmCoverage(o.db, day) },
        'options IV30 readings',
      );
      state.ivCountedDate = day;
    }
  }
  const today = nyDate(now);
  if (state.retentionDate !== today) {
    await runRetention(o);
    state.retentionDate = today;
  }
  return { day, recorded, waiting: waiting.length };
}
