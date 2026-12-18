import { loadData, MarketView, planExprs, type InstrumentRef, type SeriesPlan } from '@tm/backtest';
import {
  addDays,
  computeFeatures,
  dailyClose,
  FEATURE_SET_V1,
  featureAvailability,
  HIGH_WINDOW,
  LABEL_HORIZON_DAYS,
  lastClosedDay,
  metricRequirements,
  nyDate,
  predictionDates,
  regularSession,
  tradingDayAfter,
  transformCrossSection,
  type BarRequest,
  type BarSeries,
  type DailySeries,
  type EventData,
  type FeatureSpec,
  type FeatureValues,
  type FundamentalObservation,
  type HistoricalDataProvider,
} from '@tm/domain';
import { instrumentRefs } from './backtests';
import type { Database } from './client';
import { loadEventData } from './events';
import {
  listMlModelRows,
  saveAvailability,
  saveLabels,
  saveSnapshots,
  snapshotRaw,
  snapshotState,
  type LabelRow,
  type MlModelRow,
  type SnapshotRow,
} from './ml';

/**
 * Point-in-time filings for some instruments, through a user's company data
 * feed (the worker's `FundamentalsLoader`; the Local Companion asks the cloud).
 */
export type SnapshotFilings = (
  userId: string,
  instruments: readonly { id: string; symbol: string; cik?: number }[],
  load?: {
    perSymbolWarnings?: boolean;
    onProgress?: () => Promise<void>;
    /** Read a company again when it was last read before this instant. */
    syncedSince?: Date;
  },
) => Promise<{ byId: Map<string, FundamentalObservation[]> }>;

/**
 * The ML feature snapshot job (ML brief v1 §5, ADR 0086). For each registered
 * model series and each monthly prediction date, it works out every member's
 * features as of that date's close through the back test's own market view:
 * the same bars, point-in-time filings and events store a strategy condition
 * reads, so a feature equals what a condition would have read that day. It
 * then applies the per-date cross-sectional transform and stores one row per
 * member. Once a member's 21-trading-day window has passed it records the
 * realised forward return (O152), from the same adjusted closes.
 *
 * Re-running is safe: a date with snapshots is skipped, a date with
 * predictions is frozen by the database, and a recorded label is kept.
 *
 * The cloud worker and the Local Companion (ADR 0118) run this same code: the
 * worker against Core and the Research Store, the companion against its local
 * store, with members, instruments, events, bars and filings asked of the
 * cloud.
 */

export interface SnapshotJobOptions {
  /** The model registry (Core, or the companion's local mirror of it). */
  db: Database;
  /** Where snapshots and labels live (ADR 0115: the Research Store); defaults to `db`. */
  research?: Database;
  /** Daily bars, through the feeds of the user whose data the job uses (the sharing admin). */
  history: HistoricalDataProvider;
  /** Point-in-time company filings, through that user's company data feed. */
  fundamentals: SnapshotFilings;
  /** The model universe's members today (survivorship caveat, brief §13). */
  members: (universe: string) => Promise<string[]>;
  /** The members' instruments; read from `db` unless given (the companion asks the cloud). */
  refs?: (ids: readonly string[]) => Promise<ReadonlyMap<string, InstrumentRef>>;
  /** The events store's data; read from `db` unless given (the companion asks the cloud). */
  events?: (reads: ReadonlyMap<string, ReadonlySet<string>>) => Promise<EventData>;
  /**
   * Ask for a batch's bars in one call (`getBarsMany`) before loading them,
   * for a provider whose every call is a round trip (the companion's).
   */
  prefetchBars?: boolean;
  /** The user whose feeds serve the job. */
  userId: string;
  now: () => Date;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  /** Members loaded at once (memory). */
  batchSize?: number;
  /** Prediction dates per chunk; each chunk loads its own bars, so a pass can stop and resume. */
  chunkDates?: number;
  /** Stop after this many chunks in one pass (the evening job does a little each night). */
  maxChunks?: number;
  /** Keep a lease or heartbeat while a long chunk loads. */
  onProgress?: () => Promise<void>;
  /** Only these models (tests); every registered model otherwise. */
  modelKeys?: readonly string[];
  /**
   * Missing labels already retried, by model id and date, with the last closed
   * day of that attempt: a retry happens at most once per new trading day, not
   * every pass. The loop keeps one map for its lifetime.
   */
  labelAttempts?: Map<string, string>;
  /** The feature set; v1 unless a test narrows it. */
  features?: readonly FeatureSpec[];
}

