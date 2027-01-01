import type { TradeStationSessions } from './tradestation';
import {
  loadData,
  MarketView,
  paperEvaluationInputs,
  type InstrumentRef,
  type LoadedData,
  planSeries,
  seriesExprs,
  watchOnlyInstruments,
} from '@tm/backtest';
import { PaperBroker } from '@tm/broker';
import {
  codeRule,
  applyBrokerUpdates,
  AT_OPEN_KIND,
  batchResendFacts,
  intentIdByKey,
  recordOrderNote,
  hasOrderNote,
  heldForBatch,
  holdForOpenBatch,
  unbookedBatchMembers,
  claimRuntimes,
  DbPaperBrokerStore,
  finishScheduled,
  getReconciledAt,
  heartbeatInstrumentId,
  hasBlockingIncident,
  pauseIncident,
  filledSince,
  resumeRuntime,
  runtimePauseReason,
  idempotencyKey,
  insertCycle,
  intentsByClientOrderId,
  loadEventData,
  loadOptionSignals,
  loadMlPredictions,
  loadRuntimeWork,
  lockPaperBroker,
  markOrderFailed,
  recordSendWait,
  sendWaitUntil,
  markOrderSubmitted,
  notify,
  openIncident,
  openPriceIncident,
  closePriceIncident,
  hasOpenIncidentOfKind,
  recentOrderStates,
  reconcileAccount,
  recordAudit,
  recordOrderIntent,
  recordTriggerEvent,
  releaseRuntime,
  requestCancel,
  resolveIncidentsOf,
  saveCycle,
  saveRuntimeState,
  scheduleKey,
  scheduleLeg,
  getSyncCursor,
  setSyncCursor,
  withTenant,
  type ActiveCycle,
  type Database,
  type RuntimeState,
  type RuntimeWork,
  type WorkingOrder,
  type Transaction,
  loadAccountRouting,
  type AccountRouting,
  feedScope,
  instrumentRefs,
  runtimeAccountId,
  type CredentialKey,
  recordSafetyClose,
  accountExposureBook,
  noteEntriesHeld,
  noteStrategyLossStop,
  recordIncidentEvent,
  openIncidentOf,
  entryHoldRefusal,
  stopRunAtLimit,
  buyCost,
  deployHoldState,
  liveSwitchOnSince,
  pauseRuntime,
  intentForLiveCheck,
  labHostSilentMin,
  runtimeSendsLive,
  sendCounts,
  setAccountKillSwitch,
  spendableCash,
  spendsCashOnly,
  workingBuyValue,
} from '@tm/db';
import { RuntimeBarCache, RuntimeSideData, RuntimeUniverses } from './runtime-cache';
import {
  addDays,
  batchSessionOf,
  heldForBatchAt,
  isBatchable,
  joinWindowAt,
  sendsAtOpen,
  positionIntentFor,
  fundamentalInstruments,
  eventInstruments,
  optionInstruments,
  mlReads,
  activeFromFor,
  NOT_SENT_REASON,
  collarAtRelease,
  sampledInSessionAt,
  collarWaitReason,
  type CollarRelease,
  holdsForOpenCollar,
  regularSessionOpenAt,
  isTerminalOrderState,
  nyClock,
  NO_PRICE_WAIT_MS,
  sendsExtendedHours,
  BrokerRejectedError,
  BrokerUnavailableError,
  checkPreTradeRisk,
  safetyCloseReason,
  stepStrategyTrail,
  strategyTrailDue,
  strategyTrailText,
  evaluateCondition,
  evaluateExpr,
  hasComparisons,
  listMembers,
  planSlots,
  rankUniverse,
  fundInRankOrder,
  fundingRoom,
  type EntryFunding,
  type FundingPick,
  groupStandingsView,
  scheduledPeriod,
  SCHEDULE_BAR_MINUTES,
  scheduleOf,
  normalSchedule,
  exitScheduleOf,
  readsThisInstrument,
  selectionOf,
  isCalendarSchedule,
  selectionCount,
  selectLegs,
  slotDefinition,
  groupDefinition,
  atrExpr,
  atrStopHit,
  atrStopInstrument,
  atrStopLevel,
  atrStopOf,
  atrStopDistance,
  expectedMoveBand,
  expectedMoveExpr,
  expectedMoveHit,
  expectedMoveRuleOf,
  trailingPeak,
  trailingStopHit,
  trailingStopLevel,
  trailingStopRuleOf,
  sizesFromAtr,
  riskSizingCap,
  stopCloseExpr,
  stopInterval,
  holdingReads,
  tradingDaysHeld,
  newRuntimeTriggerState,
  slotKey,
  slotModeOf,
  withContext,
  type Slot,
  type Schedule,
  type StrategyDefinition,
  newCycleState,
  nyDate,
  awaitsEntry,
  regularSession,
  planCycle,
  planEntry,
  rearmEntryTrigger,
  quoteAgeSec,
  sizeOrder,
  effectivePrice,
  accountOptionsExposure,
  type HeldContract,
  isOptionLeg,
  expiryStage,
  nextTradingDay,
  shortNearTheMoney,
  sharesCoverShortCall,
  optionRollDue,
  optionExitReason,
  type OptionHolding,
  walkExpressions,
  type BrokerAdapter,
  type MultiLegOrderRequest,
  type OptionOrderDetail,
  type BrokerOrderRequest,
  type BrokerOrderUpdate,
  type ConditionGroup,
  type CyclePlan,
  type HistoricalDataProvider,
  type LiveQuoteProvider,
  type PhaseName,
  type PlannedLeg,
  type PlannedOrder,
  type Quote,
  type SeriesResolver,
  type Truth,
  withPositions,
  isIndicatorOnlyClass,
  type BuiltinUniverse,
  type RiskCheckInput,
  wheelDecisionDue,
  runLimitReached,
} from '@tm/domain';
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import {
  livePriceCheck,
  readsStudio,
  runawayReason,
  studioStaleReason,
  type PriceCheck,
} from './live-guards';
import type { Logger } from 'pino';
import { demoProvider, type ProviderRegistry } from './providers';
import { decisionCloseOf } from './decision-close';
export { decisionCloseOf } from './decision-close';
import { accountResolver, createAccountRouter } from './account-router';
import type { BrokerRegistry } from './brokers';
import { createRoutedHistory } from './routed-history';
import { quotesForAccount } from './account-quotes';
import type { OptionsLifecycle } from './options-trading/lifecycle';
import { comboOf, manageCombos, placeComboLeg } from './options-trading/combos';
import { forgetRolls, startRoll, stepRoll } from './options-trading/rolls';
import {
  confirmAssignments,
  settleAssignedOptions,
  SUPERSEDED_PAUSE,
} from './options-trading/assignment';
import { dividendRisk } from './options-trading/dividends';
import {
  OptionQuoteCache,
  withOptionQuotes,
  type OptionQuoteSource,
} from './options-trading/quotes';
import {
  manageOptionOrders,
  optionsState,
  placeOptionFlatten,
  placeOptionLeg,
  settleExpiredOptions,
  type OptionPassContext,
} from './options-trading/orders';
import { QuoteHub } from './quote-hub';
import { quoteTrail, type RoutedQuotes } from './routed-quotes';
import { NO_COMPANY_FEED, type FundamentalsLoader } from './fundamentals';
import { equityLimits } from './equity-limits';
import { planVolTargetPass } from './vol-target-runtime';
import { planMachinePass } from './machine-runtime';
import { isWashRefusal, noteEntryNotTaken, WASH_WAIT_MS, washGaveUpReason } from './send-refusals';
import { batchesAccount, runOpenBatch, syncBatchOrders, type OpeningPrice } from './open-batch';
import { resendCandidates, resendSession, stepBatchResends } from './open-batch-resend';
import { AUCTION_OPENS_WARNING } from '@tm/alpaca';
import { explainCondition } from '@tm/domain/trigger-explain';
import { planProcessPass } from './wheel-runtime';
import {
  effectivePriceAgeSec,
  feedIncidentSummary,
  feedVerdict,
  type FeedVerdict,
  type WatchedPrice,
} from './feed-watch';
import { isThrottled, type AccountSyncGate } from './account-sync';
import {
  AUTO_RESUME,
  autoResumeStep,
  REJECT_RETRIES,
  rejectsResumeStep,
  type AutoPauseKind,
} from './auto-resume';
import { setupRuns } from './setup-runs';

/**
 * The paper runtime (Design v1.0 §6.5–6.9, §8; ADR 0012). Each pass over a
 * leased runtime, inside its tenant and one transaction:
 *
 * 1. the paper broker works its orders against the live demo feed;
 * 2. broker updates are applied to the app's orders (§8.5);
 * 3. on a newly completed bar, the Entry and Exit conditions are evaluated
 *    with the same evaluator as the back test, and trigger events recorded;
 * 4. each active cycle is planned with `planCycle`, and due legs are sized,
 *    risk-checked immediately before submission (§8.6) and placed.
 *
 * Every decision is rebuilt from durable records, so a restart resumes without
 * placing anything twice; the idempotency key backs that up at the broker.
 */

export interface RuntimeWorkerOptions {
  db: Database;
  workerId: string;
  /** The demo feed's history as of `now`; other feeds' bars come from `providers` by route. */
  history: (now: () => Date) => HistoricalDataProvider;
  /** The built-in demo feed's prices; other providers come from `providers`. */
  quotes: (now: () => Date) => LiveQuoteProvider;
  /** Market-data providers for non-demo feeds (ADR 0016). */
  providers?: ProviderRegistry;
  /** Broker platforms for non-demo accounts (ADR 0018). */
  brokers?: BrokerRegistry;
  /** Opens stored provider credentials; only the worker has it (ADR 0015). */
  privateKey?: CredentialKey | undefined;
  /** N959: TradeStation sign-ins, for accounts there (ADR 0242). */
  signIns?: TradeStationSessions | undefined;
  now?: () => Date;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  leaseSeconds?: number;
  /** Tests only: wraps the broker the pass talks to, e.g. to inject faults. */
  wrapBroker?: (broker: BrokerAdapter) => BrokerAdapter;
  /** Point-in-time company filings, for strategies with fundamental metrics (v1.2 item 6). */
  fundamentals?: FundamentalsLoader;
  /**
   * Bars, group members and other data kept between passes (ADR 0087). The
   * worker always has them; without them (some tests) every pass loads afresh.
   */
  caches?: RuntimeCaches;
  /**
   * Least time between two passes over one runtime (ADR 0087). Each pass asks
   * the broker for updates and the feed for prices, so passing every second
   * spent a single Alpaca key's 200 requests a minute on its own. Tests leave
   * it at 0 and drive passes themselves.
   */
  passEveryMs?: number;
  /**
   * One account sync shared by the strategies on an account (N282, ADR 0097).
   * The worker always has it; tests leave it out and every pass syncs.
   */
  accountSync?: AccountSyncGate;
  /**
   * The options lifecycle job (options brief v0.2 §5.8, ADR 0123): set only
   * while OPTIONS_TRADING_ENABLED is on. It runs on an options account before
   * that account's reconciliation pass. Without it nothing options-related runs.
   */
  optionsLifecycle?: OptionsLifecycle | undefined;
  /** A built-in stock group's members, as back tests resolve them (ADR 0080, 0087). */
  resolveUniverse?: (
    userId: string,
    group: BuiltinUniverse,
  ) => Promise<{ ids: string[]; warnings: string[] }>;
}

/** Data besides bars that a pass reads, kept for a minute when caches are on. */
type SideData = Pick<LoadedData, 'fundamentals' | 'options' | 'events' | 'ml'>;

export interface RuntimeCaches {
  bars: RuntimeBarCache;
  universes: RuntimeUniverses;
  side: RuntimeSideData<SideData>;
  /** Live prices shared by every runtime, one feed request at a time (N328). */
  quotes: QuoteHub;
  /** Options quotes, asked at most every 15 seconds a contract (options brief §8.2). */
  optionQuotes?: OptionQuoteCache;
}

export function createRuntimeCaches(
  resolveUniverse?: RuntimeWorkerOptions['resolveUniverse'],
  logger?: Pick<Logger, 'info' | 'warn'>,
): RuntimeCaches {
  return {
    bars: new RuntimeBarCache(),
    universes: new RuntimeUniverses(resolveUniverse),
    side: new RuntimeSideData<SideData>(),
    quotes: new QuoteHub({ logger, trail: quoteTrail }),
    optionQuotes: new OptionQuoteCache(),
  };
}

/** Options quotes for a worker without caches (tests): kept for the process. */
const OPTION_QUOTES = new OptionQuoteCache();

const ZERO = new Decimal(0);

/**
 * Own standings' metric values by runtime (N437): a past bar's value never
 * changes, so each pass reads the year it needs from here and works out only
 * the new bar. Dropped when it grows past its bound, then rebuilt as needed.
 */
const STANDING_MEMOS = new Map<string, Map<string, number | null>>();
const STANDING_MEMO_LIMIT = 400_000;
function standingMemoFor(runtimeId: string): Map<string, number | null> {
  let memo = STANDING_MEMOS.get(runtimeId);
  if (!memo || memo.size > STANDING_MEMO_LIMIT) {
    memo = new Map();
    STANDING_MEMOS.set(runtimeId, memo);
  }
  return memo;
}
/**
 * How long before the close the paper runtime flattens at session end (N256,
 * O156): from 3:59 PM ET (12:59 PM on early-close days) since N944, so the
 * market order goes out in the session's last minute. Back tests close at the
 * last bar's close.
 */
export const SESSION_END_LEAD_MS = 60_000;

/** N944: tries of a stock close at session end, the 3:59 PM one included. */
const FLATTEN_TRIES = 3;

/**
 * Safety defaults (§8.5, §8.6; ADR 0014), on the runtime's clock. They are
 * constants until per-account settings arrive with Phase 4.
 */
export const SAFETY = {
  /** How often each account is reconciled against the broker. */
  reconcileEveryMs: 60_000,
  /** Rejected or failed orders in a row that pause a strategy. */
  rejectsInARow: 3,
  /** How long the broker may not answer before its strategies pause. */
  brokerDownPauseMs: 60_000,
  /** How long prices may stay stale or missing, after the staleness threshold, before a pause. */
  feedLossPauseMs: 60_000,
  /** How long Alpaca may keep answering "too many requests" before a pause (N282). */
  throttledPauseMs: 300_000,
} as const;

/** How long prices must stay current before a price incident closes itself (N328). */
export const FEED_CLEAR_MS = 30_000;

/** What went wrong with the broker during a pass. */
interface PassHealth {
  brokerDown: boolean;
  /** The broker answered "too many requests": it is there, the key is over its limit (N282). */
  throttled?: boolean;
  /** Whether the price feed gave a fresh price this pass (N276); quiet quotes then count as current. */
  feedLive?: boolean;
  /**
   * An order was failed at send this pass (N685): the run's work is read again
   * before planning, so its cycle settles in this pass, not the next.
   */
  refusedAtSend?: boolean;
}

/** Latest values of the series a condition reads, for the trigger event (§8.2). */
function leafValues(
  condition: ConditionGroup,
  view: SeriesResolver,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const e of walkExpressions(condition)) {
    if (e.kind !== 'market' && e.kind !== 'indicator' && e.kind !== 'position') continue;
    out[e.id] = evaluateExpr(e, view)?.toString() ?? null;
  }
  return out;
}

/**
 * The close a kept-as-saved stop may read (N225): the latest close of `expr`,
 * or undefined when there is no close, no bar end, no Entry fill yet, or the
 * bar ended before Entry first filled. A bar ending exactly at the fill counts.
 */
export function closeSinceFill(
  view: SeriesResolver,
  expr: ReturnType<typeof stopCloseExpr>,
  firstFill: number | undefined,
): Decimal | undefined {
  const close = evaluateExpr(expr, view);
  const at = view.barEnd?.(expr, 0);
  if (!close || at === undefined || firstFill === undefined || at < firstFill) return undefined;
  return close;
}

export type PassOutcome = 'lost' | 'done';

