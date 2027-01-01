import { strategyInstruments, type InstrumentRef } from '@tm/backtest';
import {
  effectivePrice,
  listMembers,
  activeFromFor,
  legTimeoutStart,
  UNCOUNTED_RISK_CODES,
  decisionStates,
  QUOTE_QUALITY_CODES,
  newRuntimeTriggerState,
  machineCarrier,
  volTargetCarrier,
  volTargetInstruments,
  type VolTargetDefinition,
  machineInstruments,
  parseAnyDefinition,
  type MachineDefinition,
  transitionOrder,
  type CycleState,
  type CycleStatus,
  type LegRecord,
  type OrderState,
  type PhaseName,
  type RuntimeTriggerState,
  type StrategyDefinition,
  type StrategyTrailState,
  liveTradingEnabled,
  type ProcessTrack,
  type TriggerState,
  bindCapital,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, desc, eq, gt, gte, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { runtimeAccountHalt } from './account-risk';
import { accountEntryHold, HELD_AT_SEND, type EntryHold } from './alert-rules';
import { recordAudit } from './audit';
import { pilotOf } from './live-gate';
import { fillFeeWithBrokerFees } from './broker-fees';
import type { Database, Transaction } from './client';
import { inUnbookedBatch } from './open-batch';
import { announceOrderChange, OrderError } from './orders';
import { bindDefinitionToAccount } from './strategy-accounts';
import {
  brokerOrders,
  brokerSyncs,
  executionControls,
  executionIncidents,
  fills,
  instruments,
  orderEvents,
  orderIntents,
  scheduledActions,
  strategies,
  strategyCycles,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
  triggerEvents,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * Durable state of paper runtimes (Design v1.0 §6.5–6.9, §8.1, §13.3; ADR 0012).
 *
 * A worker leases a runtime with `claimRuntimes`, then reads everything it
 * needs with `loadRuntimeWork` and writes its decisions back inside the
 * runtime's tenant. Every decision is rebuilt from these records on each pass,
 * so a restarted worker carries on where the last one stopped.
 */

/**
 * Capital a run starts with when Start names none (N400): sizing, buying power and the
 * strategy's equity limits read the run's own `startingCapital` (ADR 0012, ADR 0125).
 */
export const DEFAULT_STARTING_CAPITAL = '10000';
/** Largest starting capital a run can choose (N400). */
export const MAX_STARTING_CAPITAL = '100000000';

/**
 * The starting capital a run gets: the one asked for, else the default (N400). Anything
 * that is not a dollar amount from $100 to `MAX_STARTING_CAPITAL` is refused.
 */
export function startingCapitalOf(requested: string | undefined): string {
  if (requested === undefined) return DEFAULT_STARTING_CAPITAL;
  const v = requested.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(v) || Number(v) < 100 || Number(v) > Number(MAX_STARTING_CAPITAL))
    throw new RangeError('Starting capital must be a dollar amount from $100 to $100,000,000');
  return new Decimal(v).toFixed();
}

export interface RuntimeState {
  trigger: RuntimeTriggerState;
  /** End of the newest bar evaluated, epoch ms; conditions run once per new bar. */
  lastDataTime?: number | undefined;
  /** New York date and equity at its first pass, for the daily loss limit. */
  day?: { date: string; startEquity: string } | undefined;
  peakEquity?: string | undefined;
  /** The strategy trailing stop's best and invested amount while holding (N290, ADR 0099). */
  strategyTrail?: StrategyTrailState | undefined;
  /**
   * N671: when a person unpaused the run, epoch ms. Decision moments at or
   * before it fell inside the pause: the engines mark them decided without
   * acting (skipped, not queued), then clear it.
   */
  skipThrough?: number | undefined;
  /** N671: the first pass after an unpause sends no leg that was due before it. */
  dropDueLegs?: boolean | undefined;
  /** Since when the broker has not answered, epoch ms (§8.6 automatic pause). */
  brokerDownSince?: number | undefined;
  /** Since when a price used by the rules has been stale or missing, epoch ms. */
  staleSince?: number | undefined;
  /** Each watched instrument's own stale-or-missing start, epoch ms (N276); one quiet stock no longer adds to another's. */
  staleSinceBy?: Record<string, number> | undefined;
  /** When this runtime's open price incident began, on its own clock, epoch ms (N328). */
  feedIncidentAt?: number | undefined;
  /** Since when every watched price has been current again, epoch ms; the incident closes after 30 s (N328). */
  feedClearSince?: number | undefined;
  /** Since when the broker has kept answering "too many requests", epoch ms (N282). */
  throttledSince?: number | undefined;
  /** A pause for a passing outage, which lifts itself once the cause clears (N283). */
  autoPause?:
    | {
        kind:
          | 'broker_disconnected'
          | 'broker_throttled'
          | 'feed_loss'
          | 'reconciliation_mismatch'
          | 'repeated_rejects';
        reason: string;
        at: number;
        healthySince?: number | undefined;
        gaveUp?: boolean | undefined;
      }
    | undefined;
  /** Automatic resumes on one New York day (N283). */
  autoResumes?: { day: string; count: number } | undefined;
  /** The pause reason last looked up for an automatic resume, so it is looked up once (N301). */
  pauseChecked?: string | undefined;
  /** Automatic retries after repeated rejects since an order last filled (N301). */
  rejectRetries?: number | undefined;
  /** State-machine runs only (brief v1.4 §2, §2.9; ADR 0124 P3a). */
  machine?: MachineRunState | undefined;
  /** Vol-target runs only (N994). */
  volTarget?: VolTargetRunState | undefined;
  /** Wheel runs only (Wheel brief v0.5 §5, N404, ADR 0126). */
  wheel?: WheelRunState | undefined;
  /** Options process runs (ADR 0127, P2; N420): each unit's track through the blocks. */
  process?: ProcessRunState | undefined;
  /** The calendar period last evaluated on a non-daily schedule, e.g. "2026-03" (v1.2 item 4). */
  lastSchedulePeriod?: string | undefined;
  /** The period Check Exit last evaluated (ADR 0073), as `lastSchedulePeriod` is for Entry. */
  lastExitSchedulePeriod?: string | undefined;
  /** Entry trigger state of each further entry group, by group id (v1.2 item 8). */
  groupTriggers?: Record<string, RuntimeTriggerState> | undefined;
  /**
   * Options runs only (options brief v0.2 §§6.2, 7.1; ADR 0123): when each
   * options order was sent and re-priced, and the contract an entry decided
   * while the market was closed picked, by leg key, to compare at release.
   */
  options?:
    | {
        orders?:
          | Record<
              string,
              {
                sentAt: number;
                repricedAt?: number | undefined;
                /** N648: a single sold block's walk: the steps taken so far. */
                walked?: number | undefined;
              }
            >
          | undefined;
        picks?:
          | Record<string, { contract: string; words: string; at: string; listVersion: string }>
          | undefined;
        /** The underlying's last price seen on each held contract's expiry day, after 15:00. */
        expiryMarks?: Record<string, string> | undefined;
        /**
         * Phase O2: each options combo placed, by its own client order id: its
         * legs, net limit and sets, and when it was sent and re-priced.
         */
        combos?: Record<string, OptionComboRecord> | undefined;
        /**
         * Phase O2: cycles whose combo close was refused or timed out, by
         * `cycleId|underlyingId`, now closing leg by leg with short legs first,
         * with the reason in words.
         */
        legByLeg?: Record<string, string> | undefined;
        /**
         * N668: the last options exit check stored on the cycle, by block and
         * unit: when, and its result. A check is stored when it fires, when its
         * result changes, or 15 minutes after the last one.
         */
        exitChecks?: Record<string, { at: number; result: string }> | undefined;
        /**
         * N714: the delta exit's last read of a set's (or contract's) sold legs,
         * by block and unit: when (ms), and each leg's delta and its source.
         * Read at most once a minute; the passes between use it.
         */
        legDeltas?:
          | Record<
              string,
              {
                at: number;
                read: {
                  symbol: string;
                  words: string;
                  delta?: number | undefined;
                  source?: 'broker' | 'app' | undefined;
                  missing?: string | undefined;
                }[];
              }
            >
          | undefined;
        /** Phase O2 (§7.5): the New York date each underlying's dividends were last read. */
        dividendsReadOn?: Record<string, string> | undefined;
        /** Phase O2: safety closes waiting for a short leg to be bought back first, by cycle. */
        pendingCloses?: Record<string, string> | undefined;
        /**
         * Phase O3: a covered call's shares waiting to close until the call is
         * bought back, by cycle (the close's reason in words).
         */
        shareCloses?: Record<string, string> | undefined;
        /**
         * Phase O3: a roll in progress, by cycle: closing the contracts held,
         * then opening the Entry's options legs again (`no` counts the rolls).
         */
        rolls?:
          | Record<string, { stage: 'closing' | 'opening'; no: number; days: number; at: string }>
          | undefined;
        /** Phase O3: how many rolls each open cycle has finished. */
        rollsDone?: Record<string, number> | undefined;
        /**
         * Phase O2 (§8.3): an assignment the app inferred, by cycle: the contract,
         * how many, when, in words, and the next morning's check against the
         * broker's activity record.
         */
        assigned?:
          | Record<
              string,
              {
                symbol: string;
                quantity: string;
                at: string;
                detail: string;
                confirmedAt?: string | undefined;
                unconfirmed?: string | undefined;
                /** A Wheel's: still missing after the next full session (O275). */
                superseded?: string | undefined;
                /** A Wheel's: when the broker's record was last looked for. */
                checkedAt?: string | undefined;
              }
            >
          | undefined;
      }
    | undefined;
}

/**
 * A Wheel run's state between passes (N404, ADR 0126): the New York day it
 * last decided, how many sales it has placed (each sale's attempt number), and
 * the last decision's facts and Why lines for the run view.
 */
export interface WheelRunState {
  decidedOn?: string | undefined;
  /**
   * N480: the decision on `day` was refused for quote quality and is tried
   * again from `at` (ISO), the next 30-minute bar up to 12:00 ET.
   */
  retry?:
    | {
        day: string;
        at: string;
        /** N510: when this day's first read wide across the whole strike band was (ISO). */
        wide?: string | undefined;
        /** N506: how many times this day's decision was deferred for the options budget. */
        deferrals?: number | undefined;
      }
    | undefined;
  /** N510: the New York days this run sat out as too wide to trade (structural). */
  sitOuts?: string[] | undefined;
  /** N566: the New York days a block's IV percentile gate sat out. */
  ivSitOuts?: string[] | undefined;
  /**
   * N717 (R-a): the New York day units rolled out and the blocks they rolled
   * from, so a gate that refuses the replacement says it followed the roll.
   */
  rolled?: { day: string; blocks: string[] } | undefined;
  /** N613: the last New York day the run sold, so sit-out days count from it. */
  soldOn?: string | undefined;
  sales?: number | undefined;
  last?:
    | {
        day: string;
        at: string;
        facts: string;
        calls: number;
        puts: number;
        /** Contracts a process's Buy blocks bought (N421). */
        buys?: number | undefined;
        why: string[];
        /** N512: what each order or outcome of the decision ended in, from its rows. */
        outcome?: string[] | undefined;
      }
    | undefined;
}

/** An options process run's units (ADR 0127, C1-A): one track each. */
export interface ProcessRunState {
  tracks: ProcessTrack[];
  /** Set once every unit has reached End and the run stopped itself (C2). */
  endedReason?: string | undefined;
  /** N734: the Entry trigger of a process whose units wait for the Entry conditions. */
  entryTrigger?: TriggerState | undefined;
  /** N734: the newest Entry check made while a unit waited, with what each condition read. */
  entryCheck?:
    { day: string; at: string; truth: boolean | null; fired: boolean; lines: string[] } | undefined;
  /** N734: the last decision day counted toward the Entry cooldown while no unit waited. */
  entryTickedOn?: string | undefined;
}

/**
 * A state-machine run's state between passes (ADR 0124 P3a). The path is the
 * start and the switches, from which current, prior and the day counts are
 * derived (never a stored counter); the transitions themselves are rows of
 * `strategy_transition`.
 */
/** A vol-target decision as a run keeps it (N994): decimals as strings. */
export interface VolTargetDecisionRecord {
  /** The decision close (New York date). */
  on: string;
  /** Whether the cadence decides on this close. */
  decisionDay: boolean;
  /** Annualised realized volatility as a fraction (0.156 is 15.6%); null when unreadable. */
  vol: string | null;
  leverage: string | null;
  base: string | null;
  leveraged: string | null;
  cash: string | null;
  /** The one plain line (brief, "UX first"). */
  line: string;
}

/** A vol-target run's state (N994). */
export interface VolTargetRunState {
  /** The newest close decided (New York date). */
  lastDecidedOn?: string | undefined;
  /** The newest close's reading, decision day or not, for the status line. */
  latest?: VolTargetDecisionRecord | undefined;
  /** The newest decision close's reading: the blend the run holds toward. */
  held?: VolTargetDecisionRecord | undefined;
  /** The day the run's first rebalance was decided (Start). */
  startedOn?: string | undefined;
  /** The rebalance in progress: its cycle, decision close and which legs went out. */
  active?:
    | {
        cycleId: string;
        seq: number;
        decidedOn: string;
        sellsPlaced: boolean;
        buysPlaced: boolean;
        targets: { instrumentId: string; weightPct: string }[];
      }
    | undefined;
  /** Rebalances decided so far (the cycle sequence of the next one). */
  nextSeq: number;
  /** What the newest decision close did, in words. */
  lastOutcome?: { on: string; text: string } | undefined;
}

export interface MachineRunState {
  /** The fallback state and the first loaded bar's date: where the replay began (§2.9). */
  start: { stateId: string; on: string };
  /** Every switch of the path, oldest first, the replayed ones included. */
  switches: { on: string; fromStateId: string; toStateId: string }[];
  /**
   * The newest switch with its deciding row and checks (N523, ADR 0147), so
   * the Start transition can record how the replay entered its state. Only
   * the newest is kept; older switches keep just their path entry.
   */
  entered?: MachineEnteredSwitch | undefined;
  /** The session date of the newest close decided. */
  lastDecidedOn?: string | undefined;
  /**
   * What Start would do, from the replay and the latest prices (§2.9), shown
   * before the person confirms; replaced on each new close until then.
   */
  proposal?: MachineStartProposal | undefined;
  /** When the person confirmed Start, epoch ms; no order goes out before. */
  confirmedAt?: number | undefined;
  /** The session date the Start rebalance was decided on, once it was. */
  startedOn?: string | undefined;
  /** The transition being completed (§2.4), if any. */
  active?: MachineActiveTransition | undefined;
  /** The next transition's number. */
  nextSeq: number;
}

export interface MachineCloseDecision {
  on: string;
  /** The state held coming into the close. */
  fromStateId: string;
  /** The state after it. */
  stateId: string;
  kind: 'switch' | 'stay';
  /** For a stay: a stay row won, the winning row names the state held, a row was unknown, or none was true. */
  reason?: 'row' | 'same_state' | 'unknown' | 'no_row' | undefined;
  /** The row that decided; null when no row was true. */
  rowId: string | null;
  /**
   * The rows tested from the top, then (`ref: true`) each row a tested row's
   * rule refers to that was not itself tested, read at the same close (N654).
   */
  rows: { rowId: string; truth: boolean | null; why: unknown[]; ref?: true }[];
  /** Where the values came from, kept at decision time (N652); null for closes kept before. */
  provenance?: CloseProvenance | null | undefined;
}

/**
 * A close reading's source (N652, ADR 0176): when the worker decided the close
 * and, for each bar series the rows read, the feed that gave it and the last
 * bar read. Kept with the reading, never looked up again.
 */
export interface CloseProvenance {
  /** When the worker decided the close (UTC ISO). */
  decidedAt: string;
  series: CloseSeriesSource[];
}

export interface CloseSeriesSource {
  instrumentId: string;
  symbol: string;
  interval: string;
  adjustment: string;
  session: string;
  /** The feed's name and provider; `dataFeed` is the provider's own feed, e.g. Alpaca's `sip`. */
  feed: { name: string; provider: string; dataFeed?: string | undefined } | null;
  /** The newest bar read for the close; null when the series had none. */
  bar: { start: string; end: string } | null;
}

export interface MachineEnteredSwitch {
  on: string;
  fromStateId: string;
  toStateId: string;
  rowId: string;
  why: unknown[];
}

export interface MachineStartProposal {
  /** The newest close replayed. */
  through: string;
  stateId: string;
  /** The day it entered that state, by the replay. */
  since: string;
  /** Switches the replay made. */
  switches: number;
  /** The orders Start would place now, at the latest prices. */
  legs: { instrumentId: string; symbol: string; side: 'buy' | 'sell'; quantity: string }[];
  equity: string;
}

export interface MachineActiveTransition {
  transitionId: string;
  seq: number;
  cycleId: string;
  toStateId: string;
  decidedOn: string;
  /** Rounds started; each sells first, then buys from the cash left (§2.3). */
  round: number;
  /** The session date the current round started on. */
  roundOn: string;
  /** This round's sells, then its buys, have been placed (or had nothing to place). */
  sellsPlaced: boolean;
  buysPlaced: boolean;
  /**
   * N647: the round whose unfinished end has been reported (the "rebalance
   * unfinished" rule was judged set for it). Unset on runs from before N647.
   */
  unfinishedRound?: number | undefined;
}

/** One options combo order a run placed (ADR 0123 Phase O2). */
export interface OptionComboRecord {
  cycleId: string;
  underlyingId: string;
  phase: 'entry' | 'exit';
  legs: {
    intentId: string;
    instrumentId: string;
    symbol: string;
    sign: 1 | -1;
    ratio: number;
    /** N507: a protective wing, re-priced on any spread like a close. */
    wing?: true | undefined;
  }[];
  sets: string;
  /** Net per share of one set: positive a debit, negative a credit. */
  netLimit: string;
  /** N507: a credit set's floor, credit per share: its one re-price never goes under it. */
  floor?: string | undefined;
  timeInForce: 'day' | 'gtc';
  sentAt?: number | undefined;
  /** When the broker refused it outright: nothing was placed. */
  refusedAt?: number | undefined;
  repricedAt?: number | undefined;
  /**
   * N574: a sold set's walk to its floor: the net it was sent at and the steps
   * taken so far. `repricedAt` is the last step's time.
   */
  walk?: { from: string; steps: number } | undefined;
  /**
   * A process's sold set (SS2, O292): a close that fails falls back to the
   * process's own leg-by-leg close of that unit's set, never the whole
   * underlying's.
   */
  process?: true | undefined;
}

export interface WorkingOrder {
  intent: typeof orderIntents.$inferSelect;
  state: OrderState;
  brokerOrderId: string | null;
  cancelRequested: boolean;
  symbol: string;
  /** Quantity filled so far. */
  filledQuantity: string;
  /** When the app sent it to the broker (N475), or null while it hasn't. */
  submittedAt?: Date | null | undefined;
  /** The broker's own acceptance time, once the app has heard it (N475). */
  acknowledgedAt?: Date | null | undefined;
}

export const WORKING_STATES = ['ready', 'submitted', 'acknowledged', 'partially_filled'] as const;

// ---------------------------------------------------------------------------
// Start, stop, kill switch
// ---------------------------------------------------------------------------

/**
 * A new run: one strategy, pinned to one version, trading on one account (N308). Every
 * order of the run goes to `accountId`, whatever account the strategy's legs name.
 */
export async function createRuntime(
  tx: Transaction,
  userId: string,
  strategyId: string,
  versionId: string,
  accountId: string,
  mode: 'paper' | 'live' = 'paper',
  /** The version has an options leg (ADR 0123). */
  tradesOptions = false,
  /** The capital the run sizes and limits against (N400). */
  startingCapital: string = DEFAULT_STARTING_CAPITAL,
  /** N772: when the run stops itself. */
  limits: { runUntil: Date | null; stopAfterFirstCycle: boolean } = {
    runUntil: null,
    stopAfterFirstCycle: false,
  },
  /** N958 (ADR 0241): a live run whose orders go to the simulator, not the broker. */
  dryRun = false,
): Promise<string> {
  const state: RuntimeState = { trigger: newRuntimeTriggerState() };
  const [row] = await tx
    .insert(strategyRuntimes)
    .values({
      userId,
      strategyId,
      versionId,
      accountId,
      mode,
      dryRun: mode === 'live' && dryRun,
      startedBy: userId,
      state,
      ...(tradesOptions ? { tradesOptions } : {}),
      startingCapital,
      runUntil: limits.runUntil,
      stopAfterFirstCycle: limits.stopAfterFirstCycle,
    })
    .returning({ id: strategyRuntimes.id });
  if (!row) throw new Error('Failed to create the runtime');
  return row.id;
}

/**
 * Stops a strategy's runs: no new orders. Working orders and positions stay
 * as they are (§8.1); scheduled legs that were not yet placed are dropped.
 * With `runtimeId`, only that run stops; the strategy's runs on other accounts
 * carry on (N308). Returns the runs it stopped.
 */
export async function stopRuntime(
  tx: Transaction,
  userId: string,
  strategyId: string,
  runtimeId?: string,
): Promise<string[]> {
  const rows = await tx
    .update(strategyRuntimes)
    .set({
      status: 'stopped',
      stoppedAt: new Date(),
      stoppedBy: userId,
      // N671: Stop stays available while paused by hand; the stopped run keeps no pause.
      pausedBy: null,
      pausedAt: null,
      rowVersion: sql`${strategyRuntimes.rowVersion} + 1`,
    })
    .where(
      and(
        eq(strategyRuntimes.strategyId, strategyId),
        ...(runtimeId ? [eq(strategyRuntimes.id, runtimeId)] : []),
        sql`${strategyRuntimes.status} <> 'stopped'`,
      ),
    )
    .returning({ id: strategyRuntimes.id });
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return [];
  await tx
    .update(scheduledActions)
    .set({ status: 'canceled', doneAt: new Date() })
    .where(and(inArray(scheduledActions.runtimeId, ids), eq(scheduledActions.status, 'pending')));
  return ids;
}

export async function isHalted(tx: Transaction, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ haltedAt: executionControls.haltedAt })
    .from(executionControls)
    .where(eq(executionControls.userId, userId));
  return Boolean(row?.haltedAt);
}