export interface SnapshotPassResult {
  snapshots: string[];
  labels: number;
  pendingSnapshots: number;
  pendingLabels: number;
}

/** The daily series a feature set reads for one member, plus the 252-day high and the labels. */
export function featureSeries(
  instrumentId: string,
  features: readonly FeatureSpec[] = FEATURE_SET_V1,
): DailySeries[] {
  const out: DailySeries[] = [dailyClose(instrumentId, HIGH_WINDOW)];
  for (const f of features) if (f.metric) out.push(...metricRequirements(f.metric, instrumentId));
  return out;
}

/**
 * Calendar days after a label's window ends during which a missing label is
 * retried (a late bar, a feed hiccup). After that the bars are not coming: a
 * member without a label simply has none, and the date no longer holds up the
 * job (staging 2026-11-12: dates before the feed's history kept the first
 * chunk busy forever).
 */
export const LABEL_RETRY_DAYS = 14;

const closeOf = (date: string) => Date.parse(regularSession(date)?.close ?? `${date}T21:00:00Z`);

/** One pass over every registered model: snapshots and labels still to do, chunk by chunk. */
export async function runSnapshotPass(options: SnapshotJobOptions): Promise<SnapshotPassResult> {
  const total: SnapshotPassResult = {
    snapshots: [],
    labels: 0,
    pendingSnapshots: 0,
    pendingLabels: 0,
  };
  // Lab series (ADR 0212) train from the ml_v1 store, not from snapshots.
  const models = (await listMlModelRows(options.db, true, 'registry')).filter(
    (m) => !options.modelKeys || options.modelKeys.includes(m.modelKey),
  );
  for (const model of models) {
    const r = await snapshotModel(options, model);
    total.snapshots.push(...r.snapshots);
    total.labels += r.labels;
    total.pendingSnapshots += r.pendingSnapshots;
    total.pendingLabels += r.pendingLabels;
  }
  return total;
}