export async function runRuntimePass(
  options: RuntimeWorkerOptions,
  runtimeId: string,
  userId: string,
): Promise<PassOutcome> {
  const { db, workerId, logger } = options;
  const clock = options.now ?? (() => new Date());
  // N476: re-read after the per-user lock and the price fetch below, so a price
  // fetched for this pass is never stamped after the pass's own time.
  let now = clock();
  const at = () => now;
  const providers: ProviderRegistry = {
    demo: demoProvider(options.quotes, options.history),
    ...options.providers,
  };

  // A member without a price feed of their own uses the admin's shared ones (N237, ADR 0084).
  const feeds = await feedScope(db, userId, 'prices');
  return withTenant(db, { userId }, async (tx) => {
    await lockPaperBroker(tx, userId);
    now = clock();
    // Bars, like prices, come through the tenant's routes (ADR 0017).
    const history = createRoutedHistory({
      inTenant: feeds.shared ? feeds.inTenant : (fn) => fn(tx),
      userId: feeds.userId,
      now: at,
      providers,
      privateKey: options.privateKey,
    });
    // Prices come from the run's account's own feeds when it has any (ADR 0108),
    // otherwise through the tenant's routes, failing over between feeds (ADR 0016).
    const accountQuotes = await quotesForAccount({
      tx,
      userId,
      accountId: await runtimeAccountId(tx, runtimeId),
      now,
      providers,
      privateKey: options.privateKey,
      logger,
      feeds,
      decide: true,
      hub: options.caches?.quotes,
    });
    // Options (ADR 0123): only while the switch is on, contracts are priced from
    // the run's broker on the options budget; with it off the quotes are as before.
    const optionQuotes: OptionQuoteSource | undefined = options.optionsLifecycle
      ? withOptionQuotes(accountQuotes, {
          cache: options.caches?.optionQuotes ?? OPTION_QUOTES,
          now,
          isOption: (id) => work?.instruments.get(id)?.assetClass === 'option',
        })
      : undefined;
    const quotes = optionQuotes ?? accountQuotes;
    const store = new DbPaperBrokerStore(tx, userId);
    const paper = new PaperBroker({ quotes, store, now: at });

    let work: RuntimeWork | undefined = await loadRuntimeWork(tx, runtimeId, workerId);
    if (!work) return 'lost';
    // A Selection group's members: a list as stored, or a built-in group looked up (ADR 0087).
    const group = await groupMembers(options, tx, work, now);
    const withMembers = (w: RuntimeWork): RuntimeWork => {
      if (group)
        for (const [id, ref] of group.refs) if (!w.instruments.has(id)) w.instruments.set(id, ref);
      return w;
    };
    work = withMembers(work);
    const members = group?.ids ?? listMembers(work.definition);
    // Every price this pass reads, asked for together (ADR 0087): one request
    // for all the holdings instead of one each, every pass.
    await quotes.prefetch(watchedInstruments(work, new Set(members)));
    now = clock();
    // The account's feed stopped and it is set to pause: this run is paused now too.
    if (quotes.step?.kind === 'pause')
      work = withMembers((await loadRuntimeWork(tx, runtimeId, workerId)) ?? work);

    // Each account's orders go to its own platform: the demo one to the simulator (ADR 0018).
    const accounts = await loadAccountRouting(tx, work.accounts);
    // N958 (ADR 0241): a dry run's orders go to the simulator, whatever its account: the
    // decisions are real, the fills simulated, and the broker never sees an order.
    const router = createAccountRouter({
      paper,
      resolve: work.dryRun
        ? () => Promise.resolve(paper)
        : accountResolver({
            tx,
            userId,
            accounts,
            paper,
            brokers: options.brokers,
            privateKey: options.privateKey,
            signIns: options.signIns,
            now: at,
          }),
    });
    const broker = options.wrapBroker ? options.wrapBroker(router) : router;
    if (optionQuotes) {
      optionQuotes.attach(broker, work.accountId);
      await optionQuotes.prefetch(
        watchedInstruments(work, new Set(members)).filter(
          (r) => work?.instruments.get(r.instrumentId)?.assetClass === 'option',
        ),
      );
    }

    // 1–2. Orders at the broker move on; read what happened.
    const health: PassHealth = { brokerDown: false };
    await paper.tick();
    await sendCancels(broker, work, health);
    // N686 (ADR 0189): the account's open batch, put together at 9:27 AM ET, and
    // what it booked, before this run's own orders go.
    const openingPrice: OpeningPrice = async (ref, date) => {
      const session = regularSession(date);
      if (!session) return undefined;
      const auctions = createRoutedHistory({
        inTenant: feeds.shared ? feeds.inTenant : (fn) => fn(tx),
        userId: feeds.userId,
        now: at,
        providers,
        privateKey: options.privateKey,
        openingAuctions: true,
      });
      const series = await auctions.getBars({
        instrumentId: ref.instrumentId,
        symbol: ref.symbol,
        assetClass: 'stock',
        interval: '5m',
        from: date,
        to: date,
        adjustment: 'none',
        session: 'regular',
      });
      const first = series.bars.find((b) => Date.parse(b.start) === Date.parse(session.open));
      if (!first) return undefined;
      return {
        price: first.open,
        source: series.warnings.includes(AUCTION_OPENS_WARNING) ? 'official_open' : 'first_trade',
      };
    };
    if (
      await runOpenBatch(tx, {
        userId,
        accountIds: work.accounts,
        accounts,
        broker,
        quotes,
        now,
        logger,
        openingPrice,
      })
    )
      work = withMembers((await loadRuntimeWork(tx, runtimeId, workerId)) ?? work);
    await submitReady(tx, { work, broker, quotes, now, clock, logger, health, accounts });
    const sync = await syncUpdates(tx, broker, work, health, now, options.accountSync, logger);
    // The fills just read are the book the assignment check compares with the
    // broker's: a short bought back and shares traded in the same pass are no
    // assignment (SS2: a broken sold set closes its legs and settles its shares at once).
    if (sync.changed && optionQuotes)
      work = withMembers((await loadRuntimeWork(tx, runtimeId, workerId)) ?? work);
    // Options the broker removed after expiry are settled before reconciliation
    // looks, so a worthless expiry is no mismatch (§8.3, ADR 0123).
    if (optionQuotes && (await settleExpiredOptions(tx, { work, broker, now, logger })) > 0)
      work = withMembers((await loadRuntimeWork(tx, runtimeId, workerId)) ?? work);
    // So is an assignment, inferred from what the broker holds (§8.3, Phase O2);
    // the next morning it is checked against the broker's own record.
    if (optionQuotes) {
      const before = structuredClone(work.state.options);
      if ((await settleAssignedOptions(tx, { work, broker, now, logger })) > 0) {
        const assigned = work.state.options?.assigned;
        work = withMembers((await loadRuntimeWork(tx, runtimeId, workerId)) ?? work);
        work.state.options = { ...before, ...work.state.options, assigned };
      }
      await confirmAssignments(tx, { work, broker, now, logger });
      // Phase O3: rolls and deferred share closes of cycles that have ended.
      forgetRolls({ work });
    }
    // 3. Periodic reconciliation against the broker (§8.5).
    const healed = sync.complete
      ? await reconcile(tx, broker, work, now, sync.unknown, health, options.optionsLifecycle)
      : 0;
    if (sync.changed || healed > 0 || health.refusedAtSend)
      work = withMembers((await loadRuntimeWork(tx, runtimeId, workerId)) ?? work);

    // 4. Automatic pauses (§8.6): a broker that stops answering, prices that go stale.
    work = await watchBroker(tx, work, now, health);
    if (work.status === 'running')
      work = await watchFeed(tx, work, quotes, now, new Set(members), health);
    else if (work.status === 'paused' && !work.pausedByHand) {
      // A mismatch or repeated-rejects pause can lift itself too (N301).
      if (!work.state.autoPause) await adoptPause(tx, work, now);
      // A pause for a passing outage lifts itself once the cause has cleared (N283).
      if (work.state.autoPause)
        work = await autoResume(tx, work, quotes, now, new Set(members), health);
    }
    if (work.status === 'running' && work.state.autoPause) work.state.autoPause = undefined;

    if (work.pausedByHand) {
      // N671 (ADR 0185): paused by a person. Broker updates above are still
      // read, but no decision is made and nothing is placed, re-priced or
      // replaced; no state moves. Unpausing skips what fell inside the pause.
      await saveRuntimeState(tx, work.id, work.state, now);
    } else if (work.status !== 'stopped' && work.volTarget) {
      // A vol-target allocation plans its own passes (N994, ADR 0256); the plumbing above is shared.
      const vtWork = work;
      await planVolTargetPass(tx, {
        work: vtWork,
        quotes,
        history,
        now,
        logger,
        health,
        caches: options.caches,
        scope: feeds.userId,
        submit: (t, intentId, request) =>
          submit(t, { broker, work: vtWork, logger, health, now }, intentId, request),
      });
      if (work.status === 'running') await watchRejects(tx, work, now);
    } else if (work.status !== 'stopped' && work.machine) {
      // A state machine plans its own passes (ADR 0124 P3a); the plumbing above is shared.
      const machineWork = work;
      await planMachinePass(tx, {
        work: machineWork,
        quotes,
        history,
        now,
        logger,
        health,
        caches: options.caches,
        scope: feeds.userId,
        feedOf: (id, symbol) => history.feedOf(id, symbol),
        submit: (t, intentId, request) =>
          submit(t, { broker, work: machineWork, logger, health, now }, intentId, request),
      });
      if (work.status === 'running') await watchRejects(tx, work, now);
    } else if (work.status !== 'stopped') {
      await planPass(tx, {
        work,
        broker,
        history,
        quotes,
        optionQuotes,
        now,
        logger,
        health,
        accounts,
        fundamentals: options.fundamentals,
        members,
        caches: options.caches,
        scope: feeds.userId,
      });
      if (work.status === 'running') await watchRejects(tx, work, now);
    } else {
      await saveRuntimeState(tx, work.id, work.state, now);
    }
    // N772: a run at its run-until date, or whose first cycle closed, stops itself.
    const limitReason = await stopRunAtLimit(tx, work, now);
    if (limitReason)
      logger.info({ runtimeId, reason: limitReason }, 'run limit reached: run stopped');
    // The next pass waits `passEveryMs` (ADR 0087), so a runtime's requests to
    // its feed and broker stay within the key's limit.
    await releaseRuntime(tx, runtimeId, workerId, options.passEveryMs ?? 0);
    return 'done';
  });
}

/**
 * Reads every account's new updates and applies them to the matching orders.
 * Updates for orders the app never placed are handed to reconciliation.
 */
async function syncUpdates(
  tx: Transaction,
  broker: BrokerAdapter,
  work: RuntimeWork,
  health: PassHealth,
  now: Date,
  gate?: AccountSyncGate,
  logger?: RuntimeWorkerOptions['logger'],
) {
  let changed = false;
  let complete = true;
  const unknown = new Map<string, string[]>();
  for (const accountId of work.accounts) {
    const t = now.getTime();
    // Another strategy on the account synced it moments ago: its updates are
    // already applied, so read its outcome instead of asking again (N282).
    if (gate && !gate.due(accountId, t)) {
      const last = gate.outcome(accountId);
      if (last?.brokerDown) health.brokerDown = true;
      if (last?.throttled) health.throttled = true;
      if (last?.brokerDown || last?.throttled) complete = false;
      continue;
    }
    const before = { brokerDown: health.brokerDown, throttled: health.throttled ?? false };
    health.brokerDown = false;
    health.throttled = false;
    await syncAccount(accountId);
    gate?.record(accountId, t, { brokerDown: health.brokerDown, throttled: health.throttled });
    health.brokerDown ||= before.brokerDown;
    health.throttled ||= before.throttled;
  }
  return { changed, complete, unknown };

  async function syncAccount(accountId: string) {
    let cursor = await getSyncCursor(tx, accountId);
    let done = false;
    for (let page = 0; page < 20 && !done; page++) {
      let result: Awaited<ReturnType<BrokerAdapter['updates']>>;
      try {
        result = await broker.updates(accountId, cursor);
      } catch (e) {
        if (!(e instanceof BrokerUnavailableError)) throw e;
        markUnavailable(health, e);
        complete = false;
        break;
      }
      if (result.updates.length > 0) {
        const byClient = new Map<string, BrokerOrderUpdate[]>();
        for (const u of result.updates) {
          byClient.set(u.clientOrderId, [...(byClient.get(u.clientOrderId) ?? []), u]);
        }
        const intents = await intentsByClientOrderId(tx, [...byClient.keys()]);
        const strangers = new Map<string, BrokerOrderUpdate[]>();
        for (const [client, updates] of byClient) {
          const intentId = intents.get(client);
          if (!intentId) {
            strangers.set(client, updates);
            continue;
          }
          const r = await applyBrokerUpdates(tx, intentId, updates);
          if (r.applied > 0) changed = true;
        }
        // N686: the account's net order at the open is no run's, but the app's own.
        if (strangers.size > 0) {
          const batch = await syncBatchOrders(
            tx,
            { userId: work.userId, logger: logger ?? QUIET },
            strangers,
          );
          if (batch.changed) changed = true;
          for (const client of batch.unknown)
            unknown.set(accountId, [...(unknown.get(accountId) ?? []), client]);
        }
      }
      done = result.cursor === cursor || result.updates.length === 0;
      cursor = result.cursor;
    }
    if (!done) complete = false;
    await setSyncCursor(tx, work.userId, accountId, cursor);
  }
}

const QUIET = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Notes a broker request that failed: throttled is not silent (N282). */
function markUnavailable(health: PassHealth, e: unknown) {
  if (isThrottled(e)) health.throttled = true;
  else health.brokerDown = true;
}

/**
 * N961 (ADR 0244): accounts this process has matched against the broker since it
 * started. A live order waits until its account is in here (start-up matching).
 */
const MATCHED_SINCE_START = new Set<string>();

/** Reconciles each account that is due, or at once when the stream showed unknown orders. */
async function reconcile(
  tx: Transaction,
  broker: BrokerAdapter,
  work: RuntimeWork,
  now: Date,
  unknown: Map<string, string[]>,
  health: PassHealth,
  lifecycle?: OptionsLifecycle,
): Promise<number> {
  let healed = 0;
  for (const accountId of work.accounts) {
    const last = await getReconciledAt(tx, accountId);
    const strangers = [...new Set(unknown.get(accountId) ?? [])];
    // N961: this process matches each account against the broker once before its first live send.
    const due =
      !last ||
      !MATCHED_SINCE_START.has(accountId) ||
      now.getTime() - last.getTime() >= SAFETY.reconcileEveryMs;
    if (!due && strangers.length === 0) continue;
    try {
      // Options lifecycle first (§5.8, ADR 0123): what it explains is no mismatch.
      if (lifecycle) await lifecycle.beforeReconcile(tx, broker, accountId, now);
      const r = await reconcileAccount(tx, broker, {
        userId: work.userId,
        accountId,
        now,
        unknownClientOrderIds: strangers,
      });
      MATCHED_SINCE_START.add(accountId);
      healed += r.healed + (r.incidentId ? 1 : 0);
    } catch (e) {
      if (!(e instanceof BrokerUnavailableError)) throw e;
      markUnavailable(health, e);
    }
  }
  return healed;
}

/**
 * Pauses the runtime once the broker has not answered for a while, or has
 * kept answering "too many requests" for longer (N282); clears when it answers.
 */
async function watchBroker(
  tx: Transaction,
  work: RuntimeWork,
  now: Date,
  health: PassHealth,
): Promise<RuntimeWork> {
  const t = now.getTime();
  if (!health.throttled) work.state.throttledSince = undefined;
  else work.state.throttledSince ??= t;
  if (!health.brokerDown && !health.throttled) {
    if (work.state.brokerDownSince === undefined) return work;
    work.state.brokerDownSince = undefined;
    await resolveIncidentsOf(
      tx,
      work.userId,
      'broker_disconnected',
      work.id,
      'The broker is answering again',
    );
    return work;
  }
  if (health.brokerDown) work.state.brokerDownSince ??= t;
  if (work.status !== 'running') return work;
  const silentFor = work.state.brokerDownSince === undefined ? 0 : t - work.state.brokerDownSince;
  const throttledFor = work.state.throttledSince === undefined ? 0 : t - work.state.throttledSince;
  // The rules "Broker silent" and "Alpaca throttling" (inventory 2.1, 2.2; N614)
  // hold the waits: the person's own, or the defaults (60 s, 5 minutes).
  if (!health.brokerDown && !health.throttled) return work;
  const silentRule = await codeRule(tx, work.userId, 'broker_silent');
  const throttledRule = await codeRule(tx, work.userId, 'broker_throttled');
  let kind: AutoPauseKind;
  let summary: string;
  let ruleId: string | undefined;
  if (health.brokerDown && silentFor >= silentRule.durationMs) {
    kind = 'broker_disconnected';
    summary = `The paper broker has not answered for ${Math.round(silentFor / 1000)} seconds.`;
    ruleId = silentRule.ruleId;
  } else if (health.throttled && throttledFor >= throttledRule.durationMs) {
    kind = 'broker_throttled';
    summary = `Alpaca has refused requests as over its limit for ${Math.round(throttledFor / 60_000)} minutes.`;
    ruleId = throttledRule.ruleId;
  } else {
    return work;
  }
  // Data incidents and their pauses use the broker_disconnected kind (no new incident kind).
  await openIncident(tx, {
    userId: work.userId,
    kind: 'broker_disconnected',
    runtimeId: work.id,
    summary,
    pause: [work.id],
    link: `/orders?strategy=${work.strategyId}`,
    ruleId,
    band: ruleId ? 'hard' : undefined,
  });
  work.state.autoPause = { kind, reason: summary.slice(0, 500), at: t };
  return { ...work, status: 'paused' };
}

/**
 * Checks the live prices the rules depend on (§8.6): stale or missing prices
 * open an incident at once (orders are already refused by the stale-data risk
 * check) and pause the strategy if one stays that way. A quiet stock whose
 * price has not changed is not stale while the feed is live (N276, ADR 0096).
 */
async function watchFeed(
  tx: Transaction,
  work: RuntimeWork,
  quotes: LiveQuoteProvider,
  now: Date,
  members: ReadonlySet<string> = new Set(),
  health?: PassHealth,
): Promise<RuntimeWork> {
  const t = now.getTime();
  const limit = work.definition.execution.staleDataSec;
  const verdict = await readFeed(tx, work, quotes, now, members);
  if (health) health.feedLive = verdict.feedLive;
  work.state.staleSinceBy = verdict.staleSince;
  const link = `/orders?strategy=${work.strategyId}`;
  // An incident opened before N328 has no start of its own: it began when prices went stale.
  if (work.state.feedIncidentAt === undefined && work.state.staleSince !== undefined)
    work.state.feedIncidentAt = work.state.staleSince;
  if (verdict.bad.length === 0 && verdict.silent.length === 0) {
    work.state.staleSince = undefined;
    if (work.state.feedIncidentAt === undefined) return work;
    // Prices must stay current for a while before the incident closes, so a
    // feed that flickers is one incident, not one per pass (N328).
    work.state.feedClearSince ??= t;
    if (t - work.state.feedClearSince < FEED_CLEAR_MS) return work;
    await closePriceIncident(tx, {
      userId: work.userId,
      runtimeId: work.id,
      durationSec: (work.state.feedClearSince - work.state.feedIncidentAt) / 1000,
      why: 'prices were current again for 30 seconds',
      link,
    });
    work.state.feedIncidentAt = undefined;
    work.state.feedClearSince = undefined;
    return work;
  }
  work.state.feedClearSince = undefined;
  work.state.feedIncidentAt ??= t;
  if (verdict.bad.length > 0) work.state.staleSince ??= t;
  else work.state.staleSince = undefined;
  await openPriceIncident(tx, {
    userId: work.userId,
    runtimeId: work.id,
    summary: feedIncidentSummary(verdict, limit),
    // The rule "Prices stale" (inventory 2.3; N614): the threshold is the strategy's own (D5).
    ruleId: (await codeRule(tx, work.userId, 'prices_stale')).ruleId,
    bad: verdict.bad.length > 0,
    symbols: [...verdict.problems.map((p) => p.symbol), ...verdict.silent.map((s) => s.symbol)],
    link,
  });
  if (verdict.lost.length === 0) return work;
  const longest = Math.max(...verdict.lost.map((l) => l.seconds));
  const throttled = verdict.problems.some((p) => p.reason === 'throttled');
  const lostSummary = `Live prices for ${verdict.lost.map((l) => l.symbol).join(', ')} have been unavailable for ${longest} seconds${throttled ? ' (Alpaca refused the requests as over the key’s limit)' : ''}.`;
  // The rule "Live prices lost" (inventory 2.4; N614).
  const lostRule = await codeRule(tx, work.userId, 'prices_lost');
  await openIncident(tx, {
    userId: work.userId,
    kind: 'feed_loss',
    runtimeId: work.id,
    summary: lostSummary,
    pause: [work.id],
    ruleId: lostRule.ruleId,
    band: lostRule.ruleId ? 'hard' : undefined,
    link,
    // One notice per outage, naming what it paused (N328).
    notify: 'first_of_kind',
  });
  work.state.autoPause = { kind: 'feed_loss', reason: lostSummary.slice(0, 500), at: t };
  return { ...work, status: 'paused' };
}

/** The watched prices' verdict this pass (N276), without opening incidents. */
async function readFeed(
  tx: Transaction,
  work: RuntimeWork,
  quotes: LiveQuoteProvider,
  now: Date,
  members: ReadonlySet<string>,
): Promise<FeedVerdict> {
  const limit = work.definition.execution.staleDataSec;
  const prices: WatchedPrice[] = [];
  const why = (quotes as Partial<Pick<RoutedQuotes, 'missReason'>>).missReason;
  for (const { instrumentId, symbol } of watchedInstruments(work, members)) {
    // A contract's quote is judged when an order is sent (§8.2), never as the run's feed.
    if (work.instruments.get(instrumentId)?.assetClass === 'option') continue;
    const quote = await quotes.latestQuote({ instrumentId, symbol });
    prices.push({ instrumentId, symbol, quote, miss: quote ? undefined : why?.(instrumentId) });
  }
  const anyFresh = prices.some((p) => p.quote?.marketOpen && quoteAgeSec(p.quote, now) <= limit);
  const anyQuiet = prices.some((p) => p.quote?.marketOpen && quoteAgeSec(p.quote, now) > limit);
  // Nothing watched moved: ask a liquid instrument whether the feed itself is live.
  const heartbeat =
    !anyFresh && anyQuiet ? await heartbeatQuote(tx, quotes, work.instruments) : undefined;
  const verdict = feedVerdict({
    prices,
    heartbeat,
    now,
    staleDataSec: limit,
    // How long prices may stay stale before the pause: the rule "Live prices lost" (N614).
    pauseAfterMs: (await codeRule(tx, work.userId, 'prices_lost')).durationMs,
    staleSince: work.state.staleSinceBy ?? {},
  });
  return verdict;
}

/**
 * Lifts a pause for a passing outage once its cause has cleared (N283, ADR
 * 0097): the broker answers again, or the prices are current. Only while the
 * runtime is still paused for that reason and nothing that needs a person is
 * open on it.
 */