/**
 * The kill switch (§8.1). Engaging it pauses every running runtime of the
 * user, so no new orders go out; it cancels nothing by itself. Releasing it
 * resumes nothing: each strategy is resumed on purpose.
 */
export async function setKillSwitch(
  tx: Transaction,
  userId: string,
  engaged: boolean,
  reason?: string,
): Promise<{ paused: number }> {
  const now = new Date();
  await tx
    .insert(executionControls)
    .values({
      userId,
      haltedAt: engaged ? now : null,
      haltedBy: engaged ? userId : null,
      reason: engaged ? (reason ?? null) : null,
    })
    .onConflictDoUpdate({
      target: executionControls.userId,
      set: {
        haltedAt: engaged ? now : null,
        haltedBy: engaged ? userId : null,
        reason: engaged ? (reason ?? null) : null,
      },
    });
  let paused = 0;
  if (engaged) {
    const rows = await tx
      .update(strategyRuntimes)
      .set({ status: 'paused', pauseReason: 'Kill switch engaged' })
      .where(eq(strategyRuntimes.status, 'running'))
      .returning({ id: strategyRuntimes.id });
    paused = rows.length;
  }
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: engaged ? 'execution.kill_switch_engaged' : 'execution.kill_switch_released',
    resourceType: 'execution_control',
    resourceId: userId,
    context: { pausedRuntimes: paused, ...(reason ? { reason } : {}) },
  });
  return { paused };
}