async function snapshotModel(
  options: SnapshotJobOptions,
  model: MlModelRow,
): Promise<SnapshotPassResult> {
  const { db, logger } = options;
  const features = options.features ?? FEATURE_SET_V1;
  // Dates before today only, so the evening's filings and events scans are in first.
  const nowMs = options.now().getTime();
  const todaySession = regularSession(nyDate(new Date(nowMs)));
  const lastDay = lastClosedDay(
    todaySession ? Math.min(nowMs, Date.parse(todaySession.open)) : nowMs,
  );
  const dates = predictionDates(model.snapshotsFrom, lastDay);
  const state = await snapshotState(options.research ?? db, model.id);
  const toSnapshot = dates.filter((d) => !state.dates.has(d) && !state.frozen.has(d));
  // A label is due once its 21st trading day has closed. A date with fewer labels than
  // members is retried only for LABEL_RETRY_DAYS after that, so it can't block the job.
  const retryFrom = addDays(lastDay, -LABEL_RETRY_DAYS);
  const toLabel = dates.filter((d) => {
    const end = tradingDayAfter(d, LABEL_HORIZON_DAYS);
    if (end > lastDay) return false;
    if (toSnapshot.includes(d)) return true;
    return (
      state.dates.has(d) &&
      end >= retryFrom &&
      options.labelAttempts?.get(`${model.id}|${d}`) !== lastDay &&
      (state.labelled.get(d) ?? 0) < (state.dates.get(d) ?? 0)
    );
  });
  const work = [...new Set([...toSnapshot, ...toLabel])].sort();
  const result: SnapshotPassResult = {
    snapshots: [],
    labels: 0,
    pendingSnapshots: toSnapshot.length,
    pendingLabels: toLabel.length,
  };
  if (work.length === 0) return result;
  const members = [...new Set(await options.members(model.universe))].sort();
  const refs = options.refs
    ? await options.refs(members)
    : await db.transaction((tx) => instrumentRefs(tx, members));
  const chunkSize = options.chunkDates ?? 24;
  let chunks = 0;
  for (let i = 0; i < work.length; i += chunkSize) {
    if (options.maxChunks !== undefined && chunks >= options.maxChunks) break;
    chunks++;
    const chunk = work.slice(i, i + chunkSize);
    const snapDates = chunk.filter((d) => toSnapshot.includes(d));
    const labelDates = chunk.filter((d) => toLabel.includes(d));
    const done = await snapshotChunk(options, model, members, refs, snapDates, labelDates, lastDay);
    for (const d of labelDates) options.labelAttempts?.set(`${model.id}|${d}`, lastDay);
    result.snapshots.push(...done.snapshots);
    result.labels += done.labels;
    result.pendingSnapshots -= done.snapshots.length;
    result.pendingLabels -= labelDates.length;
    logger.info(
      {
        model: model.modelKey,
        from: chunk[0],
        to: chunk.at(-1),
        snapshots: done.snapshots.length,
        labels: done.labels,
        withPrices: done.withPrices,
      },
      'ml snapshots written',
    );
    if (done.warnings.length > 0)
      logger.warn(
        { model: model.modelKey, count: done.warnings.length, first: done.warnings.slice(0, 3) },
        'ml snapshot data warnings',
      );
  }
  // The availability report (brief §5): per feature, the earliest date ≥ 90% of members had it.
  if (result.snapshots.length > 0)
    await saveAvailability(
      db,
      model.id,
      featureAvailability(
        await snapshotRaw(options.research ?? db, model.id),
        features.map((f) => f.name),
      ),
    );
  return result;
}