async function autoResume(
  tx: Transaction,
  work: RuntimeWork,
  quotes: LiveQuoteProvider,
  now: Date,
  members: ReadonlySet<string>,
  health: PassHealth,
): Promise<RuntimeWork> {
  const pause = work.state.autoPause;
  if (!pause) return work;
  const t = now.getTime();
  if ((await runtimePauseReason(tx, work.id)) !== pause.reason) {
    work.state.autoPause = undefined;
    return work;
  }
  // Anything that needs a person open on the runtime or its accounts holds it
  // until it is resolved: by a person, or by a clean reconciliation (N301).
  const blocked = await hasBlockingIncident(tx, work.id, work.accounts, {
    exceptOwnRejects: pause.kind === 'repeated_rejects',
  });
  let healthy: boolean;
  if (pause.kind === 'feed_loss') {
    const verdict = await readFeed(tx, work, quotes, now, members);
    work.state.staleSinceBy = verdict.staleSince;
    healthy = verdict.bad.length === 0;
  } else {
    healthy = !health.brokerDown && !health.throttled;
  }
  const rejects = pause.kind === 'repeated_rejects';
  const step = rejects
    ? rejectsResumeStep({ pause, retries: work.state.rejectRetries ?? 0, blocked, now: t })
    : autoResumeStep({
        pause,
        counts: work.state.autoResumes,
        today: nyDate(now),
        healthy: healthy && !blocked,
        now: t,
      });
  const link = `/orders?strategy=${work.strategyId}`;
  if (step.action === 'wait') {
    work.state.autoPause = step.pause;
    return work;
  }
  // Inventory 3.2 and 3.3 (N608): the pause's own incident records each automatic step.
  const pauseIncident = () =>
    pause.kind === 'reconciliation_mismatch'
      ? openIncidentOf(tx, 'reconciliation_mismatch', { accountId: work.accountId }, true)
      : openIncidentOf(
          tx,
          rejects
            ? 'repeated_rejects'
            : pause.kind === 'feed_loss'
              ? 'feed_loss'
              : 'broker_disconnected',
          { runtimeId: work.id },
          true,
        );
  if (step.action === 'give_up') {
    work.state.autoPause = step.pause;
    const incidentId = await pauseIncident();
    if (incidentId)
      await recordIncidentEvent(tx, {
        userId: work.userId,
        incidentId,
        kind: 'gave_up',
        actor: 'system',
        note: rejects
          ? `${work.strategyName} stays paused: refused again after ${REJECT_RETRIES} automatic retries with nothing filled.`
          : `${work.strategyName} stays paused: it already resumed on its own ${AUTO_RESUME.perDay} times today.`,
        dedupeKey: `gave_up:${work.id}:${pause.at}`,
      });
    await notify(tx, {
      userId: work.userId,
      kind: rejects ? 'risk_pause' : 'disconnect',
      title: `${work.strategyName} stays paused`,
      body: rejects
        ? `Its orders were refused again after ${REJECT_RETRIES} automatic retries at the open, with nothing filled in between. ${pause.reason} Resume it from Orders once the cause is fixed.`
        : `It already resumed on its own ${AUTO_RESUME.perDay} times today. Resume it from Orders when you are ready.`,
      link,
      resourceType: 'strategy_runtime',
      resourceId: work.id,
      dedupeKey: rejects
        ? `auto_resume_cap:${work.id}:${pause.at}`
        : `auto_resume_cap:${work.id}:${nyDate(now)}`,
    });
    return work;
  }
  if (!(await resumeRuntime(tx, work.userId, work.id))) return work;
  {
    const incidentId = await pauseIncident();
    if (incidentId)
      await recordIncidentEvent(tx, {
        userId: work.userId,
        incidentId,
        kind: rejects ? 'retry_scheduled' : 'auto_resumed',
        actor: 'system',
        note: rejects
          ? `${work.strategyName} retries at the market open (automatic retry ${step.attempt} of ${REJECT_RETRIES}).`
          : `${work.strategyName} resumed on its own (automatic resume ${step.attempt} of ${AUTO_RESUME.perDay} today).`,
      });
  }
  if (rejects) {
    await resolveIncidentsOf(
      tx,
      work.userId,
      'repeated_rejects',
      work.id,
      'Retried on its own at the market open',
    );
  } else if (pause.kind !== 'reconciliation_mismatch') {
    await resolveIncidentsOf(
      tx,
      work.userId,
      pause.kind === 'feed_loss' ? 'feed_loss' : 'broker_disconnected',
      work.id,
      'Resumed on its own after the outage cleared',
    );
  }
  if (pause.kind === 'feed_loss') {
    const since = work.state.feedIncidentAt ?? work.state.staleSince ?? pause.at;
    await closePriceIncident(tx, {
      userId: work.userId,
      runtimeId: work.id,
      durationSec: (t - since) / 1000,
      why: 'prices were current again and the strategy resumed',
      link,
    });
  }
  // A feed outage pauses every strategy on the feed: one notice when the last resumes (N328).
  const quietResume =
    pause.kind === 'feed_loss' && (await hasOpenIncidentOfKind(tx, work.userId, 'feed_loss'));
  await recordAudit(tx, {
    userId: work.userId,
    actorType: 'system',
    action: 'runtime.resumed',
    resourceType: 'strategy_runtime',
    resourceId: work.id,
    context: {
      auto: true,
      cause: pause.kind,
      attempt: step.attempt,
      pausedAt: new Date(pause.at).toISOString(),
    },
  });
  if (!quietResume)
    await notify(tx, {
      userId: work.userId,
      kind: rejects ? 'risk_pause' : 'disconnect',
      title: `${work.strategyName} resumed on its own`,
      body: rejects
        ? `${pause.reason} It is trying again at the market open (automatic retry ${step.attempt} of ${REJECT_RETRIES}; it stays paused if its orders are refused again before one fills).`
        : pause.kind === 'reconciliation_mismatch'
          ? `${pause.reason} Reconciliation has since come back clean, so it is running again (automatic resume ${step.attempt} of ${AUTO_RESUME.perDay} today).`
          : `${pause.reason} That has cleared, so it is running again (automatic resume ${step.attempt} of ${AUTO_RESUME.perDay} today).`,
      link,
      resourceType: 'strategy_runtime',
      resourceId: work.id,
      dedupeKey: `auto_resume:${work.id}:${t}`,
    });
  work.state.autoPause = undefined;
  work.state.pauseChecked = undefined;
  if (rejects) work.state.rejectRetries = step.attempt;
  else work.state.autoResumes = step.count;
  work.state.brokerDownSince = undefined;
  work.state.throttledSince = undefined;
  work.state.staleSince = undefined;
  work.state.feedIncidentAt = undefined;
  work.state.feedClearSince = undefined;
  return { ...work, status: 'running', activeSince: now };
}

/**
 * Takes on a pause a reconciliation mismatch or repeated rejects gave the
 * runtime, so it can lift itself (N301, ADR 0103). Looked up once per pause
 * reason; a pause no incident explains (a person's, the kill switch's) is left.
 */
async function adoptPause(tx: Transaction, work: RuntimeWork, now: Date): Promise<void> {
  const reason = await runtimePauseReason(tx, work.id);
  if (!reason || work.state.pauseChecked === reason) return;
  work.state.pauseChecked = reason;
  // A Wheel's assignment the broker never confirmed waits for a person (O275).
  if (reason.endsWith(SUPERSEDED_PAUSE)) return;
  const incident = await pauseIncident(tx, work.id, work.accounts, reason);
  if (!incident) return;
  if (incident.kind === 'repeated_rejects') {
    // An order that filled since the last resume shows the strategy can trade:
    // the run of retries starts again.
    if (await filledSince(tx, work.id, work.activeSince)) work.state.rejectRetries = 0;
  }
  // Timed from when the worker first sees it, on the runtime's clock: moments
  // after the pause, or at once for a pause from before this existed.
  work.state.autoPause = { kind: incident.kind, reason, at: now.getTime() };
}

/** A liquid ETF the feed always prices, to tell a quiet stock from a silent feed. */
const HEARTBEAT_SYMBOL = 'SPY';

async function heartbeatQuote(
  tx: Transaction,
  quotes: LiveQuoteProvider,
  known: ReadonlyMap<string, InstrumentRef>,
): Promise<Quote | undefined> {
  for (const [instrumentId, ref] of known)
    if (ref.symbol === HEARTBEAT_SYMBOL)
      return quotes.latestQuote({ instrumentId, symbol: ref.symbol });
  const instrumentId = await heartbeatInstrumentId(tx);
  return instrumentId ? quotes.latestQuote({ instrumentId, symbol: HEARTBEAT_SYMBOL }) : undefined;
}

/**
 * The instruments whose live prices a pass watches. A group member's price
 * matters once the runtime holds it or has an order on it; before that, the
 * pre-trade check refuses an order on a stale price (ADR 0087). Watching all
 * 500 would ask for 500 prices every pass. An index has daily closes only and
 * is never traded, so it has no live price to watch (v1.2 item 5).
 */
function watchedInstruments(
  work: RuntimeWork,
  members: ReadonlySet<string>,
): { instrumentId: string; symbol: string }[] {
  const active = new Set<string>(work.working.map((o) => o.intent.instrumentId));
  for (const [id, q] of work.book.positions) if (!q.isZero()) active.add(id);
  const out: { instrumentId: string; symbol: string }[] = [];
  for (const [instrumentId, ref] of work.instruments) {
    if (isIndicatorOnlyClass(ref.assetClass)) continue;
    if (members.has(instrumentId) && !active.has(instrumentId)) continue;
    out.push({ instrumentId, symbol: ref.symbol });
  }
  return out;
}

/**
 * Pauses a strategy whose last few orders were all rejected or failed (§8.6).
 * N550: runs after the pass's own decision, and leaves out a day whose options
 * quote retries are still to run, so the morning's retries and the two-read
 * structural test always finish before that day can count.
 */
async function watchRejects(tx: Transaction, work: RuntimeWork, now: Date): Promise<void> {
  const retry = work.state.wheel?.retry;
  const openDay = retry && retry.day === nyDate(now) ? retry.day : undefined;
  const states = await recentOrderStates(
    tx,
    work.id,
    work.activeSince,
    SAFETY.rejectsInARow,
    openDay,
  );
  if (states.length < SAFETY.rejectsInARow) return;
  if (!states.every((s) => s === 'rejected' || s === 'failed')) return;
  await openIncident(tx, {
    userId: work.userId,
    kind: 'repeated_rejects',
    runtimeId: work.id,
    summary: `${work.strategyName} was paused after ${SAFETY.rejectsInARow} orders in a row were rejected.`,
    pause: [work.id],
    link: `/orders?strategy=${work.strategyId}`,
  });
}

/** Sends cancels the app or a person requested but the broker has not yet confirmed. */
async function sendCancels(broker: BrokerAdapter, work: RuntimeWork, health: PassHealth) {
  // An options combo's legs share one broker order: it is canceled once (ADR 0123).
  const sent = new Set<string>();
  for (const o of work.working) {
    if (!o.cancelRequested || !o.brokerOrderId) continue;
    if (sent.has(o.brokerOrderId)) continue;
    sent.add(o.brokerOrderId);
    try {
      await broker.cancelOrder(o.intent.accountId, o.brokerOrderId);
    } catch (e) {
      if (!(e instanceof BrokerUnavailableError)) throw e;
      markUnavailable(health, e);
    }
  }
}

/** The broker request for a recorded intent; the same every time it is sent. */
function requestFor(o: WorkingOrder): BrokerOrderRequest {
  const i = o.intent;
  return {
    clientOrderId: i.idempotencyKey,
    accountId: i.accountId,
    instrumentId: i.instrumentId,
    symbol: o.symbol,
    direction: i.direction as BrokerOrderRequest['direction'],
    short: i.side === 'sell_short',
    quantity: i.quantity,
    orderType: i.orderType as BrokerOrderRequest['orderType'],
    limitPrice: i.limitPrice ?? undefined,
    stopPrice: i.stopPrice ?? undefined,
    timeInForce: i.timeInForce as BrokerOrderRequest['timeInForce'],
    extendedHours: i.extendedHours,
    // An options order is sent again as the options order it was (ADR 0123).
    ...(i.optionDetail
      ? {
          short: false,
          assetClass: 'option' as const,
          positionIntent: positionIntentFor(i.side as PlannedOrder['side']),
        }
      : {}),
  };
}

/**
 * Submits orders recorded as ready whose submission never completed, e.g. the
 * broker was unreachable. The same client order id means no duplicate (§8.5).
 */
async function submitReady(
  tx: Transaction,
  ctx: Omit<PassContext, 'history' | 'members' | 'scope' | 'caches'>,
) {
  const open = regularSessionOpenAt(ctx.now.getTime());
  const risk = ctx.work.definition.risk;
  // N686 (ADR 0189): orders held for the account's open batch wait for 9:27 AM ET;
  // those netted there are booked with the batch, never sent on their own.
  const batchAccounts = ctx.work.accounts.filter((a) => batchesAccount(ctx.accounts.get(a)));
  const pending = ctx.work.working.some((o) => o.state === 'ready' && !o.brokerOrderId);
  const netted = pending ? await unbookedBatchMembers(tx, batchAccounts) : new Set<string>();
  const held = new Map(
    (pending ? await heldForBatch(tx, batchAccounts) : []).map((h) => [h.intentId, h] as const),
  );
  for (const o of ctx.work.working) {
    if (o.state !== 'ready' || o.brokerOrderId || o.cancelRequested) continue;
    // A combo's legs go again together, as one order (ADR 0123 Phase O2).
    if (o.intent.orderGroupId) continue;
    const i = o.intent;
    if (netted.has(i.id)) continue;
    const hold = held.get(i.id);
    if (hold && heldForBatchAt(hold.decidedAt, ctx.now.getTime())) continue;
    // F6 (Wheel brief v0.5, N406): shares covering a short call are never sold
    // while the call is held, by any path. A close the person asked for after
    // Stop waits here until the call's buy-back has filled, then goes.
    if (i.direction === 'sell' && earmarked(ctx.work, i.instrumentId, i.quantity)) continue;
    // N827: Alpaca refuses option market orders outside market hours, so a
    // close you ask for then (at Stop or with Close) waits for the next open,
    // with one line on its record saying so.
    if (!open && holdsCloseForOpen(i, ctx.work.instruments.get(i.instrumentId))) {
      if (!(await hasOrderNote(tx, i.id, HELD_FOR_OPEN_KIND)))
        await recordOrderNote(tx, i.id, { kind: HELD_FOR_OPEN_KIND, reason: HELD_FOR_OPEN_TEXT });
      continue;
    }
    if (i.source === 'strategy' && risk.priceCollarPct && holdsForOpenCollar(i, risk)) {
      // Held for the open (see placeLeg); released only within the collar.
      if (!open) continue;
      const release = await releaseHeldOrder(ctx, o, risk.priceCollarPct);
      if (release.kind === 'wait') {
        logHeldWait(ctx, o, release);
        continue;
      }
      if (release.kind === 'block') {
        await requestCancel(tx, i.id, 'app', release.reason);
        await recordAudit(tx, {
          userId: ctx.work.userId,
          actorType: 'system',
          action: 'order.collar_blocked',
          resourceType: 'order_intent',
          resourceId: i.id,
          context: { runtimeId: ctx.work.id, ...collarAuditContext(release, risk.priceCollarPct) },
        });
        continue;
      }
      ctx.logger.info(
        {
          intentId: i.id,
          runtimeId: ctx.work.id,
          ...collarAuditContext(release, risk.priceCollarPct),
          sinceOpenMs: sinceOpen(ctx.now),
        },
        'held order released within the collar',
      );
    }
    // Held for the batch and traded one way only on the account: sent on its own,
    // as a market-on-open order until 9:28 AM ET (N686).
    const atOpen = !!hold && i.timeInForce === 'day' && sendsAtOpen(ctx.now.getTime());
    // N733: the line the resend of what the open leaves reads.
    if (atOpen) await recordOrderNote(tx, i.id, { kind: AT_OPEN_KIND, session: hold.session });
    await submit(tx, ctx, i.id, { ...requestFor(o), ...(atOpen ? { atOpen } : {}) });
  }
}

/** N827: the order-record note for a close held until the market opens. */
export const HELD_FOR_OPEN_KIND = 'held_for_open';
export const HELD_FOR_OPEN_TEXT =
  'Market closed: options can only be closed in market hours, so this close waits and is sent at the next open';

/**
 * N827: a close you asked for (source user, phase flatten) on an option is
 * held while the market is shut; Alpaca refuses option market orders then.
 */
export function holdsCloseForOpen(
  i: { source: string; phase: string },
  instrument: { option?: unknown } | undefined,
): boolean {
  return i.source === 'user' && i.phase === 'flatten' && !!instrument?.option;
}

/**
 * Whether selling `quantity` of a stock would leave fewer shares than the
 * run's short calls on it need (F6, N406): those shares are earmarked until
 * the calls close, expire or are assigned. Never true for a run with no short
 * call, so no stock or ETF run is held back.
 */
export function earmarked(
  work: Pick<RuntimeWork, 'book' | 'instruments'>,
  instrumentId: string,
  quantity: Decimal.Value,
): boolean {
  if (work.instruments.get(instrumentId)?.option) return false;
  let needed = ZERO;
  for (const [id, q] of work.book.positions) {
    const ref = work.instruments.get(id);
    if (q.lt(0) && ref?.option?.right === 'call' && ref.option.underlyingId === instrumentId)
      needed = needed.plus(q.abs().times(ref.multiplier ?? '100'));
  }
  if (needed.isZero()) return false;
  const held = work.book.positions.get(instrumentId) ?? ZERO;
  return held.minus(quantity).lt(needed);
}

/**
 * The collar check for an order held for the open (N325, ADR 0113), the only
 * place a paper collar anchor is sampled. The anchor is the release snapshot,
 * this pass's price for the instrument, and must be from the session the order
 * is sent in; it is compared with the price read again from the feed at the
 * send attempt. The order's decision price (`referencePrice`, from an earlier
 * session by construction) is never read here.
 */
export async function releaseHeldOrder(
  ctx: Pick<PassContext, 'quotes' | 'now'> & { clock?: (() => Date) | undefined },
  o: Pick<WorkingOrder, 'symbol'> & { intent: Pick<WorkingOrder['intent'], 'instrumentId'> },
  collarPct: string,
): Promise<CollarRelease> {
  const ref = { instrumentId: o.intent.instrumentId, symbol: o.symbol };
  const snapshot = await ctx.quotes.latestQuote(ref);
  // N476: judged against the time after the price was read, never before it.
  const after = () => Math.max(ctx.now.getTime(), ctx.clock ? ctx.clock().getTime() : 0);
  // Not yet a price from this session (e.g. no trade since the open): wait for one.
  const early = collarWaitReason(snapshot, after());
  if (early || !snapshot) return { kind: 'wait', reason: early ?? 'no_price', on: 'snapshot' };
  const sendQuote = ctx.quotes.freshQuote
    ? await ctx.quotes.freshQuote(ref)
    : await ctx.quotes.latestQuote(ref);
  return collarAtRelease({ snapshot, sendQuote, now: after(), collarPct });
}

/** Milliseconds since today's regular open, for the release logs (N476). */
function sinceOpen(now: Date): number | undefined {
  const session = regularSession(nyDate(now));
  return session ? now.getTime() - Date.parse(session.open) : undefined;
}

/** When each runtime last ran a pass, for the held-order wait log (N476). */
const LAST_PASS = new Map<string, number>();
/** What was last logged for each held order, so a long wait logs once a minute, not every pass. */
const LAST_WAIT = new Map<string, { reason: string; at: number }>();

/**
 * N476: says why a held order is still not released: no in-session price yet,
 * a price stamped after the pass's time, or a long gap since this runtime's
 * previous pass (it waited for its turn). Logged when the reason changes and
 * at most once a minute while it stays the same.
 */
export function logHeldWait(
  ctx: Pick<PassContext, 'now' | 'logger' | 'work'>,
  o: WorkingOrder,
  release: Extract<CollarRelease, { kind: 'wait' }>,
) {
  const t = ctx.now.getTime();
  const session = regularSession(nyDate(ctx.now));
  const sinceOpenMs = session ? t - Date.parse(session.open) : undefined;
  const prevPass = LAST_PASS.get(`wait:${ctx.work.id}`);
  LAST_PASS.set(`wait:${ctx.work.id}`, t);
  const gapMs = prevPass === undefined ? undefined : t - prevPass;
  const reason = release.reason ?? 'no_price';
  const last = LAST_WAIT.get(o.intent.id);
  if (last && last.reason === reason && t - last.at < 60_000) return;
  LAST_WAIT.set(o.intent.id, { reason, at: t });
  if (LAST_WAIT.size > 5_000) LAST_WAIT.clear();
  ctx.logger.info(
    {
      event: 'order.held_wait',
      intentId: o.intent.id,
      runtimeId: ctx.work.id,
      symbol: o.symbol,
      reason,
      on: release.on,
      sinceOpenMs,
      // The runtime's previous pass with this order held: a long gap means it waited for its turn.
      sincePrevPassMs: gapMs,
      noPassFor: gapMs !== undefined && gapMs > 15_000 ? 'runtime_got_no_pass' : undefined,
    },
    'held order waiting for release',
  );
}

/** Both prices the collar compared, when each was sampled and the anchor's source. */
function collarAuditContext(
  r: Exclude<CollarRelease, { kind: 'wait' }>,
  collarPct: string,
): Record<string, string> {
  return {
    anchorSource: r.anchor.source,
    anchorPrice: r.anchor.price.toString(),
    anchorAt: r.anchor.at,
    priceSource: r.price.source,
    price: r.price.price.toString(),
    priceAt: r.price.at,
    movePct: r.movePct.toDecimalPlaces(4).toString(),
    collarPct,
  };
}