export async function pauseRuntime(
  tx: Transaction,
  runtimeId: string,
  reason: string,
): Promise<void> {
  await tx
    .update(strategyRuntimes)
    .set({ status: 'paused', pauseReason: reason.slice(0, 500) })
    .where(and(eq(strategyRuntimes.id, runtimeId), eq(strategyRuntimes.status, 'running')));
}

/** The reason a runtime was paused, or null. */
export async function runtimePauseReason(
  tx: Transaction,
  runtimeId: string,
): Promise<string | null> {
  const [row] = await tx
    .select({ reason: strategyRuntimes.pauseReason })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId));
  return row?.reason ?? null;
}

/**
 * Whether an incident that needs a person is open on the runtime or its
 * accounts: a reconciliation mismatch or repeated rejects (N283).
 */
export async function hasBlockingIncident(
  tx: Transaction,
  runtimeId: string,
  accountIds: readonly string[],
  options: { exceptOwnRejects?: boolean } = {},
): Promise<boolean> {
  const rows = await tx
    .select({ id: executionIncidents.id })
    .from(executionIncidents)
    .where(
      and(
        isNull(executionIncidents.resolvedAt),
        inArray(executionIncidents.kind, ['reconciliation_mismatch', 'repeated_rejects']),
        // A runtime waiting to retry after its own repeated rejects (N301) is
        // not blocked by that incident; it resolves it when it resumes.
        options.exceptOwnRejects
          ? sql`not (${executionIncidents.kind} = 'repeated_rejects' and ${executionIncidents.runtimeId} = ${runtimeId})`
          : undefined,
        accountIds.length > 0
          ? or(
              eq(executionIncidents.runtimeId, runtimeId),
              inArray(executionIncidents.accountId, [...accountIds]),
            )
          : eq(executionIncidents.runtimeId, runtimeId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * The incident that paused a runtime with this reason, when it is a kind that
 * can resume on its own (N301): a reconciliation mismatch on the runtime or its
 * accounts, or the runtime's repeated rejects. The latest such incident wins.
 */
export async function pauseIncident(
  tx: Transaction,
  runtimeId: string,
  accountIds: readonly string[],
  reason: string,
): Promise<{ kind: 'reconciliation_mismatch' | 'repeated_rejects' } | undefined> {
  const [row] = await tx
    .select({ kind: executionIncidents.kind })
    .from(executionIncidents)
    .where(
      and(
        inArray(executionIncidents.kind, ['reconciliation_mismatch', 'repeated_rejects']),
        eq(executionIncidents.summary, reason),
        accountIds.length > 0
          ? or(
              eq(executionIncidents.runtimeId, runtimeId),
              inArray(executionIncidents.accountId, [...accountIds]),
            )
          : eq(executionIncidents.runtimeId, runtimeId),
      ),
    )
    .orderBy(desc(executionIncidents.openedAt))
    .limit(1);
  if (!row) return undefined;
  return { kind: row.kind as 'reconciliation_mismatch' | 'repeated_rejects' };
}

/** Whether any order the runtime placed after `since` has filled, even in part (N301). */
export async function filledSince(
  tx: Transaction,
  runtimeId: string,
  since: Date,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: orderIntents.id })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        eq(orderIntents.runtimeId, runtimeId),
        gt(orderIntents.createdAt, since),
        gt(brokerOrders.filledQuantity, '0'),
      ),
    )
    .limit(1);
  return !!row;
}