async function snapshotChunk(
  options: SnapshotJobOptions,
  model: MlModelRow,
  members: readonly string[],
  refs: ReadonlyMap<string, InstrumentRef>,
  snapDates: readonly string[],
  labelDates: readonly string[],
  lastDay: string,
): Promise<{ snapshots: string[]; labels: number; withPrices: number; warnings: string[] }> {
  const features = options.features ?? FEATURE_SET_V1;
  const names = features.map((f) => f.name);
  const all = [...snapDates, ...labelDates].sort();
  const last = all.at(-1) as string;
  // Bars up to the last label's end (never past the last closed day); the view hides later bars.
  const to =
    [...labelDates]
      .map((d) => tradingDayAfter(d))
      .sort()
      .at(-1) ?? last;
  const loadTo = to > lastDay ? lastDay : to;
  const raw = new Map<string, Map<string, FeatureValues>>(snapDates.map((d) => [d, new Map()]));
  const labels: LabelRow[] = [];
  const batch = options.batchSize ?? 25;
  const usesFilings = features.some((f) => f.source === 'EDGAR replay');
  const usesEvents = features.some((f) => f.source === 'events store');
  const warnings = new Set<string>();
  for (let k = 0; k < members.length; k += batch) {
    const ids = members.slice(k, k + batch).filter((id) => refs.has(id));
    if (ids.length === 0) continue;
    const exprs = ids.flatMap((id) => featureSeries(id, features));
    // Always from the model's first date: Wilder-smoothed RSI depends on where its
    // history starts, so a fixed start keeps every value independent of chunking.
    // A labels-only chunk computes no features, so it needs bars from its first date only.
    const plans = planExprs(
      exprs,
      snapDates.length > 0 ? model.snapshotsFrom : (all[0] as string),
      loadTo,
    );
    const data = await loadData(
      options.prefetchBars ? await prefetched(options.history, plans, refs) : options.history,
      plans,
      refs,
      options.onProgress,
      new Set(ids),
    );
    // Feed notes every series carries (e.g. IEX volumes) aren't news; left-out members and gaps are.
    for (const w of data.warnings) if (!/IEX exchange trades only/.test(w)) warnings.add(w);
    if (usesFilings) {
      const filings = await options.fundamentals(
        options.userId,
        ids.map((id) => ({ id, symbol: refs.get(id)?.symbol ?? '' })),
        {
          perSymbolWarnings: false,
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        },
      );
      data.fundamentals = filings.byId;
    }
    if (usesEvents) {
      const reads = new Map(ids.map((id) => [id, new Set(['earnings.sue_ts'])]));
      data.events = options.events
        ? await options.events(reads)
        : await loadEventData(options.db, reads);
    }
    const view = new MarketView(data.series, new Set(), data.fundamentals, new Map(), data.events);
    for (const date of snapDates) {
      view.advance(closeOf(date));
      const byId = raw.get(date) as Map<string, FeatureValues>;
      for (const id of ids) byId.set(id, computeFeatures(id, view, features));
    }
    // Realised forward returns (O152): adjusted close 21 trading days on ÷ close on the date − 1.
    for (const date of labelDates) {
      const end = tradingDayAfter(date);
      for (const id of ids) {
        const bars = data.series.get(`${id}|1d|split_and_dividend|regular`);
        const at = bars?.find((b) => nyDate(new Date(Date.parse(b.end) - 1)) === date);
        const after = bars?.find((b) => nyDate(new Date(Date.parse(b.end) - 1)) === end);
        if (!at || !after || at.close.lte(0)) continue;
        const forwardReturn = after.close.div(at.close).minus(1).toNumber();
        if (Number.isFinite(forwardReturn))
          labels.push({ instrumentId: id, asOf: date, labelEnd: end, forwardReturn });
      }
    }
    await options.onProgress?.();
  }
  const written: string[] = [];
  for (const date of snapDates) {
    const byId = raw.get(date) as Map<string, FeatureValues>;
    const ids = [...byId.keys()].sort();
    const rows = ids.map((id) => byId.get(id) as FeatureValues);
    const z = transformCrossSection(rows, names);
    const snapshot: SnapshotRow[] = ids.map((id, i) => ({
      instrumentId: id,
      raw: rows[i] as FeatureValues,
      features: z[i] as FeatureValues,
    }));
    await saveSnapshots(options.research ?? options.db, model.id, date, snapshot);
    written.push(date);
  }
  await saveLabels(options.research ?? options.db, model.id, labels);
  // Members with a price-based feature on the chunk's last snapshot date: 0 means no bars.
  const lastSnap = snapDates.at(-1);
  const priced = lastSnap ? [...(raw.get(lastSnap)?.values() ?? [])] : [];
  const withPrices = priced.filter((r) => Object.values(r).some((v) => v !== null)).length;
  return { snapshots: written, labels: labels.length, withPrices, warnings: [...warnings] };
}

/** The request `loadData` makes for a plan (the same fields, so the answers line up). */
const requestFor = (plan: SeriesPlan, ref: InstrumentRef): BarRequest => ({
  ...plan.spec,
  symbol: ref.symbol,
  assetClass: ref.assetClass,
  from: plan.from,
  to: plan.to,
});

const requestKey = (r: BarRequest) =>
  [r.instrumentId, r.interval, r.from, r.to, r.adjustment, r.session].join('|');

/**
 * A provider that already holds a batch's bars, asked for in one call; a
 * request it does not hold goes to the provider underneath.
 */
async function prefetched(
  history: HistoricalDataProvider,
  plans: readonly SeriesPlan[],
  refs: ReadonlyMap<string, InstrumentRef>,
): Promise<HistoricalDataProvider> {
  if (!history.getBarsMany) return history;
  const requests = plans.flatMap((p) => {
    const ref = refs.get(p.spec.instrumentId);
    return ref ? [requestFor(p, ref)] : [];
  });
  const answers = await history.getBarsMany(requests);
  const held = new Map<string, BarSeries | Error>(
    requests.map((r, i) => [requestKey(r), answers[i] ?? new Error('No answer')]),
  );
  return {
    id: history.id,
    intervals: history.intervals,
    async getBars(request) {
      const answer = held.get(requestKey(request));
      if (answer instanceof Error) throw answer;
      return answer ?? history.getBars(request);
    },
  };
}