interface PassContext {
  /** The worker's clock, for checks that must run after a fetch (N476). */
  clock?: (() => Date) | undefined;
  work: RuntimeWork;
  broker: BrokerAdapter;
  history: HistoricalDataProvider;
  quotes: LiveQuoteProvider;
  /** Set only while options trading is on (ADR 0123): contract quotes and orders. */
  optionQuotes?: OptionQuoteSource | undefined;
  now: Date;
  logger: RuntimeWorkerOptions['logger'];
  health: PassHealth;
  /** Each account's platform and capabilities (ADR 0018). */
  accounts: ReadonlyMap<string, AccountRouting>;
  fundamentals?: FundamentalsLoader | undefined;
  /** The group's members today (empty without a group). */
  members: string[];
  caches?: RuntimeCaches | undefined;
  /** Whose feeds answer, so runtimes on the same feeds share loaded bars. */
  scope: string;
}

/**
 * What a pass reads besides bars: company filings, options signals, earnings
 * and deals, model scores, each only when the rules read it.
 */
async function loadSideData(
  tx: Transaction,
  ctx: PassContext,
  members: readonly string[],
): Promise<SideData> {
  const { work, now } = ctx;
  const def = work.definition;
  const out: SideData = {};
  // Fundamental metrics read company filings as known now (v1.2 item 6); without
  // them those metrics are unknown, so conditions on them don't qualify.
  const companies = fundamentalInstruments(def, members);
  if (companies.length > 0) {
    try {
      if (!ctx.fundamentals) throw new Error(NO_COMPANY_FEED);
      const loaded = await ctx.fundamentals(
        work.userId,
        companies.flatMap((id) => {
          const ref = work.instruments.get(id);
          return ref ? [{ id, symbol: ref.symbol }] : [];
        }),
      );
      out.fundamentals = loaded.byId;
    } catch (error) {
      const e = error as { name?: string; message?: string };
      ctx.logger.warn(
        { runtimeId: work.id, err: { name: e.name, message: e.message } },
        'fundamentals unavailable',
      );
    }
  }
  // Options metrics read the latest end-of-day signal (options brief v2 §5.3): at
  // most one change a day, unknown when the latest is over 5 trading days old.
  const underlyings = optionInstruments(def, members);
  if (underlyings.length > 0)
    out.options = await loadOptionSignals(tx, underlyings, addDays(nyDate(now), -14));
  // Earnings, deals and rates: the latest record on or before each bar (ADR 0058).
  const eventReads = eventInstruments(def, members);
  if (eventReads.size > 0) out.events = await loadEventData(tx, eventReads);
  // Stored model scores (ML brief v1 §8): the latest prediction, unknown past 45 days.
  const mlWanted = mlReads(def, members);
  if (mlWanted.size > 0) out.ml = await loadMlPredictions(tx, mlWanted, addDays(nyDate(now), -60));
  return out;
}

/** A built-in group's members and their instruments, today's list (ADR 0087). */
async function groupMembers(
  options: RuntimeWorkerOptions,
  tx: Transaction,
  work: RuntimeWork,
  now: Date,
): Promise<{ ids: string[]; refs: Map<string, InstrumentRef> } | undefined> {
  const trade = work.definition.trade;
  if (trade.kind !== 'group' || trade.universe.type !== 'builtin') return undefined;
  const universes = options.caches?.universes ?? new RuntimeUniverses(options.resolveUniverse);
  return universes.members(work.userId, trade.universe.id, now, (ids) => instrumentRefs(tx, ids));
}