/** Paper or live: the run's own mode, set from its account at start (ADR 0109). */
export async function runtimeMode(
  tx: Transaction,
  runtimeId: string,
): Promise<'paper' | 'live' | undefined> {
  const [row] = await tx
    .select({ mode: strategyRuntimes.mode })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId));
  return row?.mode;
}

/** N958 (ADR 0241): whether the run sends real orders: live and past its dry run. */
export async function runtimeSendsLive(tx: Transaction, runtimeId: string): Promise<boolean> {
  const [row] = await tx
    .select({ mode: strategyRuntimes.mode, dryRun: strategyRuntimes.dryRun })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId));
  return row?.mode === 'live' && !row.dryRun;
}

/**
 * Resumes a paused runtime, unless the kill switch is still engaged. A pause a
 * person made by hand (N671) lifts only when `byPerson` is set: the worker's
 * automatic resumes never touch it. Lifting a hand pause records the moment so
 * the run's next pass skips every decision moment that fell inside the pause
 * (`RuntimeState.skipThrough`): no catch-up orders.
 */
export async function resumeRuntime(
  tx: Transaction,
  userId: string,
  runtimeId: string,
  options: { byPerson?: boolean; now?: Date } = {},
): Promise<boolean> {
  if (await isHalted(tx, userId)) return false;
  // A run on a halted account stays paused until the halt ends (ADR 0107).
  if (await runtimeAccountHalt(tx, runtimeId)) return false;
  // A live run resumes only while the server's live-trading flag is on (ADR 0109).
  if (!liveTradingEnabled() && (await runtimeSendsLive(tx, runtimeId))) return false;
  const now = options.now ?? new Date();
  const rows = await tx
    .update(strategyRuntimes)
    .set({
      status: 'running',
      pauseReason: null,
      resumedAt: now,
      pausedBy: null,
      pausedAt: null,
      // N671: only a hand pause leaves decision moments undecided; mark them skipped.
      state: sql`case when ${strategyRuntimes.pausedBy} is null then ${strategyRuntimes.state}
        else ${strategyRuntimes.state} || jsonb_build_object('skipThrough', ${now.getTime()}::bigint, 'dropDueLegs', true) end`,
    })
    .where(
      and(
        eq(strategyRuntimes.id, runtimeId),
        eq(strategyRuntimes.status, 'paused'),
        options.byPerson ? undefined : isNull(strategyRuntimes.pausedBy),
      ),
    )
    .returning({ id: strategyRuntimes.id });
  return rows.length > 0;
}

/**
 * A person's Pause (N671, ADR 0185): the run stops generating orders of any
 * kind and makes no decisions until a person unpauses it; it never resumes on
 * its own. Its queued legs (market-closed queue) are dropped here; its working
 * orders are canceled by the caller. Positions are not touched. A run the app
 * paused can be paused by hand too, which ends its automatic resume.
 */
export async function pauseRuntimeByHand(
  tx: Transaction,
  userId: string,
  runtimeId: string,
): Promise<boolean> {
  const now = new Date();
  const rows = await tx
    .update(strategyRuntimes)
    .set({
      status: 'paused',
      pauseReason: 'Paused by you',
      pausedBy: userId,
      pausedAt: now,
      // An automatic pause it replaces no longer resumes on its own.
      state: sql`${strategyRuntimes.state} - 'autoPause' - 'skipThrough' - 'dropDueLegs'`,
    })
    .where(
      and(
        eq(strategyRuntimes.id, runtimeId),
        inArray(strategyRuntimes.status, ['running', 'paused']),
        isNull(strategyRuntimes.pausedBy),
      ),
    )
    .returning({ id: strategyRuntimes.id });
  if (rows.length === 0) return false;
  await tx
    .update(scheduledActions)
    .set({ status: 'canceled', doneAt: now })
    .where(and(eq(scheduledActions.runtimeId, runtimeId), eq(scheduledActions.status, 'pending')));
  return true;
}

// ---------------------------------------------------------------------------
// Leasing
// ---------------------------------------------------------------------------