async function planPass(tx: Transaction, ctx: PassContext) {
  const { work, now } = ctx;
  const def = work.definition;
  const t = now.getTime();
  const state: RuntimeState = structuredClone(work.state);
  // Working options orders: one re-price, then cancel (§7.4, ADR 0123).
  const octx = optionContext(tx, ctx);
  if (octx) {
    await manageOptionOrders(octx);
    await manageCombos(octx);
  }

  // Marks and equity (§8.6): paper capital plus what the runtime's fills made.
  const quoteCache = new Map<string, Quote | undefined>();
  const quoteFor = async (instrumentId: string) => {
    if (!quoteCache.has(instrumentId)) {
      const ref = work.instruments.get(instrumentId);
      quoteCache.set(
        instrumentId,
        ref ? await ctx.quotes.latestQuote({ instrumentId, symbol: ref.symbol }) : undefined,
      );
    }
    return quoteCache.get(instrumentId);
  };
  const markOf = async (id: string) => (await quoteFor(id))?.last;
  const marks = new Map<string, Decimal | undefined>();
  for (const [id, q] of work.book.positions) if (!q.isZero()) marks.set(id, await markOf(id));
  const today = nyDate(now);
  const limits = equityLimits({
    startingCapital: work.startingCapital,
    cash: work.book.cash,
    positions: work.book.positions,
    marks,
    multipliers: multipliersOf(work),
    options: optionTermsOf(work),
    today,
    day: state.day,
    peakEquity: state.peakEquity,
    dailyLossLimit: def.risk.dailyLossLimit,
    maxDrawdownPct: def.risk.maxDrawdownPct,
  });
  const { equity, gross, dailyLossHit, drawdownHit } = limits;
  state.day = limits.day;
  state.peakEquity = limits.peakEquity;
  // N671: on the first pass after a person unpauses, legs that were due before
  // the pause (waiting for a price, or the next leg of a plan) are dropped, not sent late.
  const halted = work.halted || work.status !== 'running' || state.dropDueLegs === true;
  state.dropDueLegs = undefined;
  if (dailyLossHit || drawdownHit) {
    // Entries stop for the day or until reviewed; Exit orders still run (§8.6).
    const limit = dailyLossHit ? 'daily loss limit' : 'maximum drawdown';
    await notify(tx, {
      userId: work.userId,
      kind: 'risk_pause',
      title: `${work.strategyName}: ${dailyLossHit ? 'Daily loss limit' : 'Maximum drawdown'} reached`,
      body: `No new Entry orders while the ${limit} is reached; Exit rules keep running.`,
      link: `/orders?strategy=${work.strategyId}`,
      resourceType: 'strategy_runtime',
      resourceId: work.id,
      dedupeKey: `${dailyLossHit ? 'daily_loss' : 'drawdown'}:${work.id}:${today}`,
    });
  }
  // N608 (inventory 3.8): the run's own loss stop is logged as an incident too.
  await noteStrategyLossStop(tx, {
    userId: work.userId,
    runtimeId: work.id,
    strategyId: work.strategyId,
    strategyName: work.strategyName,
    dailyLossHit,
    drawdownHit,
  });
  // N606: while a Hard error holds the account's entries, the run makes no new
  // Entry decisions; one line a day on the hold's history says so.
  if (work.entryHold && work.status === 'running')
    await noteEntriesHeld(tx, {
      userId: work.userId,
      hold: work.entryHold,
      runLabel: work.strategyName,
      runtimeId: work.id,
      day: today,
    });

  // The account's own exposure limit (ADR 0107): what every run on the account
  // holds and has working, read once when an Entry is about to be checked.
  let accountGross: Decimal | undefined;
  // A live account in pilot mode is held to its pilot caps too (ADR 0109).
  const hold = work.entryHold
    ? { incidentId: work.entryHold.incidentId, reason: work.entryHold.reason }
    : undefined;
  const accountExposure = async () => {
    if (!work.accountMaxExposure && !work.accountPilot) {
      // A Hard error holding entries (N606) needs no exposure figure of its own.
      return hold ? { grossExposure: new Decimal(0), hold } : undefined;
    }
    if (accountGross === undefined) {
      const book = await accountExposureBook(tx, work.accountId);
      accountGross = book.pendingEntry;
      for (const [id, p] of book.positions) {
        const px = (await markOf(id)) ?? p.lastPrice;
        accountGross = accountGross.plus(p.quantity.abs().times(effectivePrice(px, p.multiplier)));
      }
      // O244: each run's contracts count what they can still lose (a combo its
      // max loss), as at the strategy limit; runs are never paired together.
      const held: (HeldContract & { runtimeId: string })[] = [];
      for (const o of book.options)
        held.push({
          runtimeId: o.runtimeId,
          underlyingId: o.underlyingId,
          right: o.right,
          strike: o.strike,
          quantity: o.quantity,
          mark: (await markOf(o.instrumentId)) ?? o.lastPrice,
          multiplier: o.multiplier,
        });
      if (held.length > 0) accountGross = accountGross.plus(accountOptionsExposure(held));
    }
    return {
      maxExposure: work.accountMaxExposure ?? undefined,
      grossExposure: accountGross,
      pilot: work.accountPilot ?? undefined,
      ...(hold ? { hold } : {}),
    };
  };

  // An options process (the Wheel its preset) plans its own orders from its
  // units' tracks and the run's book (N404, ADR 0126; N420, ADR 0127); none of
  // the rules form's Entry, Exit, expiry close, dividend watch or trailing stop
  // runs for it.
  if (def.process) {
    // N671: a daily decision that fell inside a person's pause is skipped, not made late.
    if (state.skipThrough !== undefined) {
      const w = state.wheel;
      const day = wheelDecisionDue(def.entry.schedule, state.skipThrough, w?.decidedOn, w?.retry);
      if (day !== undefined) {
        const { retry: _retry, ...kept } = w ?? {};
        void _retry;
        state.wheel = { ...kept, decidedOn: day };
      }
      state.skipThrough = undefined;
    }
    // N734: a process whose units wait for the Entry conditions reads them as
    // the rules form does: the newest finished bars, so a daily value checked
    // in the session is the last completed close.
    const entryView = awaitsEntry(def)
      ? async (): Promise<MarketView> => {
          const plans = planSeries(
            def,
            paperEvaluationInputs(nyDate(now)),
            [],
            watchOnlyInstruments(work.instruments),
          );
          const data: LoadedData = ctx.caches
            ? await ctx.caches.bars.load({
                scope: ctx.scope,
                owner: work.id,
                history: ctx.history,
                plans,
                instruments: work.instruments,
                now,
                optional: new Set(),
              })
            : await loadData(ctx.history, plans, work.instruments, undefined, new Set());
          // Options, events, fundamentals and model scores only when a condition reads a metric.
          const side: Partial<SideData> = JSON.stringify(def.entry.condition).includes('"metric"')
            ? await loadSideData(tx, ctx, [])
            : {};
          const view = new MarketView(
            data.series,
            watchOnlyInstruments(work.instruments),
            side.fundamentals,
            side.options,
            side.events,
            side.ml,
          );
          view.advance(now.getTime());
          return view;
        }
      : undefined;
    await planProcessPass({
      tx,
      work,
      state,
      octx,
      quoteFor,
      now,
      logger: ctx.logger,
      limits,
      halted,
      account: accountExposure,
      pendingGross: pendingEntryGross(work.working, multipliersOf(work)),
      entryView,
    });
    if (octx) state.options = work.state.options;
    await saveRuntimeState(tx, work.id, state, now);
    // N550: the pause check after this pass reads whether the day's retries are still to run.
    work.state.wheel = state.wheel;
    return;
  }

  // 3. Conditions on the newest completed bars (§6.5).
  const mode = slotModeOf(def);
  const members = ctx.members;
  const plans = planSeries(
    def,
    paperEvaluationInputs(nyDate(now)),
    members,
    watchOnlyInstruments(work.instruments),
  );
  // Bars stay loaded between passes; only a newly finished bar is asked for (ADR 0087).
  // A member whose bars fail is left out of the pass, as in back tests.
  const data: LoadedData = ctx.caches
    ? await ctx.caches.bars.load({
        scope: ctx.scope,
        owner: work.id,
        history: ctx.history,
        plans,
        instruments: work.instruments,
        now,
        optional: new Set(members),
      })
    : await loadData(ctx.history, plans, work.instruments, undefined, new Set(members));
  const watchOnly = watchOnlyInstruments(work.instruments);
  /** End of the newest bar the rules read that had ended by `until`. */
  const dataTimeAt = (until: number): number => {
    let end = 0;
    for (const e of seriesExprs(def, members)) {
      // An index's bar never counts as new data: FNG's lands at 18:00, after the close (ADR 0140).
      if (watchOnly.has(e.instrumentId)) continue;
      const bars = data.series.get(`${e.instrumentId}|${e.interval}|${e.adjustment}|${e.session}`);
      const last = bars?.findLast((b) => Date.parse(b.end) <= until);
      if (last) end = Math.max(end, Date.parse(last.end));
    }
    return end;
  };
  const dataTime = dataTimeAt(t);
  // Intraday rules wait for their bar; daily rules let the clock decide (N184).
  const intraday = seriesExprs(def, members).some(
    (e) => e.interval !== '1d' && e.interval !== '1w',
  );
  /** The schedule period due at time `at` with bars up to `dt` (`newBar`: a bar not yet judged). */
  const dueAt = (
    schedule: Schedule,
    last: string | undefined,
    at: number,
    dt: number,
    newBar: boolean,
  ): string | undefined => {
    const s = normalSchedule(schedule);
    if (s.which === 'beforeOpen') return dt > 0 ? scheduledPeriod(s, at, last, at) : undefined;
    // Before the close (N925): once that bar is in on intraday rules, by the clock
    // on daily ones; never after the close, so its orders go in the session.
    if (s.which === 'beforeClose' && s.bar !== '1d') {
      if (intraday && (dt <= 0 || !newBar)) return undefined;
      return scheduledPeriod(s, at, last, intraday ? dt : at);
    }
    if ((s.which === 'first' || s.which === 'second') && s.bar !== '1d') {
      if (dt <= 0 || (intraday && !newBar)) return undefined;
      return scheduledPeriod(s, at, last, intraday ? dt : at);
    }
    // N943: a windowed Every check on rules that read no intraday bars goes by
    // the clock, as back tests step on that bar size: the newest bar end by `at`.
    if (s.window && s.which === 'every' && s.bar !== '1d' && !intraday) {
      const m = SCHEDULE_BAR_MINUTES[s.bar] * 60_000;
      return scheduledPeriod(s, at, last, Math.floor(at / m) * m);
    }
    return newBar ? scheduledPeriod(s, at, last, dt) : undefined;
  };
  // N671 (ADR 0185): the first passes after a person unpauses the run mark every
  // decision moment that fell inside the pause as decided, without acting on
  // it: skipped, not queued. The run acts from its next moment after the unpause.
  const skipThrough = state.skipThrough;
  if (skipThrough !== undefined) {
    const pausedData = Math.min(dataTimeAt(skipThrough), dataTime);
    const pausedNew = pausedData > 0 && pausedData > (state.lastDataTime ?? 0);
    const entryP = dueAt(
      scheduleOf(def),
      state.lastSchedulePeriod,
      skipThrough,
      pausedData,
      pausedNew,
    );
    if (entryP !== undefined) state.lastSchedulePeriod = entryP;
    const exitS = exitScheduleOf(def);
    if (exitS) {
      const exitP = dueAt(exitS, state.lastExitSchedulePeriod, skipThrough, pausedData, pausedNew);
      if (exitP !== undefined) state.lastExitSchedulePeriod = exitP;
    }
    if (pausedNew) state.lastDataTime = pausedData;
    // Once a bar from after the unpause is in, nothing left can have fallen inside the pause.
    if (dataTime > skipThrough) state.skipThrough = undefined;
  }
  const newData = dataTime > 0 && dataTime > (state.lastDataTime ?? 0);
  const side = ctx.caches
    ? await ctx.caches.side.get(work.id, members.join(','), t, newData, () =>
        loadSideData(tx, ctx, members),
      )
    : await loadSideData(tx, ctx, members);
  Object.assign(data, side);
  const view = new MarketView(
    data.series,
    watchOnlyInstruments(work.instruments),
    data.fundamentals,
    data.options,
    data.events,
    data.ml,
  );
  view.standingMemo = standingMemoFor(work.id);
  view.advance(t);
  if (newData) state.lastDataTime = dataTime;
  // Check Entry gates Entry and re-selection; Check Exit gates Exit (ADR 0073).
  // Every intraday bar counts the newest bar's end; checks after the close count closes (N184).
  // The 1st or 2nd bar (N226, N227) is checked on its day once that bar is in.
  // Rules on intraday bars wait for that bar; rules on daily bars only have
  // yesterday's close, so the clock decides. Before the open is clock-driven:
  // one bar (at most an hour) before the scheduled day's open.
  // Strategy trailing stop (N291, ADR 0100): measured on the whole strategy,
  // only when every holding has a mark; once fired, every cycle closes.
  // It is judged on the strategy's own bars, as the back test does (N306,
  // ADR 0105): a daily strategy once its daily bar closes, an intraday one on
  // every pass. Going flat resets it at once.
  let trailClosing = state.strategyTrail?.firedAt !== undefined;
  let trailFiredText: string | undefined;
  if (limits.complete) {
    const holding = [...work.book.positions.values()].some((q) => !q.isZero());
    if (strategyTrailDue({ intraday, newBar: newData, holding })) {
      const trail = stepStrategyTrail({
        limitPct: def.risk.trailingStopPct,
        state: state.strategyTrail,
        equity,
        gross,
        holding,
        now: t,
      });
      state.strategyTrail = trail.state;
      trailClosing = trail.closing;
      if (trail.fired && trail.state && def.risk.trailingStopPct) {
        trailFiredText = strategyTrailText(def.risk.trailingStopPct, trail.state);
        await recordAudit(tx, {
          userId: work.userId,
          actorType: 'system',
          action: 'runtime.strategy_trailing_stop',
          resourceType: 'strategy_runtime',
          resourceId: work.id,
          context: { ...trail.state, limitPct: def.risk.trailingStopPct },
        });
      }
    }
  }
  /** Why this runtime's closing orders go, in words (N306); stored on each one. */
  const closeReasonFor = (notes: readonly string[], assignedText?: string): string =>
    safetyCloseReason(
      notes.includes('session_end')
        ? { kind: 'session_end' }
        : notes.includes('strategy_trailing_stop')
          ? {
              kind: 'strategy_trailing_stop',
              detail:
                trailFiredText ??
                (state.strategyTrail && def.risk.trailingStopPct
                  ? strategyTrailText(def.risk.trailingStopPct, state.strategyTrail)
                  : undefined),
            }
          : notes.includes('closed_before_expiry')
            ? { kind: 'closed_before_expiry' }
            : notes.includes('assigned')
              ? { kind: 'assigned', detail: assignedText }
              : notes.includes('dividend_risk')
                ? { kind: 'dividend_risk', detail: assignedText }
                : { kind: 'leg_failed' },
    );
  const due = (schedule: Schedule, last: string | undefined): string | undefined =>
    dueAt(schedule, last, t, dataTime, newData);
  const schedule = scheduleOf(def);
  const period = due(schedule, state.lastSchedulePeriod);
  const entryDue = period !== undefined;
  if (entryDue) state.lastSchedulePeriod = period;
  // Check Exit (ADR 0073): without one, Exit is checked on every new bar, as before.
  const exitSchedule = exitScheduleOf(def);
  let exitDue = newData;
  if (exitSchedule) {
    const exitPeriod = due(exitSchedule, state.lastExitSchedulePeriod);
    exitDue = exitPeriod !== undefined;
    if (exitPeriod !== undefined) state.lastExitSchedulePeriod = exitPeriod;
  }
  /** The group What to trade names, as the engines run it (ADR 0073). */
  const selection = selectionOf(def);
  const evaluate = (phase: PhaseName, r: SeriesResolver = view, d = def): Truth =>
    evaluateCondition(d[phase].condition, r);
  /** Minutes held (N255): whole minutes from the cycle's earliest Entry fill to this pass. */
  const minutesHeld = (c: ActiveCycle): { minutesHeld?: number } => {
    const fills = c.legs
      .filter((l) => l.phase === 'entry' && l.firstFillAt !== undefined)
      .map((l) => l.firstFillAt as number);
    if (fills.length === 0) return {};
    const opened = Math.min(...fills);
    return t < opened ? {} : { minutesHeld: Math.floor((t - opened) / 60_000) };
  };
  // Flatten at session end (N256): on paper, the session's final passes are its
  // last five minutes, while closing orders can still trade before the close.
  const sessionToday = regularSession(nyDate(now));
  const sessionEnd =
    def.execution.flattenAtSessionEnd === true &&
    sessionToday !== undefined &&
    t >= Date.parse(sessionToday.close) - SESSION_END_LEAD_MS &&
    t < Date.parse(sessionToday.close);
  /** The view plus a cycle's positions, for Exit rules and Exit order prices. */
  const cycleView = (c: ActiveCycle): SeriesResolver => {
    const r = withPositions(view, (id) => {
      const e = c.entries.get(id);
      if (!e || e.quantity.isZero()) return undefined;
      const k = c.cycle.peaks?.[id];
      const atr = c.cycle.atrsAtEntry?.[id];
      const move = c.cycle.movesAtEntry?.[id];
      const decimals = (r: Record<string, string>) =>
        Object.fromEntries(Object.entries(r).map(([n, v]) => [n, new Decimal(v)]));
      const fills = c.legs
        .filter((l) => l.phase === 'entry' && l.firstFillAt !== undefined)
        .map((l) => l.firstFillAt as number);
      return {
        quantity: c.positions.get(id) ?? ZERO,
        averagePrice: e.cost.div(e.quantity),
        ...(fills.length > 0 ? { openedAt: Math.min(...fills) } : {}),
        ...(k ? { peak: new Decimal(k.peak), checkClose: new Decimal(k.close) } : {}),
        ...(k?.at === undefined ? {} : { checkCloseAt: k.at }),
        ...(c.cycle.daysHeld === undefined ? {} : { daysHeld: c.cycle.daysHeld }),
        ...minutesHeld(c),
        ...(atr ? { atrAtEntry: decimals(atr) } : {}),
        ...(move ? { moveAtEntry: decimals(move) } : {}),
      };
    });
    // A slot's rules read "this instrument" as the slot's own (v1.2).
    return c.cycle.slot ? withContext(r, c.cycle.slot.instrumentId) : r;
  };
  const symbolOf = (id: string) => work.instruments.get(id)?.symbol ?? '?';
  const count = mode === 'selection' && selection ? selectionCount(selection, members.length) : 1;
  /** What a cycle runs: the strategy, or its slot's definition. */
  const cycleDefinition = (c: ActiveCycle): StrategyDefinition =>
    c.cycle.slot
      ? slotDefinition(def, c.cycle.slot, count)
      : c.cycle.group
        ? groupDefinition(def, c.cycle.group)
        : def;
  const groupLabel = (c: { cycle: { group?: string | undefined } }) =>
    c.cycle.group ? def.groups?.find((g) => g.id === c.cycle.group)?.label : undefined;

  // Without a mark for every holding, equity is not known: no new entries this pass.
  // While the strategy trailing stop closes everything, no new Entry either (N290).
  const entryHalted =
    halted ||
    dailyLossHit ||
    drawdownHit ||
    !limits.complete ||
    trailClosing ||
    Boolean(work.entryHold) ||
    // N772: a run at its run-until date, or past its first cycle, opens nothing new.
    runLimitReached(work.limits, work.closedCycles, new Date(t)) !== null;
  const cycles: ActiveCycle[] = [...work.cycles];
  let entryTruth: { truth: Truth } | undefined;
  let entryEventId: string | undefined;
  /** Selection runs whose Entry reads "this stock": the explanation for each selected member (N742). */
  let entryByInstrument: Record<string, ReturnType<typeof explainCondition>> | undefined;
  const newCycleIds: string[] = [];
  const rebalanceExits = new Set<string>();
  /** Cycles a timed leg opened that got their Entry trigger this pass. */
  const triggeredLater = new Set<string>();
  /** N764: a Selection close's new picks, in rank order, funded after the held cycles' pass. */
  let selectionEnter: Slot[] | undefined;
  let selectionRanks: Map<string, number> | undefined;
  let rotatedOut = 0;

  const openCycle = async (
    cycle: ReturnType<typeof newCycleState>,
    triggered: boolean,
    eventId = entryEventId,
  ) => {
    const id = await insertCycle(tx, {
      userId: work.userId,
      runtimeId: work.id,
      seq: work.nextSeq,
      cycle,
      entryTriggerEventId: triggered ? eventId : undefined,
      at: now,
    });
    newCycleIds.push(id);
    cycles.push({
      id,
      seq: work.nextSeq,
      cycle,
      legs: [],
      positions: new Map(),
      cash: ZERO,
      entries: new Map(),
      entryTriggerEventId: triggered ? (eventId ?? null) : null,
      exitTriggerEventId: null,
    });
    const seq = work.nextSeq;
    work.nextSeq += 1;
    await recordAudit(tx, {
      userId: work.userId,
      actorType: 'system',
      action: 'runtime.entry_triggered',
      resourceType: 'strategy_cycle',
      resourceId: id,
      context: { runtimeId: work.id, triggerEventId: eventId ?? null },
    });
    if (triggered) {
      const label = groupLabel({ cycle });
      const what = cycle.slot
        ? ` for ${symbolOf(cycle.slot.instrumentId)}`
        : label
          ? ` (${label})`
          : '';
      await notify(tx, {
        userId: work.userId,
        kind: 'triggered',
        title: `${work.strategyName}: Entry triggered${what}`,
        body: `Cycle ${seq} started; its Entry orders follow their timing rules.`,
        link: `/orders?strategy=${work.strategyId}`,
        resourceType: 'strategy_cycle',
        resourceId: id,
        dedupeKey: `entry:${id}`,
      });
    }
    return id;
  };

  let qualified = false;
  if (mode === 'none') {
    // Entry: a new cycle, another batch, or nothing (§6.9).
    entryTruth = entryDue ? { truth: evaluate('entry') } : undefined;
    const severalGroups = (def.groups?.length ?? 0) > 0;
    const entry = planEntry({
      definition: def,
      state: state.trigger,
      active: work.cycles.map((c) => ({ id: c.id, cycle: c.cycle })),
      now: t,
      entryTruth,
      halted: entryHalted,
      severalGroups,
    });
    state.trigger = entry.state;
    // The trigger event is written after its cycle, so both can point at each other.
    entryEventId = entryTruth ? randomUUID() : undefined;
    qualified = entry.decision.kind !== 'none';
    if (entry.decision.kind === 'new_cycle') {
      await openCycle(
        newCycleState(entry.decision.triggered ? t : undefined),
        entry.decision.triggered,
      );
    } else if (entry.decision.kind === 'add_batch') {
      const target = cycles.find((c) => c.id === (entry.decision as { cycleId: string }).cycleId);
      if (target) target.cycle = { ...target.cycle, entryBatches: target.cycle.entryBatches + 1 };
    } else if (entry.decision.kind === 'trigger_cycle') {
      // A cycle a timed leg opened on its own now has its Entry trigger too, as
      // in the back test (ADR 0049): legs waiting for "Entry triggered" can go.
      const target = cycles.find((c) => c.id === (entry.decision as { cycleId: string }).cycleId);
      if (target) {
        target.cycle = { ...target.cycle, entryTriggeredAt: t };
        target.entryTriggerEventId = entryEventId ?? null;
        triggeredLater.add(target.id);
      }
    }
    // Further entry groups (v1.2 item 8), in order: one enters only while no
    // cycle of any group is open, so a position is never flipped.
    for (const g of def.groups ?? []) {
      const gdef = groupDefinition(def, g.id);
      const truth = entryDue ? { truth: evaluate('entry', view, gdef) } : undefined;
      const planned = planEntry({
        definition: gdef,
        state: state.groupTriggers?.[g.id] ?? newRuntimeTriggerState(),
        active: cycles
          .filter((c) => c.cycle.status !== 'closed' && c.cycle.status !== 'aborted')
          .map((c) => ({ id: c.id, cycle: c.cycle })),
        now: t,
        entryTruth: truth,
        halted: entryHalted,
        severalGroups: true,
      });
      state.groupTriggers = { ...state.groupTriggers, [g.id]: planned.state };
      if (!truth) continue;
      const eventId = randomUUID();
      const opened =
        planned.decision.kind === 'new_cycle'
          ? await openCycle(
              { ...newCycleState(planned.decision.triggered ? t : undefined), group: g.id },
              planned.decision.triggered,
              eventId,
            )
          : undefined;
      await recordTriggerEvent(tx, {
        id: eventId,
        userId: work.userId,
        runtimeId: work.id,
        cycleId: opened,
        phase: 'entry',
        dataTime: new Date(dataTime),
        evaluatedAt: now,
        result: truth.truth,
        qualified: planned.decision.kind !== 'none',
        values: leafValues(gdef.entry.condition, view),
        detail: explainCondition(gdef.entry.condition, view, symbolOf, truth.truth),
      });
    }
  } else if (entryDue) {
    // Selection groups and per-leg conditions (v1.2 items 1, 2), as the back test does.
    let candidates: Slot[] = [];
    let inGroup: Slot[] | undefined;
    if (mode === 'selection' && selection) {
      const template = def.entry.orders[0];
      // Quintiles across the group that day (N441), the same pass the back test runs.
      const sview = groupStandingsView(def, members, view);
      const ranking = rankUniverse(selection, members, sview, symbolOf);
      selectionRanks = new Map(
        ranking.rows.filter((r) => r.rank !== null).map((r) => [r.instrumentId, r.rank as number]),
      );
      if (readsThisInstrument(def.entry.condition) && template) {
        // Enter when reads "this stock": checked for each selected member (ADR 0073).
        inGroup = ranking.selected.map((instrumentId) => ({ legId: template.id, instrumentId }));
        entryByInstrument = Object.fromEntries(
          inGroup.map((c) => {
            const v = withContext(sview, c.instrumentId);
            const truth = evaluateCondition(def.entry.condition, v);
            return [c.instrumentId, explainCondition(def.entry.condition, v, symbolOf, truth)];
          }),
        );
        candidates = inGroup.filter(
          (c) =>
            evaluateCondition(def.entry.condition, withContext(sview, c.instrumentId)) === true,
        );
        entryTruth = { truth: candidates.length > 0 };
      } else {
        const gate: Truth = hasComparisons(def.entry.condition) ? evaluate('entry') : true;
        if (gate === true && template)
          candidates = ranking.selected.map((instrumentId) => ({
            legId: template.id,
            instrumentId,
          }));
        entryTruth = { truth: gate };
      }
    } else {
      const legs = selectLegs(def, view, symbolOf);
      candidates = legs.selected;
      entryTruth = { truth: candidates.length > 0 };
    }
    entryEventId = randomUUID();
    const plan = planSlots({
      mode,
      scheduled: isCalendarSchedule(schedule),
      candidates,
      held: work.cycles
        .filter((c) => c.cycle.slot)
        .map((c) => ({
          key: slotKey(c.cycle.slot as Slot),
          id: c.id,
          open: c.cycle.status === 'open',
        })),
      halted: entryHalted,
      keepHoldings: selection?.keepHoldings === true,
      ...(inGroup ? { inGroup } : {}),
    });
    for (const id of plan.exit) rebalanceExits.add(id);
    qualified = plan.enter.length > 0 || plan.exit.length > 0;
    // N764: a Selection's new picks are funded in rank order after the held
    // cycles have had their pass (their exits free cash), below.
    if (mode === 'selection') {
      selectionEnter = plan.enter;
      rotatedOut = plan.exit.length;
    } else for (const slot of plan.enter) await openCycle({ ...newCycleState(t), slot }, true);
  }

  const recordEntryCheck = async (funding?: EntryFunding) => {
    if (!entryTruth || !entryEventId) return;
    await recordTriggerEvent(tx, {
      id: entryEventId,
      userId: work.userId,
      runtimeId: work.id,
      cycleId: newCycleIds[0] ?? [...triggeredLater][0],
      phase: 'entry',
      dataTime: new Date(dataTime),
      evaluatedAt: now,
      result: entryTruth.truth,
      qualified,
      values: leafValues(def.entry.condition, view),
      detail: {
        ...explainCondition(def.entry.condition, view, symbolOf, entryTruth.truth),
        // "This stock" conditions are read for each selected member (N742).
        ...(entryByInstrument ? { byInstrument: entryByInstrument } : {}),
        // N764: which new picks were funded, in rank order, and which were met, not funded.
        ...(funding ? { funding } : {}),
      },
    });
  };
  if (!selectionEnter) await recordEntryCheck();

  // A rebalance sells and buys on the same pass: what is being closed doesn't
  // count against buying power for the new entries (v1.2, slots only).
  let closingGross = ZERO;
  const closingCounted = new Set<string>();
  const countClosing = async (c: ActiveCycle) => {
    closingCounted.add(c.id);
    for (const [id, q] of c.positions) {
      const px = await markOf(id);
      if (px)
        closingGross = closingGross.plus(
          q.abs().times(effectivePrice(px, work.instruments.get(id)?.multiplier)),
        );
    }
  };
  if (mode !== 'none') {
    for (const c of cycles) {
      if (c.cycle.status !== 'exit_working' && !rebalanceExits.has(c.id)) continue;
      await countClosing(c);
    }
  }

  // Entry orders not yet filled hold exposure and buying power too (N278, ADR
  // 0096): a pass that places twenty entries, or entries that wait for the
  // open, must not each be checked against positions alone.
  let pendingGross = pendingEntryGross(work.working, multipliersOf(work));

  // 4. Plan and act on each active cycle.
  const working = () => work.working.length;
  let placedThisPass = 0;
  // Exit when may read values kept for each holding (N217, N221).
  const holding = holdingReads(def);
  /** Safety closes placed this pass, by their reason, with the symbols closed (N306). */
  const safetyCloses = new Map<string, string[]>();
  // N733 (ADR 0203): what the open left of the run's batch orders is resent once.
  const resendFacts =
    batchesAccount(ctx.accounts.get(work.accountId)) && resendSession(t)
      ? await batchResendFacts(tx, resendCandidates(cycles, t))
      : undefined;
  const stepCycle = async (c: ActiveCycle) => {
    const cycleDef = cycleDefinition(c);
    // Kept before Exit when is checked, with the trailing stop's arithmetic (ADR 0074).
    // ATRs and expected moves Exit when reads, fixed as the rules fix theirs (N221).
    if (holding.atrPeriods.length > 0 || holding.moveHorizons.length > 0) {
      const atrs = { ...(c.cycle.atrsAtEntry ?? {}) };
      const moves = { ...(c.cycle.movesAtEntry ?? {}) };
      for (const id of new Set(cycleDef.entry.orders.map((o) => o.instrumentId))) {
        const a = { ...(atrs[id] ?? {}) };
        for (const period of holding.atrPeriods)
          if (!a[period]) {
            const atr = evaluateExpr(atrExpr(id, period), view);
            if (atr) a[period] = atr.toString();
          }
        atrs[id] = a;
        const m = { ...(moves[id] ?? {}) };
        for (const h of holding.moveHorizons)
          if (!m[h]) {
            const move = evaluateExpr(expectedMoveExpr(id, h), view);
            if (move && move.gt(0)) m[h] = move.toString();
          }
        moves[id] = m;
      }
      c.cycle = { ...c.cycle, atrsAtEntry: atrs, movesAtEntry: moves };
    }
    if (holding.any && exitDue && c.cycle.status === 'open') {
      const opened = c.legs
        .filter((l) => l.phase === 'entry' && l.firstFillAt !== undefined)
        .map((l) => l.firstFillAt as number);
      if (opened.length > 0)
        c.cycle = { ...c.cycle, daysHeld: tradingDaysHeld(Math.min(...opened), t) };
      const peaks = { ...(c.cycle.peaks ?? {}) };
      const firstFill = opened.length > 0 ? Math.min(...opened) : undefined;
      for (const [id, e] of c.entries) {
        const held = c.positions.get(id) ?? ZERO;
        if (e.quantity.isZero() || held.isZero()) continue;
        const expr = stopCloseExpr(id, undefined, stopInterval(def));
        const close = evaluateExpr(expr, view);
        const at = view.barEnd(expr, 0);
        if (!close || at === undefined) continue;
        // A close from before Entry filled says nothing about this holding (N225).
        if (firstFill !== undefined && at < firstFill) continue;
        const start = peaks[id] ? new Decimal(peaks[id].peak) : e.cost.div(e.quantity);
        peaks[id] = {
          peak: trailingPeak(start, close, held.gt(0)).toString(),
          close: close.toString(),
          at,
        };
      }
      c.cycle = { ...c.cycle, peaks };
    }
    // The kept-as-saved stops below read only a close whose bar ended at or after
    // Entry first filled (N225), like the converted path above and the back test's
    // closeSinceEntry: no close, no bar end or no fill yet means no check this time.
    const entryFills = c.legs
      .filter((l) => l.phase === 'entry' && l.firstFillAt !== undefined)
      .map((l) => l.firstFillAt as number);
    const cycleFirstFill = entryFills.length > 0 ? Math.min(...entryFills) : undefined;
    const stopCloseSinceEntry = (instrument: string): Decimal | undefined =>
      closeSinceFill(view, stopCloseExpr(instrument, undefined, stopInterval(def)), cycleFirstFill);
    const exitTruth =
      exitDue && c.cycle.status === 'open'
        ? { truth: evaluate('exit', cycleView(c), cycleDef) }
        : undefined;
    // ATR stop (v1.2 item 9): the ATR is fixed when Entry is decided; a daily
    // close beyond entry ∓ multiple × that ATR exits, by OR with the condition.
    // The stop's distance is the Entry's risk distance unless it has its own (ADR 0049).
    const atrRule = atrStopOf(cycleDef) ? atrStopDistance(cycleDef) : undefined;
    const atrInstrument = atrStopInstrument(cycleDef);
    if (atrRule && atrInstrument && !c.cycle.atrAtEntry) {
      const atr = evaluateExpr(atrExpr(atrInstrument, atrRule.atrPeriod), view);
      if (atr) c.cycle = { ...c.cycle, atrAtEntry: atr.toString() };
    }
    let atrStopFired = false;
    if (exitDue && atrRule && atrInstrument && c.cycle.atrAtEntry && c.cycle.status === 'open') {
      const entry = c.entries.get(atrInstrument);
      const held = c.positions.get(atrInstrument) ?? ZERO;
      const close = stopCloseSinceEntry(atrInstrument);
      if (entry && !entry.quantity.isZero() && !held.isZero() && close) {
        const long = held.gt(0);
        const level = atrStopLevel(
          entry.cost.div(entry.quantity),
          new Decimal(c.cycle.atrAtEntry),
          atrRule.atrMultiple,
          long,
        );
        atrStopFired = atrStopHit(close, level, long);
      }
    }
    // Expected-move exit (ADR 0053): the options expected move is fixed when Entry
    // is decided; a daily close beyond entry × (1 ± multiple × move) exits, by OR.
    const moveRule = expectedMoveRuleOf(cycleDef);
    if (moveRule && atrInstrument && !c.cycle.moveAtEntry) {
      const move = evaluateExpr(expectedMoveExpr(atrInstrument, moveRule.horizon), view);
      if (move && move.gt(0)) c.cycle = { ...c.cycle, moveAtEntry: move.toString() };
    }
    let moveFired = false;
    if (exitDue && moveRule && atrInstrument && c.cycle.moveAtEntry && c.cycle.status === 'open') {
      const entry = c.entries.get(atrInstrument);
      const held = c.positions.get(atrInstrument) ?? ZERO;
      const close = stopCloseSinceEntry(atrInstrument);
      if (entry && !entry.quantity.isZero() && !held.isZero() && close) {
        const band = expectedMoveBand(
          entry.cost.div(entry.quantity),
          new Decimal(c.cycle.moveAtEntry),
          moveRule.multiple,
        );
        moveFired = expectedMoveHit(close, band, moveRule.side, held.gt(0));
      }
    }
    // Trailing stop (ADR 0059): the best daily close since Entry filled is kept
    // with the cycle; a close more than the percent off it exits, by OR.
    const trailRule = trailingStopRuleOf(cycleDef);
    let trailFired = false;
    if (exitDue && trailRule && atrInstrument && c.cycle.status === 'open') {
      const entry = c.entries.get(atrInstrument);
      const held = c.positions.get(atrInstrument) ?? ZERO;
      const close = stopCloseSinceEntry(atrInstrument);
      if (entry && !entry.quantity.isZero() && !held.isZero() && close) {
        const long = held.gt(0);
        const start = c.cycle.trailPeak
          ? new Decimal(c.cycle.trailPeak)
          : entry.cost.div(entry.quantity);
        trailFired = trailingStopHit(
          close,
          trailingStopLevel(start, trailRule.percent, long),
          long,
        );
        c.cycle = { ...c.cycle, trailPeak: trailingPeak(start, close, long).toString() };
      }
    }
    // Options (§§8.3–8.4, ADR 0123): option-style exits on the contract's mid,
    // and the expiry-day close. Nothing here runs while options trading is off.
    let optionExit: 'option_target' | 'option_dte' | undefined;
    let expiryClose = false;
    let dividendDetail: string | undefined;
    if (ctx.optionQuotes && (c.cycle.status === 'open' || c.cycle.status === 'exit_working')) {
      const holdings: OptionHolding[] = [];
      for (const [id, q] of c.positions) {
        const ref = work.instruments.get(id);
        if (q.isZero() || ref?.assetClass !== 'option' || !ref.option) continue;
        const stage = expiryStage(ref.option.expiry, now);
        if (stage === 'close' || stage === 'touch') {
          expiryClose = true;
          // The underlying's price late on expiry day says, if it is ever needed,
          // whether a contract left at expiry was in the money (§8.3).
          const u = await quoteFor(ref.option.underlyingId);
          const st = optionsState(work);
          if (u) st.expiryMarks = { ...st.expiryMarks, [id]: u.last.toString() };
        } else if (q.lt(0) && nextTradingDay(today) === ref.option.expiry) {
          // §8.3 (Phase O2): a short leg near the money closes a day early, from
          // 15:00 the session before its expiry, so it is never assigned at expiry.
          const late = expiryStage(today, now);
          const u =
            late === 'close' || late === 'touch'
              ? await quoteFor(ref.option.underlyingId)
              : undefined;
          if (u && shortNearTheMoney(ref.option.strike, u.last)) expiryClose = true;
        }
        const e = c.entries.get(id);
        holdings.push({
          premiumPaid: e && !e.quantity.isZero() ? e.cost.div(e.quantity) : 0,
          premiumNow: (await quoteFor(id))?.last,
          expiry: ref.option.expiry,
          right: ref.option.right,
          strike: ref.option.strike,
          quantity: q,
        });
      }
      // A single long contract keeps Phase O1's premium target; a combo is read whole (§8.4).
      const combo = holdings.length > 1 || holdings.some((h) => new Decimal(h.quantity ?? 0).lt(0));
      if (!combo)
        for (const h of holdings) {
          delete h.right;
          delete h.strike;
          delete h.quantity;
        }
      // Phase O3: no exit is read on contracts a roll is replacing; the roll
      // rule starts one when no exit fired.
      const octxRoll = optionContext(tx, ctx);
      if (exitDue && c.cycle.status === 'open' && !work.state.options?.rolls?.[c.id]) {
        optionExit = optionExitReason(cycleDef.exit.rules, holdings, today);
        const roll = cycleDef.exit.rules?.find((r) => r.kind === 'optionRoll');
        if (
          !optionExit &&
          octxRoll &&
          roll?.kind === 'optionRoll' &&
          !c.cycle.flattened &&
          optionRollDue(cycleDef.exit.rules, holdings, today)
        )
          startRoll(octxRoll, c, roll.days);
      }
      // §7.5 (Phase O2): a short call likely to be exercised for tomorrow's dividend.
      const octxNow = optionContext(tx, ctx);
      if (octxNow && !c.cycle.flattened && holdings.some((h) => new Decimal(h.quantity ?? 0).lt(0)))
        dividendDetail = await dividendRisk(octxNow, c, quoteFor);
    }
    const plan = planCycle({
      definition: cycleDef,
      cycle: c.cycle,
      legs: c.legs,
      positions: c.positions,
      now: t,
      exitTruth,
      exitDue,
      sessionEnd,
      strategyStop: trailClosing,
      expiryClose,
      // Phase O2: an assigned combo closes the rest and the shares once the session is open.
      assigned:
        !!work.state.options?.assigned?.[c.id] && !c.cycle.flattened && regularSessionOpenAt(t),
      dividendClose: dividendDetail !== undefined,
      // Phase O3: a cycle rolling its options stays open while it holds none.
      ...(work.state.options?.rolls?.[c.id] ? { rolling: true } : {}),
      forceExit: rebalanceExits.has(c.id)
        ? 'rebalance'
        : atrStopFired
          ? 'atr_stop'
          : moveFired
            ? 'expected_move'
            : trailFired
              ? 'trailing_stop'
              : optionExit,
    });
    // Options orders keep their own clock: one re-price at 120 s, then cancel (§7.4).
    if (ctx.optionQuotes)
      plan.cancel = plan.cancel.filter(
        (x) =>
          x.reason !== 'leg_timeout' ||
          work.working.find((o) => o.intent.id === x.intentId)?.intent.optionDetail == null,
      );
    let exitEventId: string | undefined;
    if (exitTruth) {
      exitEventId = await recordTriggerEvent(tx, {
        userId: work.userId,
        runtimeId: work.id,
        cycleId: c.id,
        phase: 'exit',
        dataTime: new Date(dataTime),
        evaluatedAt: now,
        result: exitTruth.truth,
        qualified: plan.notes.includes('exit_triggered'),
        values: leafValues(cycleDef.exit.condition, cycleView(c)),
        detail: explainCondition(cycleDef.exit.condition, cycleView(c), symbolOf, exitTruth.truth),
      });
    }

    for (const cancel of plan.cancel) {
      const target = await requestCancel(
        tx,
        cancel.intentId,
        'app',
        cancel.reason === 'leg_timeout'
          ? 'Leg timeout reached'
          : cancel.reason === 'not_sent'
            ? NOT_SENT_REASON
            : cancel.reason === 'session_end'
              ? 'Session end: the position was flattened'
              : cancel.reason === 'strategy_trailing_stop'
                ? 'Trailing stop: the strategy closed its positions'
                : cancel.reason === 'closed_before_expiry'
                  ? 'Expiry day: the option is being closed'
                  : cancel.reason === 'assigned'
                    ? 'Assigned: the combo is being closed'
                    : cancel.reason === 'dividend_risk'
                      ? 'Dividend: the combo is being closed before the ex-date'
                      : 'Another leg of the plan did not fill',
      );
      if (target) {
        try {
          await ctx.broker.cancelOrder(target.accountId, target.brokerOrderId);
        } catch (e) {
          if (!(e instanceof BrokerUnavailableError)) throw e;
        }
      }
    }

    // While halted or paused, due legs are dropped, not held: nothing fires late (§8.1).
    const submit = halted ? [] : plan.submit;
    if (halted && plan.submit.length > 0) {
      plan.cycle.skipped = [...plan.cycle.skipped, ...plan.submit.map((l) => l.key)];
      // N577: a leg that was waiting for a price when the run halted ends on a
      // recorded refusal, never a silent drop.
      for (const leg of plan.submit) {
        const since = plan.cycle.noPriceSince?.[leg.key];
        const order = cycleDef[leg.phase].orders.find((o) => o.id === leg.legId);
        if (since === undefined || !order) continue;
        await refuseNoPrice(
          tx,
          ctx,
          {
            cycle: c,
            plan,
            leg,
            triggerEventId:
              leg.phase === 'entry'
                ? (c.entryTriggerEventId ?? undefined)
                : (exitEventId ?? c.exitTriggerEventId ?? undefined),
          },
          order,
          since,
          'since',
          work.status === 'paused'
            ? 'and the run paused before one came'
            : 'and the run stopped placing orders before one came',
        );
      }
    }

    for (const leg of plan.scheduled) {
      await scheduleLeg(tx, {
        userId: work.userId,
        runtimeId: work.id,
        cycleId: c.id,
        phase: leg.phase,
        legId: leg.legId,
        attempt: leg.attempt,
        dueAt: new Date(leg.dueAt),
        referenceKind: leg.reference.kind,
        referenceId: referenceId(
          leg,
          c,
          c.cycle.group ? (c.entryTriggerEventId ?? undefined) : entryEventId,
        ),
      });
    }

    for (const leg of submit) {
      const placed = await placeLeg(tx, ctx, {
        cycle: c,
        plan,
        leg,
        quoteFor,
        view: cycleView(c),
        definition: cycleDef,
        selectionEntry: mode === 'selection' && !!c.cycle.slot,
        equity,
        gross: leg.phase === 'entry' ? gross.minus(closingGross).plus(pendingGross) : gross,
        dailyLossHit,
        drawdownHit,
        activeOrders: working() + placedThisPass,
        account: leg.phase === 'entry' ? accountExposure : undefined,
        onOpeningRecorded: (notional) => {
          pendingGross = pendingGross.plus(notional);
          if (accountGross !== undefined) accountGross = accountGross.plus(notional);
        },
        triggerEventId:
          leg.phase === 'entry'
            ? (c.entryTriggerEventId ?? undefined)
            : (exitEventId ?? c.exitTriggerEventId ?? undefined),
      });
      if (placed) placedThisPass += 1;
      await finishScheduled(
        tx,
        work.userId,
        scheduleKey(c.id, leg.phase, leg.legId, leg.attempt),
        placed === undefined ? 'canceled' : 'done',
      );
    }

    if (resendFacts && resendFacts.size > 0)
      await stepBatchResends({
        tx,
        run: work,
        broker: ctx.broker,
        now: t,
        logger: ctx.logger,
        cycle: c,
        plan,
        definition: cycleDef,
        facts: resendFacts,
        canPlace: !halted,
        place: async (leg, quantity) => {
          const placed = await placeLeg(tx, ctx, {
            cycle: c,
            plan,
            leg,
            quantity,
            quoteFor,
            view: cycleView(c),
            definition: cycleDef,
            equity,
            gross: leg.phase === 'entry' ? gross.minus(closingGross).plus(pendingGross) : gross,
            dailyLossHit,
            drawdownHit,
            activeOrders: working() + placedThisPass,
            account: leg.phase === 'entry' ? accountExposure : undefined,
            onOpeningRecorded: (notional) => {
              pendingGross = pendingGross.plus(notional);
              if (accountGross !== undefined) accountGross = accountGross.plus(notional);
            },
            triggerEventId:
              leg.phase === 'entry'
                ? (c.entryTriggerEventId ?? undefined)
                : (c.exitTriggerEventId ?? undefined),
          });
          if (placed) placedThisPass += 1;
          return intentIdByKey(
            tx,
            idempotencyKey({
              runtimeId: work.id,
              cycleId: c.id,
              phase: leg.phase,
              legId: leg.legId,
              attempt: leg.attempt,
            }),
          );
        },
      });

    // Phase O3: a running roll closes the contracts held, then opens the
    // Entry's options legs again, placed as any Entry leg is.
    const octxStep = optionContext(tx, ctx);
    if (
      octxStep &&
      !halted &&
      !plan.flatten &&
      !plan.cycle.flattened &&
      (plan.cycle.status === 'open' || plan.cycle.status === 'exit_working') &&
      work.state.options?.rolls?.[c.id]
    ) {
      const rolled = await stepRoll(octxStep, c, cycleDef, async (leg) => {
        const placed = await placeLeg(tx, ctx, {
          cycle: c,
          plan,
          leg,
          quoteFor,
          view: cycleView(c),
          definition: cycleDef,
          equity,
          gross: gross.minus(closingGross).plus(pendingGross),
          dailyLossHit,
          drawdownHit,
          activeOrders: working() + placedThisPass,
          account: accountExposure,
          onOpeningRecorded: (notional) => {
            pendingGross = pendingGross.plus(notional);
            if (accountGross !== undefined) accountGross = accountGross.plus(notional);
          },
          triggerEventId: c.entryTriggerEventId ?? undefined,
        });
        if (placed) placedThisPass += 1;
        return placed;
      });
      // Nothing to roll into: the cycle closes as closed before expiry once flat.
      if (rolled === 'opened_nothing') plan.cycle.exitReason = 'option_dte';
    } else if (work.state.options?.rolls?.[c.id] && (plan.flatten || plan.cycle.flattened)) {
      // A safety close took over: the roll stops.
      const st = optionsState(work);
      const { [c.id]: _stopped, ...rest } = st.rolls ?? {};
      void _stopped;
      st.rolls = rest;
    }

    if (plan.flatten) {
      const reason = closeReasonFor(
        plan.notes,
        work.state.options?.assigned?.[c.id]?.detail ?? dividendDetail,
      );
      const symbols: string[] = [];
      for (const [instrumentId, q] of c.positions) {
        if (q.isZero()) continue;
        const symbol = await placeFlatten(tx, ctx, c, instrumentId, q, quoteFor, reason);
        if (symbol) symbols.push(symbol);
      }
      if (symbols.length > 0) {
        const prior = safetyCloses.get(reason) ?? [];
        safetyCloses.set(reason, [...prior, ...symbols]);
      }
    }
    // An expiry-day close that could not go yet (no quote) goes on a later pass;
    // one already placed is not placed again (§8.3, ADR 0123).
    if (!plan.flatten && expiryClose && plan.cycle.flattened && octx) {
      const reason = safetyCloseReason({ kind: 'closed_before_expiry' });
      for (const [instrumentId, q] of c.positions) {
        if (q.isZero() || work.instruments.get(instrumentId)?.assetClass !== 'option') continue;
        const symbol = await placeOptionFlatten(octx, {
          cycle: c,
          instrumentId,
          quantity: q,
          closeReason: reason,
        });
        if (symbol) safetyCloses.set(reason, [...(safetyCloses.get(reason) ?? []), symbol]);
      }
    }

    // N944: Flatten at session end that the close cut off (its market order sent
    // at 3:59 PM went unfilled or part filled): what is still held is sold once
    // the next session is open, and the incident log says so.
    if (
      !plan.flatten &&
      plan.cycle.flattened &&
      plan.cycle.exitReason === 'session_end' &&
      regularSessionOpenAt(t) &&
      !(sessionToday && t >= Date.parse(sessionToday.close) - SESSION_END_LEAD_MS)
    ) {
      const reason = safetyCloseReason({ kind: 'session_end_missed' });
      for (const [instrumentId, q] of c.positions) {
        if (q.isZero()) continue;
        const flattens = c.legs.filter(
          (l) => l.phase === 'flatten' && l.instrumentId === instrumentId,
        );
        // Only after a close that ended, never while one is working or before the first.
        if (flattens.length === 0 || flattens.some((l) => !isTerminalOrderState(l.state))) continue;
        // The close's own session is over: this is the next one's open or later.
        const last = Math.max(...flattens.map((l) => l.placedAt));
        if (nyDate(new Date(last)) === nyDate(now)) continue;
        const symbol = await placeFlatten(tx, ctx, c, instrumentId, q, quoteFor, reason);
        if (symbol) safetyCloses.set(reason, [...(safetyCloses.get(reason) ?? []), symbol]);
      }
    }

    // Phase O3: a covered call's shares, once its call has been bought back.
    const shareClose = work.state.options?.shareCloses?.[c.id];
    if (shareClose) {
      const optionOf = (id: string) => work.instruments.get(id)?.option;
      let waiting = false;
      for (const [instrumentId, q] of c.positions) {
        if (q.isZero() || optionOf(instrumentId)) continue;
        if (q.gt(0) && sharesCoverShortCall(c.positions, optionOf, instrumentId)) {
          waiting = true;
          continue;
        }
        const symbol = await placeFlatten(tx, ctx, c, instrumentId, q, quoteFor, shareClose);
        if (symbol) safetyCloses.set(shareClose, [...(safetyCloses.get(shareClose) ?? []), symbol]);
      }
      if (!waiting || plan.cycle.status === 'closed') {
        const st = optionsState(work);
        const { [c.id]: _done, ...rest } = st.shareCloses ?? {};
        void _done;
        st.shareCloses = rest;
      }
    }

    // N764: an Exit decided on this pass frees its cash for the picks decided
    // after it, as the back test's closing value does.
    if (mode !== 'none' && plan.cycle.status === 'exit_working' && !closingCounted.has(c.id))
      await countClosing(c);

    let realizedPnl: string | undefined;
    if (plan.cycle.status === 'closed') realizedPnl = c.cash.toDecimalPlaces(2).toString();
    await saveCycle(tx, c.id, plan.cycle, {
      ...(triggeredLater.has(c.id) && c.entryTriggerEventId
        ? { entryTriggerEventId: c.entryTriggerEventId }
        : {}),
      ...(exitEventId && plan.notes.includes('exit_triggered')
        ? { exitTriggerEventId: exitEventId }
        : {}),
      ...(realizedPnl !== undefined ? { realizedPnl } : {}),
    });
    // A closed or aborted cycle re-arms its Entry trigger (ADR 0049), as in the
    // back test: "once per cycle" then fires again for the next cycle.
    if (!c.cycle.slot && (plan.notes.includes('closed') || plan.notes.includes('aborted'))) {
      if (c.cycle.group) {
        const g = state.groupTriggers?.[c.cycle.group];
        if (g) rearmEntryTrigger(g.entryTrigger);
      } else rearmEntryTrigger(state.trigger.entryTrigger);
    }
    for (const note of plan.notes) {
      if (
        note === 'closed' ||
        note === 'aborted' ||
        note === 'position_opened' ||
        note === 'exit_triggered'
      ) {
        await recordAudit(tx, {
          userId: work.userId,
          actorType: 'system',
          action: `runtime.${note}`,
          resourceType: 'strategy_cycle',
          resourceId: c.id,
          context: { runtimeId: work.id, ...(realizedPnl ? { realizedPnl } : {}) },
        });
        if (note === 'exit_triggered') {
          await notify(tx, {
            userId: work.userId,
            kind: 'triggered',
            title: `${work.strategyName}: Exit triggered`,
            body: `Cycle ${c.seq} is exiting; its Exit orders follow their timing rules.`,
            link: `/orders?strategy=${work.strategyId}`,
            resourceType: 'strategy_cycle',
            resourceId: c.id,
            dedupeKey: `exit:${c.id}:${plan.cycle.exitRound}`,
          });
        }
      }
    }
  };
  for (const c of [...cycles]) await stepCycle(c);

  // N764 (O-042, ADR 0211): a Selection close funds its new picks in rank
  // order, after the held cycles' pass so this close's exits free their cash.
  // Each pick's Entry is sized at the price its order would be checked at;
  // what buying power or the strategy's exposure room can't take is met, not
  // funded: no cycle, no order, no notice, and the Entry check keeps it.
  if (selectionEnter) {
    const room = fundingRoom({
      equity,
      committed: gross.minus(closingGross).plus(pendingGross),
      maxStrategyExposure: def.risk.maxStrategyExposure,
    });
    const picks: FundingPick<Slot>[] = [];
    for (const slot of selectionEnter) {
      const order = slotDefinition(def, slot, count).entry.orders.find((o) => o.id === slot.legId);
      const quote = await quoteFor(slot.instrumentId);
      const ref = work.instruments.get(slot.instrumentId);
      let cost: Decimal | undefined;
      if (order && quote && !sizesFromAtr(order)) {
        const sized = sizeOrder({
          order,
          referencePrice: quote.last,
          equity,
          position: ZERO,
          lotSize: new Decimal(ref?.lotSize ?? '1'),
          multiplier: ref?.multiplier,
        });
        if (sized.ok && !sized.closing)
          cost = sized.quantity.times(effectivePrice(quote.last, ref?.multiplier));
      }
      picks.push({ pick: slot, cost });
    }
    const cut = fundInRankOrder(picks, room);
    for (const slot of cut.funded) await openCycle({ ...newCycleState(t), slot }, true);
    const rankOf = (id: string) => selectionRanks?.get(id) ?? null;
    qualified = cut.funded.length > 0 || rotatedOut > 0;
    await recordEntryCheck({
      funded: cut.funded.map((x) => ({
        instrumentId: x.instrumentId,
        rank: rankOf(x.instrumentId),
      })),
      notFunded: cut.notFunded.map((n) => ({
        instrumentId: n.pick.instrumentId,
        rank: rankOf(n.pick.instrumentId),
        needed: n.needed.toDecimalPlaces(2).toString(),
        left: n.left.toDecimalPlaces(2).toString(),
        when: 'close' as const,
      })),
    });
    if (cut.notFunded.length > 0)
      ctx.logger.info(
        { runtimeId: work.id, funded: cut.funded.length, notFunded: cut.notFunded.length },
        'selection picks met, not funded',
      );
    for (const c of cycles.filter((x) => newCycleIds.includes(x.id))) await stepCycle(c);
  }

  // Every safety close says why, in the incident log and a notification (N306).
  for (const [reason, symbols] of safetyCloses) {
    await recordSafetyClose(tx, {
      userId: work.userId,
      runtimeId: work.id,
      strategyId: work.strategyId,
      strategyName: work.strategyName,
      reason,
      symbols,
      at: now,
    });
  }

  // The options path keeps its own part of the state on the run (ADR 0123).
  if (octx) state.options = work.state.options;
  await saveRuntimeState(tx, work.id, state, now);
}