export async function claimRuntimes(
  db: Database,
  workerId: string,
  options: {
    leaseSeconds: number;
    limit: number;
    /**
     * N958 (ADR 0241): the worker leases paper runs only; only the live
     * service leases live ones.
     */
    mode?: 'paper' | 'live' | undefined;
  },
): Promise<{ runtimeId: string; userId: string }[]> {
  const mode = options.mode ?? 'paper';
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_strategy_runtimes(${workerId}, ${options.leaseSeconds}, ${options.limit}, ${mode}::trading_mode)`,
  );
  return rows.map((r) => ({ runtimeId: r.claimed_id, userId: r.claimed_user }));
}

/**
 * Ends a pass early so the runtime is claimable again: at the next poll, or
 * after `afterMs` so passes over one runtime are spaced out (ADR 0087).
 */
export async function releaseRuntime(
  tx: Transaction,
  runtimeId: string,
  workerId: string,
  afterMs = 0,
) {
  await tx
    .update(strategyRuntimes)
    .set({
      leaseExpiresAt:
        afterMs > 0 ? sql`now() + make_interval(secs => ${afterMs / 1000})` : sql`now()`,
    })
    .where(and(eq(strategyRuntimes.id, runtimeId), eq(strategyRuntimes.leaseOwner, workerId)));
}

// ---------------------------------------------------------------------------
// Reading a runtime's state
// ---------------------------------------------------------------------------

export interface ActiveCycle {
  id: string;
  seq: number;
  cycle: CycleState;
  legs: LegRecord[];
  /** Signed quantity per instrument from this cycle's fills. */
  positions: Map<string, Decimal>;
  /** Cash flow from this cycle's fills: sales in, purchases and fees out. */
  cash: Decimal;
  /** Entry fills per instrument (quantity and cost before fees), for the average entry price. */
  entries: Map<string, { quantity: Decimal; cost: Decimal }>;
  entryTriggerEventId: string | null;
  exitTriggerEventId: string | null;
}

export interface RuntimeWork {
  id: string;
  userId: string;
  strategyId: string;
  strategyName: string;
  versionId: string;
  status: 'running' | 'paused' | 'stopped';
  /**
   * N671: a person paused it. No decision of any kind is made and nothing is
   * placed; only broker updates are read. Never resumes on its own.
   */
  pausedByHand?: boolean | undefined;
  /** Start or last resume; automatic pauses only look at what happened since. */
  activeSince: Date;
  state: RuntimeState;
  /**
   * The rules the run trades. A state-machine run (ADR 0124 P3a) gets the
   * carrier (`machineCarrier`: its execution and collar, no conditions or
   * legs) for the shared plumbing, and the machine in `machine`.
   */
  definition: StrategyDefinition;
  machine?: MachineDefinition | undefined;
  /** A vol-target run (N994): `definition` is then its carrier. */
  volTarget?: VolTargetDefinition | undefined;
  instruments: Map<string, InstrumentRef>;
  /** The run's own account (N308): every new order goes here, and only here. */
  accountId: string;
  /**
   * N958 (ADR 0241): a live run in its dry run. Every order goes to the app's
   * simulator, never to the broker.
   */
  dryRun: boolean;
  /** Accounts to read broker updates from: the run's account, and any older order's. */
  accounts: string[];
  /** The run's account's maximum total exposure, if it has one (ADR 0107). */
  accountMaxExposure: string | null;
  /** A live account's pilot caps while it is in pilot mode (ADR 0109). */
  accountPilot: { maxOrder: string; maxExposure: string } | null;
  /** An open Hard error holding the account's new entries (N606, ADR 0159). */
  entryHold?: EntryHold | null | undefined;
  halted: boolean;
  cycles: ActiveCycle[];
  nextSeq: number;
  /** The capital chosen at Start (N400); equity is this plus the book. */
  startingCapital: string;
  /** N772: when the run stops itself, and how many of its cycles have closed. */
  limits: { runUntil: Date | null; stopAfterFirstCycle: boolean };
  closedCycles: number;
  /** Every fill of the runtime, for equity and exposure. */
  book: {
    cash: Decimal;
    positions: Map<string, Decimal>;
    /**
     * The cost of each position held, by average cost (Wheel N404, ADR 0126):
     * what was paid for what is still held, before fees, without the
     * multiplier. Shares an assignment delivered carry the strike.
     */
    costs?: Map<string, Decimal> | undefined;
  };
  /** Orders of the runtime that are working or about to be. */
  working: WorkingOrder[];
}

const ZERO = new Decimal(0);

/** Reads a leased runtime. Returns undefined if this worker no longer holds the lease. */
export async function loadRuntimeWork(
  tx: Transaction,
  runtimeId: string,
  workerId: string,
): Promise<RuntimeWork | undefined> {
  const [rt] = await tx
    .select({
      runtime: strategyRuntimes,
      definition: strategyVersions.definition,
      strategyName: strategyLabelSql,
    })
    .from(strategyRuntimes)
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .leftJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(eq(strategyRuntimes.id, runtimeId))
    .for('update', { of: strategyRuntimes });
  if (!rt || rt.runtime.leaseOwner !== workerId) return undefined;
  const runAccount = rt.runtime.accountId;
  // A run with no account is a stopped one from before runs had accounts; nothing to do.
  if (!runAccount) return undefined;
  // Every leg trades on the run's account (N308); the stored rules are not changed.
  const stored = parseAnyDefinition(rt.definition);
  const machine = stored.form === 'state_machine' ? stored.definition : undefined;
  const volTarget = stored.form === 'vol_target' ? stored.definition : undefined;
  // "% of initial capital" legs trade as the dollars they come to at the capital
  // the run captured at Start (N534, ADR 0148); the stored rules are not changed.
  const definition = machine
    ? machineCarrier(machine)
    : volTarget
      ? volTargetCarrier(volTarget)
      : bindCapital(
          bindDefinitionToAccount(stored.definition as StrategyDefinition, runAccount),
          rt.runtime.startingCapital,
        );
  const raw = rt.runtime.state as Partial<RuntimeState>;
  const state: RuntimeState = { ...raw, trigger: raw.trigger ?? newRuntimeTriggerState() };

  // Legs, condition instruments, list-universe members and benchmarks (v1.2).
  const ids = new Set<string>(
    machine
      ? machineInstruments(machine)
      : volTarget
        ? volTargetInstruments(volTarget)
        : strategyInstruments(definition, listMembers(definition)),
  );
  const accounts = new Set<string>([runAccount]);
  const [accountLimits] = await tx
    .select({
      maxExposure: tradingAccounts.maxExposure,
      mode: tradingAccounts.mode,
      pilotMaxOrder: tradingAccounts.pilotMaxOrder,
      pilotMaxExposure: tradingAccounts.pilotMaxExposure,
      pilotEndedAt: tradingAccounts.pilotEndedAt,
    })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.id, runAccount));

  // Every order of the runtime, with fills.
  const orders = await tx
    .select({
      intent: orderIntents,
      state: brokerOrders.state,
      brokerOrderId: brokerOrders.brokerOrderId,
      filledQuantity: brokerOrders.filledQuantity,
      filledAt: brokerOrders.filledAt,
      cancelRequestedAt: brokerOrders.cancelRequestedAt,
      submittedAt: brokerOrders.submittedAt,
      acknowledgedAt: brokerOrders.acknowledgedAt,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(eq(orderIntents.runtimeId, runtimeId))
    .orderBy(asc(orderIntents.createdAt));
  for (const o of orders) {
    ids.add(o.intent.instrumentId);
    accounts.add(o.intent.accountId);
  }
  const fillRows = orders.length
    ? await tx
        .select({
          intentId: fills.intentId,
          quantity: fills.quantity,
          price: fills.price,
          fee: fillFeeWithBrokerFees,
          filledAt: fills.filledAt,
        })
        .from(fills)
        .where(
          inArray(
            fills.intentId,
            orders.map((o) => o.intent.id),
          ),
        )
    : [];

  const instrumentRows = ids.size
    ? await tx
        .select({
          id: instruments.id,
          symbol: instruments.symbol,
          assetClass: instruments.assetClass,
          lotSize: instruments.lotSize,
          shortable: instruments.shortable,
          multiplier: instruments.multiplier,
          underlyingId: instruments.underlyingId,
          optionRight: instruments.optionRight,
          strike: instruments.strike,
          expiry: instruments.expiry,
        })
        .from(instruments)
        .where(inArray(instruments.id, [...ids]))
    : [];
  const instrumentMap = new Map(
    instrumentRows.map((r) => [
      r.id,
      {
        symbol: r.symbol,
        assetClass: r.assetClass,
        lotSize: r.lotSize,
        ...(r.shortable !== null ? { shortable: r.shortable } : {}),
        // Only an option contract's multiplier is kept (ADR 0123); stocks and ETFs have 1.
        ...(new Decimal(r.multiplier).eq(1) ? {} : { multiplier: r.multiplier }),
        ...(r.assetClass === 'option' && r.underlyingId && r.optionRight && r.strike && r.expiry
          ? {
              option: {
                underlyingId: r.underlyingId,
                right: r.optionRight,
                strike: r.strike,
                expiry: r.expiry,
              },
            }
          : {}),
      },
    ]),
  );

  const intentById = new Map(orders.map((o) => [o.intent.id, o]));
  const book = {
    cash: ZERO,
    positions: new Map<string, Decimal>(),
    costs: new Map<string, Decimal>(),
  };
  const firstFill = new Map<string, number>();
  const cycleCash = new Map<string, Decimal>();
  const cyclePositions = new Map<string, Map<string, Decimal>>();
  const cycleEntries = new Map<string, Map<string, { quantity: Decimal; cost: Decimal }>>();
  for (const f of fillRows) {
    const o = intentById.get(f.intentId);
    if (!o) continue;
    const sign = o.intent.direction === 'buy' ? 1 : -1;
    const q = new Decimal(f.quantity);
    // Cash moves by quantity × price × multiplier (§5.7, ADR 0123); 1 for stocks and ETFs.
    const flow = effectivePrice(
      q.times(f.price),
      instrumentMap.get(o.intent.instrumentId)?.multiplier,
    )
      .times(-sign)
      .minus(f.fee);
    book.cash = book.cash.plus(flow);
    const id = o.intent.instrumentId;
    const held = book.positions.get(id) ?? ZERO;
    const signed = q.times(sign);
    const cost = book.costs.get(id) ?? ZERO;
    if (held.isZero() || held.isPositive() === signed.isPositive()) {
      book.costs.set(id, cost.plus(q.times(f.price)));
    } else if (signed.abs().lte(held.abs())) {
      // Closing part or all of it: what is left keeps its average cost.
      book.costs.set(id, cost.minus(cost.div(held.abs()).times(q)));
    } else {
      // Through zero: the new side's cost starts at this fill.
      book.costs.set(id, signed.abs().minus(held.abs()).times(f.price));
    }
    book.positions.set(id, held.plus(signed));
    const cid = o.intent.cycleId;
    cycleCash.set(cid, (cycleCash.get(cid) ?? ZERO).plus(flow));
    const cp = cyclePositions.get(cid) ?? new Map<string, Decimal>();
    cp.set(id, (cp.get(id) ?? ZERO).plus(q.times(sign)));
    cyclePositions.set(cid, cp);
    if (o.intent.phase === 'entry') {
      const ce = cycleEntries.get(cid) ?? new Map<string, { quantity: Decimal; cost: Decimal }>();
      const prev = ce.get(id) ?? { quantity: ZERO, cost: ZERO };
      ce.set(id, { quantity: prev.quantity.plus(q), cost: prev.cost.plus(q.times(f.price)) });
      cycleEntries.set(cid, ce);
    }
    const t = f.filledAt.getTime();
    firstFill.set(f.intentId, Math.min(firstFill.get(f.intentId) ?? t, t));
  }

  const cycleRows = await tx
    .select()
    .from(strategyCycles)
    .where(eq(strategyCycles.runtimeId, runtimeId))
    .orderBy(asc(strategyCycles.seq));
  const policy = definition.execution.marketHoursPolicy;
  const cycles: ActiveCycle[] = cycleRows
    .filter((c) => c.status !== 'closed' && c.status !== 'aborted')
    .map((c) => {
      const legs: LegRecord[] = orders
        .filter((o) => o.intent.cycleId === c.id)
        .map((o) => {
          const placedAt = o.intent.eligibleAt.getTime();
          return {
            legId:
              o.intent.phase === 'flatten'
                ? `flatten-${o.intent.instrumentId}`
                : (o.intent.plannedOrderId ?? o.intent.id),
            phase: o.intent.phase as LegRecord['phase'],
            attempt: o.intent.attempt,
            intentId: o.intent.id,
            instrumentId: o.intent.instrumentId,
            direction: o.intent.direction as LegRecord['direction'],
            state: o.state,
            quantity: new Decimal(o.intent.quantity),
            filled: new Decimal(o.filledQuantity),
            placedAt,
            activeFrom: activeFromFor(placedAt, policy) ?? placedAt,
            // N475: the leg timeout runs from the broker's acceptance (or the send), never the bell.
            timeoutFrom:
              o.brokerOrderId === null && o.submittedAt === null
                ? null
                : (legTimeoutStart(o) ?? null),
            orderType: o.intent.orderType,
            firstFillAt: firstFill.get(o.intent.id),
            filledAt: o.filledAt?.getTime(),
            cancelRequested: o.cancelRequestedAt !== null,
          };
        });
      return {
        id: c.id,
        seq: c.seq,
        cycle: { ...(c.state as Omit<CycleState, 'status'>), status: c.status },
        legs,
        positions: cyclePositions.get(c.id) ?? new Map(),
        cash: cycleCash.get(c.id) ?? ZERO,
        entries: cycleEntries.get(c.id) ?? new Map(),
        entryTriggerEventId: c.entryTriggerEventId,
        exitTriggerEventId: c.exitTriggerEventId,
      };
    });

  const working: WorkingOrder[] = orders
    .filter((o) => (WORKING_STATES as readonly string[]).includes(o.state))
    .map((o) => ({
      intent: o.intent,
      state: o.state,
      brokerOrderId: o.brokerOrderId,
      cancelRequested: o.cancelRequestedAt !== null,
      symbol: instrumentMap.get(o.intent.instrumentId)?.symbol ?? '?',
      filledQuantity: o.filledQuantity,
      submittedAt: o.submittedAt,
      acknowledgedAt: o.acknowledgedAt,
    }));

  return {
    id: rt.runtime.id,
    userId: rt.runtime.userId,
    strategyId: rt.runtime.strategyId,
    strategyName: rt.strategyName ?? 'A strategy',
    versionId: rt.runtime.versionId,
    dryRun: rt.runtime.dryRun,
    status: rt.runtime.status,
    pausedByHand: rt.runtime.status === 'paused' && rt.runtime.pausedBy !== null,
    activeSince: rt.runtime.resumedAt ?? rt.runtime.startedAt,
    state,
    definition,
    ...(machine ? { machine } : {}),
    ...(volTarget ? { volTarget } : {}),
    instruments: instrumentMap,
    accountId: runAccount,
    accounts: [...accounts],
    accountMaxExposure: accountLimits?.maxExposure ?? null,
    accountPilot: accountLimits ? pilotOf(accountLimits) : null,
    entryHold: await accountEntryHold(tx, runAccount),
    halted: await isHalted(tx, rt.runtime.userId),
    cycles,
    nextSeq: (cycleRows.at(-1)?.seq ?? 0) + 1,
    startingCapital: rt.runtime.startingCapital,
    limits: {
      runUntil: rt.runtime.runUntil,
      stopAfterFirstCycle: rt.runtime.stopAfterFirstCycle,
    },
    closedCycles: cycleRows.filter((c) => c.status === 'closed').length,
    book,
    working,
  };
}

// ---------------------------------------------------------------------------
// Writing decisions
// ---------------------------------------------------------------------------

export async function saveRuntimeState(
  tx: Transaction,
  runtimeId: string,
  state: RuntimeState,
  evaluatedAt: Date,
) {
  await tx
    .update(strategyRuntimes)
    .set({ state, lastEvaluatedAt: evaluatedAt })
    .where(eq(strategyRuntimes.id, runtimeId));
}

export interface TriggerEventInput {
  /** Chosen by the caller when a cycle must refer to the event before it is written. */
  id?: string | undefined;
  userId: string;
  runtimeId: string;
  cycleId?: string | undefined;
  phase: PhaseName;
  dataTime: Date;
  evaluatedAt: Date;
  result: boolean | undefined;
  qualified: boolean;
  values: Record<string, string | null>;
  /** Why it came out as it did (N742): a `TriggerExplain`, per comparison with the holding's anchors. */
  detail?: unknown;
}

export async function recordTriggerEvent(tx: Transaction, e: TriggerEventInput): Promise<string> {
  const [row] = await tx
    .insert(triggerEvents)
    .values({
      ...(e.id ? { id: e.id } : {}),
      userId: e.userId,
      runtimeId: e.runtimeId,
      cycleId: e.cycleId ?? null,
      phase: e.phase,
      dataTime: e.dataTime,
      evaluatedAt: e.evaluatedAt,
      result: e.result === undefined ? 'unknown' : String(e.result),
      qualified: e.qualified,
      values: e.values,
      detail: e.detail ?? null,
    })
    .returning({ id: triggerEvents.id });
  if (!row) throw new Error('Failed to record the trigger event');
  return row.id;
}

export async function insertCycle(
  tx: Transaction,
  input: {
    userId: string;
    runtimeId: string;
    seq: number;
    cycle: CycleState;
    entryTriggerEventId?: string | undefined;
    at: Date;
  },
): Promise<string> {
  const { status, ...state } = input.cycle;
  const [row] = await tx
    .insert(strategyCycles)
    .values({
      userId: input.userId,
      runtimeId: input.runtimeId,
      seq: input.seq,
      status,
      state,
      entryTriggerEventId: input.entryTriggerEventId ?? null,
      entryTriggeredAt: input.at,
    })
    .returning({ id: strategyCycles.id });
  if (!row) throw new Error('Failed to create the cycle');
  return row.id;
}

export async function saveCycle(
  tx: Transaction,
  cycleId: string,
  cycle: CycleState,
  extra: {
    entryTriggerEventId?: string;
    exitTriggerEventId?: string;
    realizedPnl?: string;
    closedAt?: Date;
  } = {},
) {
  const { status, ...state } = cycle;
  await tx
    .update(strategyCycles)
    .set({
      status,
      state,
      positionOpenedAt:
        cycle.positionOpenedAt === undefined ? null : new Date(cycle.positionOpenedAt),
      exitTriggeredAt: cycle.exitTriggeredAt === undefined ? null : new Date(cycle.exitTriggeredAt),
      ...(extra.entryTriggerEventId ? { entryTriggerEventId: extra.entryTriggerEventId } : {}),
      ...(extra.exitTriggerEventId ? { exitTriggerEventId: extra.exitTriggerEventId } : {}),
      ...(extra.realizedPnl !== undefined ? { realizedPnl: extra.realizedPnl } : {}),
      ...(isFinished(status) ? { closedAt: extra.closedAt ?? new Date() } : { closedAt: null }),
      rowVersion: sql`${strategyCycles.rowVersion} + 1`,
    })
    .where(eq(strategyCycles.id, cycleId));
}

const isFinished = (s: CycleStatus) => s === 'closed' || s === 'aborted';

/** N685: a cycle's note in words, shown on its record (e.g. an Entry decided, not taken). */
export async function setCycleNote(tx: Transaction, cycleId: string, note: string): Promise<void> {
  await tx
    .update(strategyCycles)
    .set({ note: note.slice(0, 1000) })
    .where(eq(strategyCycles.id, cycleId));
}

export const scheduleKey = (cycleId: string, phase: string, legId: string, attempt: number) =>
  `${cycleId}:${phase}:${legId}:${attempt}`;

/** Records when a leg becomes due (§6.8), keyed so it is stored once per leg. */
export async function scheduleLeg(
  tx: Transaction,
  input: {
    userId: string;
    runtimeId: string;
    cycleId: string;
    phase: PhaseName;
    legId: string;
    attempt: number;
    dueAt: Date;
    referenceKind: string;
    referenceId?: string | undefined;
  },
): Promise<string> {
  const dedupeKey = scheduleKey(input.cycleId, input.phase, input.legId, input.attempt);
  const [row] = await tx
    .insert(scheduledActions)
    .values({
      userId: input.userId,
      runtimeId: input.runtimeId,
      cycleId: input.cycleId,
      kind: 'submit_leg',
      phase: input.phase,
      legId: input.legId,
      dueAt: input.dueAt,
      referenceKind: input.referenceKind,
      referenceId: input.referenceId ?? null,
      dedupeKey,
    })
    .onConflictDoUpdate({
      target: [scheduledActions.userId, scheduledActions.dedupeKey],
      set: { dueAt: input.dueAt },
      setWhere: eq(scheduledActions.status, 'pending'),
    })
    .returning({ id: scheduledActions.id });
  if (row) return row.id;
  const [existing] = await tx
    .select({ id: scheduledActions.id })
    .from(scheduledActions)
    .where(
      and(eq(scheduledActions.userId, input.userId), eq(scheduledActions.dedupeKey, dedupeKey)),
    );
  if (!existing) throw new Error('Failed to schedule the leg');
  return existing.id;
}

export async function finishScheduled(
  tx: Transaction,
  userId: string,
  dedupeKey: string,
  status: 'done' | 'canceled',
) {
  await tx
    .update(scheduledActions)
    .set({ status, doneAt: new Date() })
    .where(
      and(
        eq(scheduledActions.userId, userId),
        eq(scheduledActions.dedupeKey, dedupeKey),
        eq(scheduledActions.status, 'pending'),
      ),
    );
}

/**
 * Marks an order for cancellation (§8.1, §14.3). Returns what the broker needs
 * to cancel it, or undefined if the order never reached a broker (it is then
 * canceled here) or is already finished.
 */
export async function requestCancel(
  tx: Transaction,
  intentId: string,
  source: 'app' | 'user',
  reason: string,
): Promise<{ accountId: string; brokerOrderId: string } | undefined> {
  const [row] = await tx
    .select({
      state: brokerOrders.state,
      userId: brokerOrders.userId,
      brokerOrderId: brokerOrders.brokerOrderId,
      cancelRequestedAt: brokerOrders.cancelRequestedAt,
      accountId: orderIntents.accountId,
    })
    .from(brokerOrders)
    .innerJoin(orderIntents, eq(orderIntents.id, brokerOrders.intentId))
    .where(eq(brokerOrders.intentId, intentId))
    .for('update', { of: brokerOrders });
  if (!row) throw new OrderError('not_found', 'Order not found');
  if (!(WORKING_STATES as readonly string[]).includes(row.state)) return undefined;
  // N686: netted in the account's open batch, it is booked with the batch's net
  // order; taking it out now would leave the net order the wrong size.
  if (await inUnbookedBatch(tx, intentId)) return undefined;

  if (row.state === 'ready' && !row.brokerOrderId) {
    const to = transitionOrder('ready', 'canceled');
    await tx
      .update(brokerOrders)
      .set({ state: to, cancelRequestedAt: new Date(), terminalAt: new Date(), reason })
      .where(eq(brokerOrders.intentId, intentId));
    await tx.insert(orderEvents).values({
      userId: row.userId,
      intentId,
      source,
      fromState: 'ready',
      toState: to,
      payload: { kind: 'canceled_before_submit', reason },
    });
    // The app's own cancels (the price collar at the open) are announced with
    // their reason (N287); a person's cancel is not.
    await announceOrderChange(tx, intentId, 'ready', to, reason);
    return undefined;
  }
  if (!row.cancelRequestedAt) {
    if (source === 'app') {
      await recordAudit(tx, {
        userId: row.userId,
        actorType: 'system',
        action: 'order.cancel_requested',
        resourceType: 'order_intent',
        resourceId: intentId,
        context: { fromState: row.state, reason: reason.slice(0, 200) },
      });
    }
    await tx
      .update(brokerOrders)
      .set({ cancelRequestedAt: new Date() })
      .where(eq(brokerOrders.intentId, intentId));
    await tx.insert(orderEvents).values({
      userId: row.userId,
      intentId,
      source,
      fromState: row.state,
      toState: row.state,
      payload: { kind: 'cancel_requested', reason },
    });
  }
  return row.brokerOrderId
    ? { accountId: row.accountId, brokerOrderId: row.brokerOrderId }
    : undefined;
}

export async function getSyncCursor(tx: Transaction, accountId: string) {
  const [row] = await tx
    .select({ cursor: brokerSyncs.cursor })
    .from(brokerSyncs)
    .where(eq(brokerSyncs.accountId, accountId));
  return row?.cursor ?? undefined;
}

export async function setSyncCursor(
  tx: Transaction,
  userId: string,
  accountId: string,
  cursor: string | undefined,
) {
  await tx
    .insert(brokerSyncs)
    .values({ accountId, userId, cursor: cursor ?? null })
    .onConflictDoUpdate({
      target: brokerSyncs.accountId,
      set: { cursor: cursor ?? null, syncedAt: new Date() },
    });
}

/** Intents by client order id (the idempotency key), for routing broker updates. */
export async function intentsByClientOrderId(
  tx: Transaction,
  keys: readonly string[],
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await tx
    .select({ id: orderIntents.id, key: orderIntents.idempotencyKey })
    .from(orderIntents)
    .where(inArray(orderIntents.idempotencyKey, [...new Set(keys)]));
  return new Map(rows.map((r) => [r.key, r.id]));
}

/** Pending scheduled legs of a runtime, for the Orders tab's Scheduled view (§8.3). */
export async function pendingSchedule(tx: Transaction, runtimeId: string) {
  return tx
    .select()
    .from(scheduledActions)
    .where(and(eq(scheduledActions.runtimeId, runtimeId), eq(scheduledActions.status, 'pending')))
    .orderBy(asc(scheduledActions.dueAt));
}

/** Runtimes of a strategy, newest first. */
export async function runtimesForStrategy(tx: Transaction, strategyId: string) {
  return tx
    .select()
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.strategyId, strategyId))
    .orderBy(sql`${strategyRuntimes.startedAt} desc`);
}

/** Serializes paper-broker work per tenant, so two workers never fill one order twice. */
export async function lockPaperBroker(tx: Transaction, userId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`paper:${userId}`}))`);
}

/** When the account was last reconciled (§8.5), or undefined if never. */
export async function getReconciledAt(tx: Transaction, accountId: string) {
  const [row] = await tx
    .select({ at: brokerSyncs.reconciledAt })
    .from(brokerSyncs)
    .where(eq(brokerSyncs.accountId, accountId));
  return row?.at ?? undefined;
}

export async function setReconciledAt(
  tx: Transaction,
  userId: string,
  accountId: string,
  at: Date,
): Promise<void> {
  await tx
    .insert(brokerSyncs)
    .values({ accountId, userId, reconciledAt: at })
    .onConflictDoUpdate({ target: brokerSyncs.accountId, set: { reconciledAt: at } });
}

/** States of the runtime's newest orders created after `since`, newest first. */
/** The heartbeat ETF's instrument (N276), a liquid price that shows whether a feed is live. */
export async function heartbeatInstrumentId(
  tx: Transaction,
  symbol = 'SPY',
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: instruments.id })
    .from(instruments)
    .where(and(eq(instruments.symbol, symbol), eq(instruments.isDemo, false)))
    .limit(1);
  return row?.id;
}

/**
 * The states of a runtime's latest orders since `since`, newest first, leaving
 * out orders refused only because the strategy was full (N300): those are not
 * rejections the rejections-in-a-row pause is for.
 */