/** The durable record a scheduled leg's timing refers to (§6.8). */
function referenceId(leg: PlannedLeg, c: ActiveCycle, entryEventId: string | undefined) {
  const r = leg.reference;
  if (r.kind === 'leg') {
    const [phase, legId, attempt] = r.legKey.split(':');
    return c.legs.find(
      (l) => l.phase === phase && l.legId === legId && String(l.attempt) === attempt,
    )?.intentId;
  }
  if (r.kind === 'event') {
    if (r.event === 'entry_trigger') return entryEventId;
    // The earliest Entry order is the durable source of the other phase events.
    return [...c.legs].filter((l) => l.phase === 'entry').sort((a, b) => a.placedAt - b.placedAt)[0]
      ?.intentId;
  }
  return undefined;
}

interface PlaceInput {
  cycle: ActiveCycle;
  plan: CyclePlan;
  leg: PlannedLeg;
  /**
   * N733: the quantity to place in place of the sized one: a resend of what
   * the open left, sized from the broker's own count (never more than what a
   * closing order still has to close).
   */
  quantity?: Decimal | undefined;
  quoteFor: (instrumentId: string) => Promise<Quote | undefined>;
  view: SeriesResolver;
  /** The cycle's definition: the strategy, or its slot's (v1.2). */
  definition: StrategyDefinition;
  equity: Decimal;
  gross: Decimal;
  dailyLossHit: boolean;
  drawdownHit: boolean;
  activeOrders: number;
  /** The account's exposure limit and what the account holds, when it has one (ADR 0107). */
  account?: (() => Promise<RiskCheckInput['account']>) | undefined;
  /** Called with the notional of an order that opens or adds risk once it is recorded ready. */
  onOpeningRecorded?: ((notional: Decimal) => void) | undefined;
  /** N764: an Entry leg of a Selection pick (met, not funded when the room runs out). */
  selectionEntry?: boolean | undefined;
  triggerEventId: string | undefined;
}

/**
 * Unfilled notional of a runtime's working Entry orders, at their reference
 * prices, × each contract's multiplier where it isn't 1 (§5.7, ADR 0123).
 */
export function pendingEntryGross(
  working: readonly WorkingOrder[],
  multipliers?: ReadonlyMap<string, string | undefined>,
): Decimal {
  let total = ZERO;
  const combos = new Set<string>();
  for (const o of working) {
    if (o.intent.phase !== 'entry') continue;
    const left = new Decimal(o.intent.quantity).minus(o.filledQuantity);
    if (left.lte(0)) continue;
    // An options combo holds its max loss once, not each leg's premium (Phase O2).
    const group = o.intent.orderGroupId;
    if (group) {
      const maxLoss = (o.intent.optionDetail as OptionOrderDetail | null)?.combo?.maxLoss;
      if (!combos.has(group) && maxLoss) total = total.plus(maxLoss);
      combos.add(group);
      continue;
    }
    total = total.plus(
      effectivePrice(left.times(o.intent.referencePrice), multipliers?.get(o.intent.instrumentId)),
    );
  }
  return total;
}

/** The run's option contracts' terms, for their exposure (Phase O2); empty for equity runs. */
function optionTermsOf(work: RuntimeWork) {
  const out = new Map<string, { underlyingId: string; right: 'call' | 'put'; strike: string }>();
  for (const [id, ref] of work.instruments)
    if (ref.option)
      out.set(id, {
        underlyingId: ref.option.underlyingId,
        right: ref.option.right,
        strike: ref.option.strike,
      });
  return out;
}

/** The run's instruments whose multiplier isn't 1 (option contracts, ADR 0123). */
function multipliersOf(work: RuntimeWork): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, ref] of work.instruments) if (ref.multiplier) out.set(id, ref.multiplier);
  return out;
}

/**
 * Sizes, risk-checks and submits one leg (§6.6, §8.2, §8.6). Returns true when
 * an order reached the broker, false when it was recorded but refused or the
 * leg waits (for a covered call's buy-back, or for a session price, N459), and
 * undefined when the leg was skipped (nothing to trade).
 */
/** N660: when each held leg last logged its halt, so a long halt logs once a minute. */
const haltLogged = new Map<string, number>();

async function placeLeg(
  tx: Transaction,
  ctx: PassContext,
  input: PlaceInput,
): Promise<boolean | undefined> {
  const { work, now } = ctx;
  const def = input.definition;
  const { cycle: c, plan, leg } = input;
  const order = def[leg.phase].orders.find((o) => o.id === leg.legId);
  if (!order) return skip(plan, leg);
  // Options legs are never sent as share orders (ADR 0123): they go through the
  // options path, and only while options trading is on; otherwise they are skipped.
  if (isOptionLeg(order)) {
    const octx = optionContext(tx, ctx);
    if (!octx) {
      ctx.logger.warn({ runtimeId: work.id, leg: leg.legId }, 'options leg skipped: options off');
      return skip(plan, leg);
    }
    const legInput = { ...input, order, underlying: await input.quoteFor(order.instrumentId) };
    // Phase O2: the options legs of one Entry on one underlying go as one combo.
    const combo = comboOf(def, order);
    return combo ? placeComboLeg(octx, legInput, combo) : placeOptionLeg(octx, legInput);
  }
  // Phase O3: a covered call's shares are never sold while the call is held:
  // the call is bought back first, and the share leg goes on a later pass.
  // A cycle holding no short call (every stock and ETF cycle) never waits.
  if (
    leg.phase !== 'entry' &&
    order.side !== 'buy' &&
    sharesCoverShortCall(c.positions, (id) => work.instruments.get(id)?.option, order.instrumentId)
  )
    return false;
  const quote = await input.quoteFor(order.instrumentId);
  // N577: no price is never a silent skip: the leg waits, and is refused with a record.
  if (!quote) return awaitPrice(tx, ctx, input, order);
  // N660: a halted or paused stock gets no order; the leg waits for trading to resume.
  if (quote.halted) {
    const key = `${work.id}:${leg.key}`;
    const last = haltLogged.get(key);
    if (last === undefined || now.getTime() - last >= 60_000) {
      haltLogged.set(key, now.getTime());
      ctx.logger.info(
        {
          runtimeId: work.id,
          leg: leg.legId,
          symbol: quote.symbol,
          status: quote.tradingStatus,
        },
        'order held: trading halted',
      );
    }
    return false;
  }
  haltLogged.delete(`${work.id}:${leg.key}`);
  if (plan.cycle.noPriceSince?.[leg.key] !== undefined) {
    const { [leg.key]: _priced, ...rest } = plan.cycle.noPriceSince;
    void _priced;
    plan.cycle.noPriceSince = Object.keys(rest).length > 0 ? rest : undefined;
  }
  const price = (e: PlannedOrder['limitPrice']) => (e ? evaluateExpr(e, input.view) : undefined);
  const limit = price(order.limitPrice);
  const stop = price(order.stopPrice);
  if ((order.limitPrice && !limit) || (order.stopPrice && !stop)) return skip(plan, leg);

  // Risk-based sizing (v1.2 item 9): ATR of the daily bars now, capped to the limits.
  // The Entry's one risk distance (ADR 0049).
  const riskDistance = sizesFromAtr(order) ? def.entry.risk : undefined;
  const atrPeriod = riskDistance?.atrPeriod;
  const sized = sizeOrder({
    order,
    referencePrice: quote.last,
    stopPrice: stop,
    equity: input.equity,
    position: c.positions.get(order.instrumentId) ?? ZERO,
    lotSize: new Decimal(work.instruments.get(order.instrumentId)?.lotSize ?? '1'),
    multiplier: work.instruments.get(order.instrumentId)?.multiplier,
    ...(atrPeriod
      ? {
          atr: evaluateExpr(atrExpr(order.instrumentId, atrPeriod), input.view),
          distance: riskDistance,
          cap: riskSizingCap(def.risk, input.equity, input.gross),
        }
      : {}),
  });
  if (atrPeriod) {
    // Kept on the cycle so the run's log says how the quantity was set, or why nothing was.
    const why = sized.ok ? undefined : sized.code;
    plan.cycle.sizing = {
      ...plan.cycle.sizing,
      [leg.legId]: { ...sized.sizing, ...(why ? { skipped: why } : {}) },
    };
    if (why)
      ctx.logger.info(
        { runtimeId: work.id, leg: leg.legId, reason: why },
        'risk-sized entry skipped',
      );
  }
  if (!sized.ok) return skip(plan, leg);
  if (input.quantity) {
    const held = (c.positions.get(order.instrumentId) ?? ZERO).abs();
    sized.quantity = sized.closing ? Decimal.min(input.quantity, held) : input.quantity;
    if (sized.quantity.lte(0)) return skip(plan, leg);
  }

  const marketClosedCancel =
    activeFromFor(now.getTime(), def.execution.marketHoursPolicy) === undefined;
  // Under "extended hours if supported", a day limit leg on an account that
  // trades extended hours goes out now instead of waiting for the open (§6.8).
  const extendedHours = sendsExtendedHours(
    order,
    def.execution.marketHoursPolicy,
    regularSessionOpenAt(now.getTime()),
    ctx.accounts.get(order.accountId)?.capabilities.extendedHours ?? false,
  );
  const openPositions = [...work.book.positions.values()].filter((q) => !q.isZero()).length;
  // N686 (ADR 0189): between 9:20 and 9:27 AM ET, an opening market Entry
  // decided while closed is recorded on the pre-open price when another run's
  // opposite order in the symbol is held for the account's open batch, so the
  // two are netted there instead of meeting at the broker.
  const routing = ctx.accounts.get(order.accountId);
  const batchable =
    batchesAccount(routing) &&
    order.timeInForce === 'day' &&
    isBatchable({
      source: 'strategy',
      orderType: order.orderType,
      extendedHours,
      option: false,
      grouped: false,
    });
  const joins =
    batchable &&
    !sized.closing &&
    joinWindowAt(now.getTime()) &&
    (await heldForBatch(tx, [order.accountId], { instrumentId: order.instrumentId })).some(
      (h) => h.direction !== sized.direction,
    );
  // N459 (below): an order that will be decided again on a session price.
  const waiting =
    !joins &&
    waitsForSessionPrice({ ...order, extendedHours }, sized.closing) &&
    !(regularSessionOpenAt(now.getTime()) && sampledInSessionAt(quote.at, now.getTime()));
  // N743 (ADR 0207): an order decided while the session is closed is decided
  // on a close and held for the open; that close is its reference, not a print
  // after the bell. An extended-hours order trades now, at now's prices.
  const decided = extendedHours
    ? undefined
    : await decisionCloseOf(ctx, input.view, order.instrumentId);
  const reference = decided?.price ?? quote.last;
  // The size check stays on the feed's latest price, the best guess of what
  // the order will cost; the open re-checks it at the open's price (N459).
  let risk = checkPreTradeRisk({
    risk: def.risk,
    closing: sized.closing,
    quantity: sized.quantity,
    referencePrice: quote.last,
    limitPrice: limit,
    multiplier: work.instruments.get(order.instrumentId)?.multiplier,
    activeOrders: input.activeOrders,
    grossExposure: input.gross,
    equity: input.equity,
    dailyLossHit: input.dailyLossHit,
    drawdownHit: input.drawdownHit,
    openPositions,
    instrumentHeld: !(work.book.positions.get(order.instrumentId) ?? ZERO).isZero(),
    account: sized.closing ? undefined : await input.account?.(),
    // Outside the session the last quote is old by design; orders then wait for the open.
    // An order waiting for a session price (N459) is checked for staleness when it is decided on one.
    priceAgeSec:
      quote.marketOpen && !waiting
        ? effectivePriceAgeSec(quote, now, ctx.health.feedLive ?? false)
        : undefined,
    staleDataSec: def.execution.staleDataSec,
  });
  if (risk.ok && marketClosedCancel) {
    risk = {
      ok: false,
      code: 'market_closed',
      checks: [...risk.checks, { code: 'market_closed', passed: false }],
    };
  }

  // N459: an opening market order decided while the regular session is closed
  // is not recorded and held at this price. Once it has passed the checks here,
  // the leg stays due and is decided again on the first pass with a price from
  // the session it trades in: a dollar amount then buys its shares at that
  // price, and Maximum order size and exposure are checked at it, as in a back test.
  // N764 (O-042, ADR 0211): a Selection pick that buying power or the
  // strategy's exposure room can't take once the higher-ranked picks are
  // placed is met, not funded: nothing is recorded or sent, its leg is
  // skipped and its cycle ends with the reason. It is never a rejection.
  // The close already funds in rank order, so this is the open's re-decide
  // at the open's prices (N459), or a rounding edge at the close.
  if (
    !risk.ok &&
    (risk.code === 'buying_power' || risk.code === 'risk_exposure') &&
    input.selectionEntry &&
    leg.phase === 'entry' &&
    !sized.closing
  ) {
    const failed = risk.checks.find((x) => !x.passed);
    const needed = sized.quantity.times(
      effectivePrice(quote.last, work.instruments.get(order.instrumentId)?.multiplier),
    );
    const left =
      failed?.limit !== undefined && failed.value !== undefined
        ? Decimal.max(new Decimal(failed.limit).minus(new Decimal(failed.value).minus(needed)), 0)
        : ZERO;
    plan.cycle.notFunded = {
      at: now.getTime(),
      when: regularSessionOpenAt(now.getTime()) ? 'open' : 'close',
      needed: needed.toDecimalPlaces(2).toString(),
      left: left.toDecimalPlaces(2).toString(),
    };
    ctx.logger.info(
      { runtimeId: work.id, cycleId: c.id, symbol: quote.symbol, code: risk.code },
      'selection pick met, not funded',
    );
    return skip(plan, leg);
  }

  if (risk.ok && waiting) {
    // O-042 (N763): once the session is open, a leg still waiting for its first
    // session price holds its cash for the rest of this pass, so a later leg
    // (a lower-ranked Selection pick) can't take it. Picks are funded in order.
    // A Selection pick holds it at the close too (N764), as the close's cut counted it.
    if (!sized.closing && (regularSessionOpenAt(now.getTime()) || input.selectionEntry))
      input.onOpeningRecorded?.(
        sized.quantity.times(
          effectivePrice(quote.last, work.instruments.get(order.instrumentId)?.multiplier),
        ),
      );
    return false;
  }

  const key = idempotencyKey({
    runtimeId: work.id,
    cycleId: c.id,
    phase: leg.phase,
    legId: leg.legId,
    attempt: leg.attempt,
  });
  const recorded = await recordOrderIntent(tx, work.userId, {
    runtimeId: work.id,
    strategyId: work.strategyId,
    versionId: work.versionId,
    cycleId: c.id,
    phase: leg.phase,
    plannedOrderId: order.id,
    attempt: leg.attempt,
    legLabel: order.legLabel,
    triggerEventId: input.triggerEventId,
    scheduledActionId: undefined,
    eligibleAt: new Date(Math.max(leg.dueAt, 0) || now.getTime()).toISOString(),
    accountId: order.accountId,
    instrumentId: order.instrumentId,
    side: order.side,
    direction: sized.direction,
    quantity: sized.quantity.toString(),
    orderType: order.orderType,
    limitPrice: limit?.toString(),
    stopPrice: stop?.toString(),
    timeInForce: order.timeInForce,
    extendedHours,
    referencePrice: reference.toString(),
    pricedByFeedId: quote.feedId,
    ...(decided
      ? {
          referenceDetail: {
            basis: 'session_close' as const,
            session: decided.session,
            lastTrade: { price: quote.last.toString(), at: quote.at },
          },
        }
      : {}),
    risk,
    idempotencyKey: key,
    source: 'strategy',
  });
  if (!recorded.created || recorded.state !== 'ready') return false;
  if (!sized.closing)
    input.onOpeningRecorded?.(
      sized.quantity.times(
        effectivePrice(quote.last, work.instruments.get(order.instrumentId)?.multiplier),
      ),
    );
  // N686: decided while the market is closed on an Alpaca paper account, a
  // market order is held for the account's open batch at 9:27 AM ET.
  const session = batchable ? batchSessionOf(now.getTime()) : undefined;
  if (session && heldForBatchAt(now.getTime(), now.getTime())) {
    await holdForOpenBatch(tx, recorded.intentId, {
      session,
      decidedAt: now,
      joined: joins,
      collarPct: joins ? (def.risk.priceCollarPct ?? undefined) : undefined,
    });
    return true;
  }
  // Decided while the market is closed: wait for the open. The collar is then
  // anchored on a price from the send session, never this one (N325, releaseHeldOrder).
  if (
    holdsForOpenCollar({ ...order, extendedHours }, def.risk) &&
    !regularSessionOpenAt(now.getTime())
  ) {
    return true;
  }
  return submit(tx, ctx, recorded.intentId, {
    clientOrderId: key,
    accountId: order.accountId,
    instrumentId: order.instrumentId,
    symbol: quote.symbol,
    direction: sized.direction,
    short: order.side === 'sell_short',
    quantity: sized.quantity.toString(),
    orderType: order.orderType,
    limitPrice: limit?.toString(),
    stopPrice: stop?.toString(),
    timeInForce: order.timeInForce,
    extendedHours,
  });
}

/**
 * N459, ADR 0138: an order that opens or adds a position at the market in the
 * regular session waits for a price from that session before it is sized,
 * checked and recorded. Limit, stop and extended-hours orders, and every order
 * that closes or reduces, are placed when decided, as before.
 */
export function waitsForSessionPrice(
  order: { side: string; orderType: string; extendedHours: boolean },
  closing: boolean,
): boolean {
  return (
    !closing &&
    order.orderType === 'market' &&
    !order.extendedHours &&
    (order.side === 'buy' || order.side === 'sell_short')
  );
}

/** The options path's view of a pass, or undefined while options trading is off. */
/** Each pass's underlying quotes read for options orders' records (§4.3), one read per underlying. */
const underlyingQuotes = new WeakMap<PassContext, Map<string, Promise<Quote | undefined>>>();

function optionContext(tx: Transaction, ctx: PassContext): OptionPassContext | undefined {
  if (!ctx.optionQuotes) return undefined;
  return {
    underlyingQuote: (underlyingId) => {
      let cache = underlyingQuotes.get(ctx);
      if (!cache) underlyingQuotes.set(ctx, (cache = new Map()));
      let q = cache.get(underlyingId);
      if (!q) {
        const ref = ctx.work.instruments.get(underlyingId);
        q = ref
          ? ctx.quotes.latestQuote({ instrumentId: underlyingId, symbol: ref.symbol })
          : Promise.resolve(undefined);
        cache.set(underlyingId, q);
      }
      return q;
    },
    tx,
    work: ctx.work,
    broker: ctx.broker,
    quotes: ctx.optionQuotes,
    now: ctx.now,
    logger: ctx.logger,
    submit: (intentId, request) => submit(tx, ctx, intentId, request),
    submitCombo: (intentIds, request) => submitCombo(tx, ctx, intentIds, request),
  };
}

/**
 * An options combo to the broker as one order (ADR 0123 Phase O2), with the
 * same account check as any order. Every leg intent takes the one broker
 * order id; a refusal fails them all, and an unreachable broker leaves them
 * ready to be sent again with the same key.
 */