/**
 * N480: how many of the runtime's options orders decided at or after `at`
 * were refused for quote quality (spread too wide, quote missing or stale).
 */
export async function quoteRefusalsSince(
  tx: Transaction,
  runtimeId: string,
  at: Date,
): Promise<number> {
  const reasons = QUOTE_QUALITY_CODES.map((c) => `Risk check failed: ${c}`);
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        eq(orderIntents.runtimeId, runtimeId),
        gte(orderIntents.eligibleAt, at),
        eq(brokerOrders.state, 'rejected'),
        inArray(brokerOrders.reason, reasons),
      ),
    );
  return row?.n ?? 0;
}

/**
 * N506 to N512 (ADR 0145): what one options decision ended in, from the rows it
 * wrote at `at` (its pass's time): each order's state and reason, its words and
 * whether it was one leg of a combo. The decision's outcome lines and its retry
 * are read from these, never from the plan.
 */
export async function decisionRowsSince(
  tx: Transaction,
  runtimeId: string,
  at: Date,
): Promise<
  {
    state: OrderState;
    reason: string | null;
    words: string | null;
    side: string;
    right: 'call' | 'put' | null;
    quantity: string;
    orderGroupId: string | null;
    limitPrice: string | null;
    message: string | null;
  }[]
> {
  const rows = await tx
    .select({
      state: brokerOrders.state,
      reason: brokerOrders.reason,
      detail: orderIntents.optionDetail,
      side: orderIntents.side,
      right: instruments.optionRight,
      quantity: orderIntents.quantity,
      orderGroupId: orderIntents.orderGroupId,
      limitPrice: orderIntents.limitPrice,
      risk: orderIntents.risk,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(
      and(
        eq(orderIntents.runtimeId, runtimeId),
        gte(orderIntents.eligibleAt, at),
        sql`${orderIntents.optionDetail} is not null`,
        eq(orderIntents.phase, 'entry'),
      ),
    )
    .orderBy(orderIntents.createdAt, orderIntents.id);
  return rows.map((r) => {
    const risk = r.risk as { checks?: { passed?: boolean; value?: string }[] } | null;
    return {
      state: r.state,
      reason: r.reason,
      words: (r.detail as { words?: string } | null)?.words ?? null,
      side: r.side,
      right: r.right,
      quantity: String(r.quantity),
      orderGroupId: r.orderGroupId,
      limitPrice: r.limitPrice,
      message: risk?.checks?.find((c) => c.passed === false)?.value ?? null,
    };
  });
}

export async function recentOrderStates(
  tx: Transaction,
  runtimeId: string,
  since: Date,
  limit: number,
  /** N550: the New York day whose options quote retries are still to run. */
  openDay?: string,
): Promise<OrderState[]> {
  // Capacity refusals and no-price refusals (N577) never count.
  const capacity = UNCOUNTED_RISK_CODES.map((c) => `Risk check failed: ${c}`);
  // N480: counted by decision, so a combo's legs or a morning's quote retries
  // are read together; enough rows are read for `limit` decisions of them.
  const rows = await tx
    .select({
      intentId: orderIntents.id,
      state: brokerOrders.state,
      reason: brokerOrders.reason,
      eligibleAt: orderIntents.eligibleAt,
      orderGroupId: orderIntents.orderGroupId,
      isOption: sql<boolean>`${orderIntents.optionDetail} is not null`,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        eq(orderIntents.runtimeId, runtimeId),
        gt(orderIntents.createdAt, since),
        or(
          isNull(brokerOrders.reason),
          and(
            notInArray(brokerOrders.reason, capacity),
            // N606: an entry held at send by a Hard error never counts either.
            sql`${brokerOrders.reason} not like ${`${HELD_AT_SEND}%`}`,
          ),
        ),
      ),
    )
    .orderBy(desc(orderIntents.createdAt), desc(orderIntents.id))
    .limit(limit * 25);
  return decisionStates(rows, limit, openDay);
}