async function submitCombo(
  tx: Transaction,
  ctx: Pick<PassContext, 'broker' | 'work' | 'logger' | 'health' | 'now'>,
  intentIds: readonly string[],
  request: MultiLegOrderRequest,
): Promise<'sent' | 'refused' | 'unavailable'> {
  const crossAccount = crossAccountRefusal(ctx.work.accountId, request.accountId);
  if (crossAccount || !ctx.broker.submitMultiLeg) {
    const reason = crossAccount ?? "This account's broker can't place an options combo";
    for (const id of intentIds) await markOrderFailed(tx, id, reason, { by: 'app' });
    return 'refused';
  }
  // N606: the same entry hold as a single order's.
  const held = await entryHoldRefusal(tx, request.accountId, intentIds);
  if (held) {
    for (const id of intentIds) await markOrderFailed(tx, id, held, { by: 'app' });
    return 'refused';
  }
  try {
    const { brokerOrderId } = await ctx.broker.submitMultiLeg(request);
    for (const id of intentIds) await markOrderSubmitted(tx, id, brokerOrderId);
    await recordAudit(tx, {
      userId: ctx.work.userId,
      actorType: 'system',
      action: 'order.submitted',
      resourceType: 'order_intent',
      resourceId: intentIds[0] ?? request.clientOrderId,
      context: {
        runtimeId: ctx.work.id,
        brokerOrderId,
        combo: request.clientOrderId,
        legs: intentIds,
      },
    });
    return 'sent';
  } catch (e) {
    if (e instanceof BrokerRejectedError) {
      await refusedAtSend(tx, ctx, intentIds, e.message);
      return 'refused';
    }
    if (e instanceof BrokerUnavailableError) {
      ctx.logger.warn({ combo: request.clientOrderId }, 'broker unavailable; combo will retry');
      markUnavailable(ctx.health, e);
      return 'unavailable';
    }
    throw e;
  }
}

/**
 * N577 (fill-mechanics note, Item 4): a leg whose instrument has no price.
 * One failed quote ask (a throttled feed, a timeout, a symbol left out of a
 * reply) used to skip the leg for good, with no record: S00038's cycles 10–20
 * on Dec 3. Now it waits for a later pass. Outside the regular session it
 * waits without limit; in the session, once it has had no price for
 * `NO_PRICE_WAIT_MS`, it is refused with a recorded reason, as any refusal is.
 */
async function awaitPrice(
  tx: Transaction,
  ctx: PassContext,
  input: PlaceInput,
  order: PlannedOrder,
): Promise<false> {
  const { now } = ctx;
  const { plan, leg } = input;
  const t = now.getTime();
  if (!regularSessionOpenAt(t)) return false;
  const since = plan.cycle.noPriceSince?.[leg.key] ?? t;
  plan.cycle.noPriceSince = { ...plan.cycle.noPriceSince, [leg.key]: since };
  if (t - since < NO_PRICE_WAIT_MS) return false;
  await refuseNoPrice(
    tx,
    ctx,
    input,
    order,
    since,
    `for ${NO_PRICE_WAIT_MS / 60_000} minutes since`,
  );
  return false;
}

/**
 * N577: records a leg's no-price refusal and stops its wait. `how` sits
 * between the feed and the start time: "for 10 minutes since" when the wait ran
 * out, or "since" when the run halted while the leg waited.
 */
async function refuseNoPrice(
  tx: Transaction,
  ctx: PassContext,
  input: Pick<PlaceInput, 'cycle' | 'plan' | 'leg' | 'triggerEventId'>,
  order: PlannedOrder,
  since: number,
  how: string,
  after?: string,
): Promise<void> {
  const { work, now } = ctx;
  const { cycle: c, plan, leg } = input;
  const t = now.getTime();
  const symbol = work.instruments.get(order.instrumentId)?.symbol ?? 'its instrument';
  const amount =
    order.quantity.type === 'notional'
      ? `the $${new Decimal(order.quantity.value).toFixed(2)} ${order.side === 'buy' ? 'buy' : 'sell'}`
      : 'the order';
  const message = `No price for ${symbol} from its feed ${how} ${nyClock(since)} ET${after ? `, ${after}` : ''}, so ${amount} wasn't sent`;
  const held = work.book.positions.get(order.instrumentId) ?? ZERO;
  const direction = order.side === 'buy' || (order.side === 'close' && held.lt(0)) ? 'buy' : 'sell';
  ctx.logger.info(
    { runtimeId: work.id, leg: leg.key, symbol, since: new Date(since).toISOString() },
    'leg refused: no price',
  );
  await recordOrderIntent(tx, work.userId, {
    runtimeId: work.id,
    strategyId: work.strategyId,
    versionId: work.versionId,
    cycleId: c.id,
    phase: leg.phase,
    plannedOrderId: order.id,
    attempt: leg.attempt,
    legLabel: order.legLabel,
    triggerEventId: input.triggerEventId,
    scheduledActionId: undefined,
    eligibleAt: new Date(Math.max(leg.dueAt, 0) || t).toISOString(),
    accountId: order.accountId,
    instrumentId: order.instrumentId,
    side: order.side,
    direction,
    // Nothing could be sized without a price: units as asked, else one, as the reason says.
    quantity: order.quantity.type === 'units' ? order.quantity.value : '1',
    orderType: order.orderType,
    limitPrice: undefined,
    stopPrice: undefined,
    timeInForce: order.timeInForce,
    extendedHours: false,
    referencePrice: '0',
    pricedByFeedId: undefined,
    risk: {
      ok: false,
      code: 'no_price',
      checks: [{ code: 'no_price', passed: false, value: message }],
    },
    idempotencyKey: idempotencyKey({
      runtimeId: work.id,
      cycleId: c.id,
      phase: leg.phase,
      legId: leg.legId,
      attempt: leg.attempt,
    }),
    source: 'strategy',
  });
  const { [leg.key]: _done, ...rest } = plan.cycle.noPriceSince ?? {};
  void _done;
  plan.cycle.noPriceSince = Object.keys(rest).length > 0 ? rest : undefined;
}

function skip(plan: CyclePlan, leg: PlannedLeg): undefined {
  if (!plan.cycle.skipped.includes(leg.key)) plan.cycle.skipped.push(leg.key);
  return undefined;
}

/**
 * Why an order may not go to the broker because its account is not its run's (A6, N310),
 * or null when it may. The run's account decides; nothing else does.
 */
export function crossAccountRefusal(runAccountId: string, orderAccountId: string): string | null {
  return runAccountId === orderAccountId
    ? null
    : "Refused before sending: this order names an account other than its run's account.";
}

/**
 * The broker refused orders when they were sent (N685, ADR 0188). A refusal
 * as a potential wash trade (another order in the symbol on the opposite side
 * is still working on the account) keeps them ready: later passes send them
 * again, for up to WASH_WAIT_MS. Anything else, or a wait that ran out, fails
 * them; an Entry that ends this way notes its cycle and opens an incident.
 */
/**
 * The refusal text when a buy would spend more than the account's cash, or
 * `unknown` when the cash cannot be read just now. Only accounts that spend
 * cash only (TradeStation) are checked.
 */
async function cashShortfall(
  tx: Transaction,
  ctx: Pick<PassContext, 'broker'>,
  intentId: string,
  accountId: string,
): Promise<string | 'unknown' | undefined> {
  if (!(await spendsCashOnly(tx, accountId))) return undefined;
  let balance;
  try {
    balance = ctx.broker.account ? await ctx.broker.account(accountId) : undefined;
  } catch (e) {
    if (e instanceof BrokerUnavailableError) return 'unknown';
    throw e;
  }
  if (!balance) return 'unknown';
  const [cost, working] = await Promise.all([
    buyCost(tx, intentId),
    workingBuyValue(tx, accountId, intentId),
  ]);
  const spendable = spendableCash({
    cash: new Decimal(balance.cash),
    uncleared: new Decimal(balance.unclearedDeposits ?? 0),
    workingBuys: working,
  });
  if (cost === undefined || cost.lte(spendable)) return undefined;
  const dollars = (d: Decimal) => `$${Decimal.max(d, 0).toFixed(2)}`;
  return `Not enough cash: this buy needs ${dollars(cost)} and ${dollars(spendable)} can be spent (cash less uncleared deposits and the app's working buys; buying power is never used)`;
}

/** N962: why a live run waits after the live switch came on. */
export const LIVE_SWITCH_HOLD =
  'The live switch was turned on: resume this run with your password to let it send';

/**
 * N961 (ADR 0244): the runaway breaker (too many live orders on the account
 * engages its kill switch) and the price check (the order's price against the
 * market's price now) for a live order about to leave.
 */
async function liveGuard(
  tx: Transaction,
  ctx: Pick<PassContext, 'work' | 'now'> & Partial<Pick<PassContext, 'quotes'>>,
  intentId: string,
  request: Parameters<BrokerAdapter['submitOrder']>[0],
): Promise<PriceCheck> {
  // N962 (v5 decision 10): a run started or resumed before the live switch came on waits
  // for the owner's resume with his password; it pauses here, saying so.
  const switchedOn = await liveSwitchOnSince(tx);
  if (switchedOn && ctx.work.activeSince < switchedOn) {
    await pauseRuntime(tx, ctx.work.id, LIVE_SWITCH_HOLD);
    return { kind: 'wait', reason: LIVE_SWITCH_HOLD };
  }
  if (!MATCHED_SINCE_START.has(request.accountId))
    return { kind: 'wait', reason: 'start-up matching with the broker not done yet' };
  // N962: after new code, live orders wait for the simulator check and the owner's release.
  const commit = process.env.RAILWAY_GIT_COMMIT_SHA;
  if (commit) {
    const hold = await deployHoldState(tx, commit);
    if (hold?.held) return { kind: 'wait', reason: hold.reason ?? 'held after new code' };
  }
  const runaway = runawayReason(await sendCounts(tx, request.accountId, ctx.now));
  if (runaway) {
    await setAccountKillSwitch(tx, ctx.work.userId, request.accountId, true, runaway);
    return { kind: 'refuse', reason: runaway };
  }
  if (!ctx.quotes) return { kind: 'wait', reason: 'no market price feed in this pass' };
  const ref = { instrumentId: request.instrumentId, symbol: request.symbol };
  const quote = ctx.quotes.freshQuote
    ? await ctx.quotes.freshQuote(ref)
    : await ctx.quotes.latestQuote(ref);
  const intent = await intentForLiveCheck(tx, intentId);
  // Only this strategy waits: its entries stop while the Studio it reads is silent.
  if (intent.phase === 'entry' && readsStudio(ctx.work.definition)) {
    const stale = studioStaleReason(await labHostSilentMin(tx, ctx.now));
    if (stale) return { kind: 'refuse', reason: stale };
  }
  const price = request.limitPrice ?? intent.referencePrice;
  return livePriceCheck({
    orderPrice: price ? new Decimal(price) : undefined,
    quote,
    now: ctx.now,
  });
}

async function refusedAtSend(
  tx: Transaction,
  ctx: Pick<PassContext, 'work' | 'logger' | 'now'> & { health?: PassHealth | undefined },
  intentIds: readonly string[],
  message: string,
): Promise<void> {
  let reason = message;
  if (isWashRefusal(message)) {
    const first = intentIds[0];
    const until = first ? await sendWaitUntil(tx, first) : null;
    if (!until) {
      const waitUntil = new Date(ctx.now.getTime() + WASH_WAIT_MS);
      for (const id of intentIds)
        await recordSendWait(tx, id, { reason: message, until: waitUntil });
      ctx.logger.info(
        { intentIds, runtimeId: ctx.work.id, until: waitUntil.toISOString() },
        'broker refused a potential wash trade; waiting to send again',
      );
      return;
    }
    if (ctx.now < until) return;
    reason = washGaveUpReason(message);
  }
  for (const id of intentIds) {
    const entry = await noteEntryNotTaken(tx, ctx.work, id, reason);
    // An Entry's incident tells it, in words that say what the run meant to do.
    await markOrderFailed(tx, id, reason, { by: 'broker', notify: !entry });
  }
  if (ctx.health) ctx.health.refusedAtSend = true;
  ctx.logger.warn({ intentIds, runtimeId: ctx.work.id, reason }, 'broker refused an order at send');
}

async function submit(
  tx: Transaction,
  ctx: Pick<PassContext, 'broker' | 'work' | 'logger' | 'health' | 'now'> &
    Partial<Pick<PassContext, 'quotes'>>,
  intentId: string,
  request: Parameters<BrokerAdapter['submitOrder']>[0],
): Promise<boolean> {
  // A6 (N310): an order only ever goes to its own run's account, checked here, before
  // the broker adapter, as well as by the database when the order was recorded.
  const crossAccount = crossAccountRefusal(ctx.work.accountId, request.accountId);
  if (crossAccount) {
    await markOrderFailed(tx, intentId, crossAccount, { by: 'app' });
    await recordAudit(tx, {
      userId: ctx.work.userId,
      actorType: 'system',
      action: 'order.account_refused',
      resourceType: 'order_intent',
      resourceId: intentId,
      context: { runtimeId: ctx.work.id, runAccountId: ctx.work.accountId },
    });
    ctx.logger.error({ intentId, runtimeId: ctx.work.id }, 'order for another account refused');
    return false;
  }
  // N606 (ADR 0159): a Hard error holding the account's entries refuses an Entry here,
  // the one place every order goes through on its way to the broker.
  const held = await entryHoldRefusal(tx, request.accountId, [intentId]);
  if (held) {
    await markOrderFailed(tx, intentId, held, { by: 'app' });
    return false;
  }
  // N960 (ADR 0243): a buy on a TradeStation account spends cash only, never buying power.
  // A dry run's buys go to the simulator and spend nothing real.
  if (request.direction === 'buy' && !request.short && !ctx.work.dryRun) {
    const short = await cashShortfall(tx, ctx, intentId, request.accountId);
    if (short === 'unknown') {
      ctx.logger.warn({ intentId }, 'cash not known yet; will retry');
      return false;
    }
    if (short) {
      await refusedAtSend(tx, ctx, [intentId], short);
      return false;
    }
  }
  // N961 (ADR 0244): a real-money order passes the runaway breaker and the price check last.
  if (!ctx.work.dryRun && (await runtimeSendsLive(tx, ctx.work.id))) {
    const guard = await liveGuard(tx, ctx, intentId, request);
    if (guard.kind === 'wait') {
      ctx.logger.warn({ intentId, reason: guard.reason }, 'live order waits');
      return false;
    }
    if (guard.kind === 'refuse') {
      await refusedAtSend(tx, ctx, [intentId], guard.reason);
      return false;
    }
  }
  try {
    const { brokerOrderId } = await ctx.broker.submitOrder(request);
    await markOrderSubmitted(tx, intentId, brokerOrderId);
    await recordAudit(tx, {
      userId: ctx.work.userId,
      actorType: 'system',
      action: 'order.submitted',
      resourceType: 'order_intent',
      resourceId: intentId,
      context: { runtimeId: ctx.work.id, brokerOrderId },
    });
    return true;
  } catch (e) {
    if (e instanceof BrokerRejectedError) {
      await refusedAtSend(tx, ctx, [intentId], e.message);
      return false;
    }
    if (e instanceof BrokerUnavailableError) {
      // The intent stays ready; the next pass submits it again with the same key.
      ctx.logger.warn({ intentId }, 'broker unavailable; will retry');
      markUnavailable(ctx.health, e);
      return false;
    }
    throw e;
  }
}

/**
 * A safety close (N306): a closing order for what a cycle still holds, after a
 * failed multi-leg plan (§6.7), at session end (N256) or when the strategy
 * trailing stop fires (N291). Each carries its reason in words.
 */
async function placeFlatten(
  tx: Transaction,
  ctx: PassContext,
  c: ActiveCycle,
  instrumentId: string,
  quantity: Decimal,
  quoteFor: (id: string) => Promise<Quote | undefined>,
  closeReason: string,
): Promise<string | undefined> {
  const { work, now } = ctx;
  if (work.instruments.get(instrumentId)?.assetClass === 'option') {
    // A contract closes as a limit, never at market (§§7.1, 8.3, ADR 0123).
    const octx = optionContext(tx, ctx);
    return octx
      ? placeOptionFlatten(octx, { cycle: c, instrumentId, quantity, closeReason })
      : undefined;
  }
  // Phase O3: shares that cover a short call close once the call is bought back.
  if (
    quantity.gt(0) &&
    sharesCoverShortCall(c.positions, (id) => work.instruments.get(id)?.option, instrumentId)
  ) {
    const st = optionsState(work);
    if (!st.shareCloses?.[c.id]) st.shareCloses = { ...st.shareCloses, [c.id]: closeReason };
    return undefined;
  }
  const quote = await quoteFor(instrumentId);
  if (!quote) return undefined;
  const accountId = c.legs.find((l) => l.instrumentId === instrumentId)
    ? (work.definition.entry.orders.find((o) => o.instrumentId === instrumentId)?.accountId ??
      work.accounts[0])
    : work.accounts[0];
  if (!accountId) return undefined;
  const legId = `flatten-${instrumentId}`;
  // N944: a close that ended unfilled (a 3:59 PM order the close cut off) is
  // followed by a new try; while one is working the same key comes back.
  const attempt =
    c.legs.filter(
      (l) =>
        l.phase === 'flatten' && l.instrumentId === instrumentId && isTerminalOrderState(l.state),
    ).length + 1;
  if (attempt > FLATTEN_TRIES) return undefined;
  const key = idempotencyKey({
    runtimeId: work.id,
    cycleId: c.id,
    phase: 'flatten',
    legId,
    attempt,
  });
  const direction = quantity.gt(0) ? 'sell' : 'buy';
  const side = quantity.gt(0) ? 'sell' : 'buy_to_cover';
  const risk = checkPreTradeRisk({
    risk: {},
    closing: true,
    quantity: quantity.abs(),
    referencePrice: quote.last,
    activeOrders: 0,
    grossExposure: ZERO,
    equity: ZERO,
    dailyLossHit: false,
    drawdownHit: false,
    openPositions: 0,
    instrumentHeld: true,
  });
  const recorded = await recordOrderIntent(tx, work.userId, {
    runtimeId: work.id,
    strategyId: work.strategyId,
    versionId: work.versionId,
    cycleId: c.id,
    phase: 'flatten' as PhaseName,
    plannedOrderId: undefined,
    attempt,
    legLabel: `Close ${quote.symbol}`,
    triggerEventId: undefined,
    scheduledActionId: undefined,
    eligibleAt: now.toISOString(),
    accountId,
    instrumentId,
    side,
    direction,
    quantity: quantity.abs().toString(),
    orderType: 'market',
    limitPrice: undefined,
    stopPrice: undefined,
    timeInForce: 'day',
    extendedHours: false,
    referencePrice: quote.last.toString(),
    pricedByFeedId: quote.feedId,
    risk,
    idempotencyKey: key,
    source: 'system',
    closeReason,
  });
  if (!recorded.created || recorded.state !== 'ready') return undefined;
  await submit(tx, ctx, recorded.intentId, {
    clientOrderId: key,
    accountId,
    instrumentId,
    symbol: quote.symbol,
    direction,
    short: false,
    quantity: quantity.abs().toString(),
    orderType: 'market',
    timeInForce: 'day',
    extendedHours: false,
  });
  return quote.symbol;
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

export interface RuntimeLoop {
  stop(): Promise<void>;
}

/** A pass this long is logged. */
const SLOW_PASS_MS = 5_000;

/** Leases due runtimes and runs a pass over each, every `pollMs`. */
export function startRuntimeLoop(
  options: RuntimeWorkerOptions & {
    pollMs: number;
    batch?: number;
    /** N958 (ADR 0241): the worker passes paper runs; the live service passes live ones. */
    mode?: 'paper' | 'live';
  },
): RuntimeLoop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> | undefined;
  const tick = async () => {
    const claimed = await claimRuntimes(options.db, options.workerId, {
      leaseSeconds: options.leaseSeconds ?? 60,
      limit: options.batch ?? 10,
      mode: options.mode ?? 'paper',
    });
    for (const { runtimeId, userId } of claimed) {
      if (stopped) return;
      const started = Date.now();
      try {
        await runRuntimePass(options, runtimeId, userId);
      } catch (error) {
        options.logger.error({ err: error, runtimeId }, 'runtime pass failed');
      }
      // Passes run one after another, so a slow one holds every other runtime
      // back: logged so a stall shows up next to the prices it aged.
      const ms = Date.now() - started;
      if (ms >= SLOW_PASS_MS)
        options.logger.warn(
          { event: 'runtime.slow_pass', runtimeId, ms, claimed: claimed.length },
          'slow runtime pass',
        );
    }
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      current = setupRuns
        .time('railway.runtimes', tick)
        .catch((error: unknown) => options.logger.error({ err: error }, 'runtime loop failed'))

        .finally(schedule);
    }, options.pollMs);
  };
  schedule();
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
