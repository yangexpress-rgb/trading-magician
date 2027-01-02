import { createHash } from 'node:crypto';
import {
  backtestDataEra,
  marketHeadline,
  paperWorkloadProblem,
  type BacktestDataEra,
  type StoredMarketComparison,
} from '@tm/backtest';
import {
  allocationBudget,
  canonicalJson,
  isTestStrategy,
  runUntilWarning,
  copyNameProblem,
  startChecklist,
  type AllocationResult,
  type ChecklistItem,
  collectInstrumentUses,
  lossLimitRequirement,
  sellsOptions,
  strategyDailyLossLimit,
  type AllocationRun,
  createDefinition,
  optionsTrailingStopDefault,
  strategyCategory,
  strategyUniverse,
  groupMemberCount,
  machineCarrier,
  machineInstrumentUses,
  machineTargets,
  MACHINE_FORM,
  VOL_TARGET_FORM,
  VOL_TARGET_SCHEMA_VERSION,
  validateVolTarget,
  volTargetCarrier,
  volTargetInstrumentUses,
  volTargetInstruments,
  type VolTargetDefinition,
  MACHINE_SCHEMA_VERSION,
  nextOpenAfter,
  nyDate,
  parseAnyDefinition,
  planTransition,
  runAwaitsConfirmation,
  STATUS_LABELS,
  strategyDisplayStatus,
  type DisplayStatus,
  validateMachine,
  validateStrategy,
  notesProblems,
  copiedNotes,
  type AccountCapabilities,
  type MachineDefinition,
  type AccountInfo,
  type InstrumentInfo,
  type StrategyCategory,
  type StrategyDefinition,
  type StrategyStatus,
  type ValidationContext,
  type ValidationResult,
  optionsStartProblem,
  optionsTradingEnabled,
  hasUndefinedRisk,
  UNDEFINED_RISK_START_REFUSAL,
  capitalOf,
  DEFAULT_INITIAL_CAPITAL,
  normaliseCapital,
  sameCapital,
  withCapital,
  withMachineCapital,
  personText,
  surfaceText,
  type RunSurfaceDetail,
  defaultRunUntilDate,
  runLimitReached,
  runUntilDate,
  runUntilInstant,
  runUntilProblem,
  signsInWithOAuth,
  BRACKET_BACKTEST_ONLY_MESSAGE,
} from '@tm/domain';
import {
  mixedAccountProblem,
  optionsAccountView,
  optionsUses,
  wheelAccountProblem,
} from './options-trading';
import { runHoldings, type RunHoldings } from './run-positions';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNull,
  isNotNull,
  gte,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { usableFundamentalsFeed } from './company-reports';
import { hasOwnFeed, sharedRouteKeys } from './feed-sharing';
import {
  applyLibraryChoice,
  libraryNumbers,
  strategyLibraryRecord,
  unlinkDeletedStrategy,
  type LibraryChoice,
  type StrategyLibraryRecord,
} from './library-lab';
import { activeOptionsFeed, addOptionUnderlyings, listOptionUniverse } from './options';
import { demoDataEnabled } from './demo';
import { accountHalt, haltText } from './account-risk';
import { evaluateAccountRulesNow } from './account-monitor';
import { accountEntryHold } from './alert-rules';
import { accountSignsInWithOAuth, liveStartProblem } from './live-gate';
import { actorOf, personActor, recordAudit } from './audit';
import { preferredLegAccountId } from './leg-accounts';
import { bindDefinitionToAccount, legsAccount } from './strategy-accounts';
import { sharedProvenance, type SharedProvenance } from './share-provenance';
import { assertWithinLimit } from './entitlements';
import { notify } from './notifications';
import { cancelWorkingOrders, closePositions, listPositions } from './order-views';
import { createRuntime, startingCapitalOf, stopRuntime } from './runtime';
import type { Transaction } from './client';
import {
  accountValuations,
  auditEvents,
  brokerConnections,
  backtestRuns,
  dataFeedConnections,
  dataRoutes,
  instruments,
  profiles,
  strategies,
  strategyInstruments,
  strategyLibraryEntries,
  strategyCycles,
  strategyRuntimes,
  strategyStatusChanges,
  strategyVersions,
  tradingAccounts,
  users,
} from './schema';
import { strategyLabelOf } from './strategy-label';

/**
 * Strategy persistence (Design v1.0 §6.1–6.3, §14.1). Every function runs
 * inside withTenant(); row-level security scopes reads and writes to that
 * tenant, and `userId` is the same server-side tenant id, used for inserts.
 *
 * Rules:
 * - The draft is mutable. Versions are immutable snapshots (trigger + grants).
 * - Starting a strategy snapshots the draft as a version unless it equals the
 *   current version, and records the acknowledged warnings.
 * - After a strategy has been active, any change to its rules also publishes a
 *   new version, so history points at the exact rules that ran (§6.2).
 * - Rules can't change while the strategy is actively executing.
 * - Deleting is a soft delete; deleted strategies behave as not found.
 * - Every mutation checks `rowVersion` (optimistic concurrency) and writes an
 *   audit event.
 */

export type StrategyErrorCode =
  | 'not_found'
  | 'conflict'
  | 'invalid_state'
  | 'invalid_definition'
  | 'transition_blocked'
  | 'limit_reached';

export class StrategyError extends Error {
  constructor(
    public readonly code: StrategyErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'StrategyError';
  }
}

/** Any form of a definition (ADR 0124; N994): rules, a state machine, or a vol-target allocation. */
export type StoredDefinition = StrategyDefinition | MachineDefinition | VolTargetDefinition;

export const isMachineDefinition = (d: StoredDefinition): d is MachineDefinition =>
  (d as { form?: unknown }).form === MACHINE_FORM;

export const isVolTargetDefinition = (d: StoredDefinition): d is VolTargetDefinition =>
  (d as { form?: unknown }).form === VOL_TARGET_FORM;

/** The forms without Entry and Exit that rebalance to target weights (state machine, vol target). */
export const isAllocationDefinition = (
  d: StoredDefinition,
): d is MachineDefinition | VolTargetDefinition =>
  isMachineDefinition(d) || isVolTargetDefinition(d);

/** A stored definition's initial capital; one that no longer parses reads as the default. */
function storedCapitalOf(stored: unknown): string {
  const v = (stored as { initialCapital?: unknown } | null)?.initialCapital;
  return typeof v === 'string' && v !== '' ? normaliseCapital(v) : DEFAULT_INITIAL_CAPITAL;
}

/** Either form with a new initial capital (§3.5, §3.6 of the initial capital brief). */
export function withStoredCapital(def: StoredDefinition, capital: string): StoredDefinition {
  if (isVolTargetDefinition(def)) return { ...def, initialCapital: normaliseCapital(capital) };
  return isMachineDefinition(def) ? withMachineCapital(def, capital) : withCapital(def, capital);
}

/**
 * Whether `next` is `previous` with only its initial capital changed, in the
 * way the editor and Start change it (§3.5, D-e): the one change a running
 * strategy allows.
 */
export function isCapitalOnlyChange(previous: StoredDefinition, next: StoredDefinition): boolean {
  return capitalChangeOf(previous, next).kind === 'capital';
}

/**
 * N776 (spec Dec 18 Q6): what a save changes in a definition, read the way a
 * running strategy allows. `none`: nothing that matters, such as the same rules
 * sent back or an initial capital written out at the amount it already had.
 * `capital`: only the initial capital, whether sent the editor's way (default
 * limits rescaled, `withStoredCapital`) or as the bare `initialCapital` field an
 * agent edits; `definition` is then the editor's form, so both save the same.
 * `rules`: anything else, with the top-level parts that differ.
 */
export function capitalChangeOf(
  previous: StoredDefinition,
  next: StoredDefinition,
):
  | { kind: 'none' }
  | { kind: 'capital'; definition: StoredDefinition }
  | { kind: 'rules'; parts: string[] } {
  const capital = capitalOf(next);
  const nextHash = definitionHash(next);
  if (nextHash === definitionHash(previous)) return { kind: 'none' };
  const bare = { ...previous, initialCapital: normaliseCapital(capital) } as StoredDefinition;
  const editorWay = withStoredCapital(previous, capital);
  if (sameCapital(capitalOf(previous), capital)) {
    // The capital written out at the amount it had (a definition from before the field).
    if (nextHash === definitionHash(bare)) return { kind: 'none' };
  } else if (nextHash === definitionHash(editorWay) || nextHash === definitionHash(bare)) {
    return { kind: 'capital', definition: editorWay };
  }
  // The parts that differ however the capital was changed (limits that only followed it aren't named).
  const now = next as unknown as Record<string, unknown>;
  const differs = (base: StoredDefinition, k: string) =>
    canonicalJson((base as unknown as Record<string, unknown>)[k] ?? null) !==
    canonicalJson(now[k] ?? null);
  const parts = [...new Set([...Object.keys(previous), ...Object.keys(now)])]
    .filter((k) => k !== 'initialCapital' && differs(bare, k) && differs(editorWay, k))
    .sort();
  return { kind: 'rules', parts };
}

/** N776: the refusal when a save changes a running strategy's rules, naming what changed. */
export function runningRulesMessage(parts: readonly string[]): string {
  const what = parts.length ? ` This save changes ${parts.join(', ')}.` : '';
  return `This strategy is running, so its rules can't change until you stop it.${what} While it runs you can change its initial capital on its own (send only initialCapital changed), or its name, description and tags.`;
}

export function definitionHash(def: StoredDefinition): string {
  return createHash('sha256').update(canonicalJson(def)).digest('hex');
}

/** A list row's universe in words (N790); a draft this version cannot read shows none. */
function universeOf(draft: unknown): string | null {
  try {
    return strategyUniverse(parseAnyDefinition(draft).definition);
  } catch {
    return null;
  }
}

/** Either form, for the places that store, list and start strategies (brief §2.5). */
function parseStoredOrThrow(input: unknown): StoredDefinition {
  try {
    return parseAnyDefinition(input).definition;
  } catch (error) {
    const issues = (error as { issues?: unknown }).issues;
    throw new StrategyError(
      'invalid_definition',
      'The strategy definition is not in a format this version understands',
      issues,
    );
  }
}

// ---------------------------------------------------------------------------
// Reading

export const STRATEGY_SORTS = [
  'updated',
  'created',
  'name',
  'status',
  'number',
  'theory',
  'type',
  'assets',
  'version',
  'account',
  'backtest',
] as const;
export type StrategySort = (typeof STRATEGY_SORTS)[number];

export interface StrategyListQuery {
  search?: string | undefined;
  /** Displayed statuses (N462): Awaiting confirmation to start is told apart from executing. */
  statuses?: readonly DisplayStatus[] | undefined;
  instrumentId?: string | undefined;
  updatedFrom?: Date | undefined;
  updatedTo?: Date | undefined;
  archived?: 'exclude' | 'include' | 'only' | undefined;
  /** Only copies received by sharing (ADR 0056). */
  shared?: boolean | undefined;
  /** Only strategies of this type (N413): Options or Stock-ETF. */
  category?: StrategyCategory | undefined;
  sort?: StrategySort | undefined;
  direction?: 'asc' | 'desc' | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface StrategySummary {
  id: string;
  name: string;
  /** Its own Strategy Lab number (ADR 0065); null until the first save with instruments. */
  labNumber: string | null;
  /** The number of the theory it refers to, or null when it refers to none (ADR 0072). */
  theoryNumber: string | null;
  description: string;
  tags: string[];
  status: StrategyStatus;
  /** Options or Stock-ETF, derived from the draft (N412). */
  category: StrategyCategory;
  hasBeenActive: boolean;
  currentVersionNo: number | null;
  accountMode: 'paper' | 'live' | null;
  instruments: { id: string; symbol: string }[];
  /**
   * What a group strategy trades, in words ("S&P 500 members", N790); null when
   * it trades the named instruments. Lists show this in place of the anchor symbol.
   */
  universe: string | null;
  /** The newest back test of any version, or null when none has run. */
  latestBacktest: StrategyLatestBacktest | null;
  /** A copy received by sharing (ADR 0056): the list shows a Shared badge. */
  shared: boolean;
  /** The status to show (N462): Awaiting confirmation to start until Confirm Start. */
  displayStatus: DisplayStatus;
  /** Its paper run while it has one: running, or paused with the reason (N286). */
  run: StrategyRunState | null;
  /** Every run that is not stopped, one per account (N308). */
  runs: StrategyRunState[];
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  rowVersion: number;
}

export interface StrategyLatestBacktest {
  runId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
  /** Net return in percent, for a completed run. */
  netReturnPct: string | null;
  finishedAt: Date | null;
  /** N634: 'iex' for runs created before the SIP switch. */
  dataEra: BacktestDataEra;
  /** N883: its trades less SPY over the same days, % a trade; null when not computed. */
  vsSpy: { differencePct: number; t: number | null; trades: number } | null;
}

/**
 * A strategy's paper run (N286). The business status stays "Actively executing"
 * while a run is paused; the pause lives on the run, the same row the Orders
 * page and the pause notifications read, so every page shows it from there.
 */
export interface StrategyRunState {
  runtimeId: string;
  status: 'running' | 'paused';
  /** Why it is paused, as the Orders banner and the notification say it. */
  pauseReason: string | null;
  /** The account the run trades on (N308), with its label and PAPER or LIVE. */
  accountId: string | null;
  accountName: string;
  accountMode: 'paper' | 'live';
  startedAt: Date;
  /** The version the run is pinned to (§3.3 of the Phase 7 brief). */
  versionNo: number | null;
  /** The capital chosen at Start, in dollars (N400). */
  startingCapital: string;
  /** N772: the New York date the run stops itself after, or null. */
  runUntil?: string | null;
  /** N772: the run stops itself once its first cycle has closed. */
  stopAfterFirstCycle?: boolean;
  /** What the run holds and its cash (N410); filled in by the Lab list only. */
  holdings?: RunHoldings | undefined;
  /**
   * Started but still waiting on Confirm Start (N462): it has only replayed its
   * rows and places no order until confirmed. Read from the same `confirmedAt`
   * the worker checks before any order.
   */
  awaitingConfirmation: boolean;
  /** How a paused run lifts itself, if it does (N551); null when only a person can resume it. */
  autoResume: RunAutoResume | null;
  /** N671: when a person paused it by hand, or null; such a pause never lifts itself. */
  pausedByYouAt: Date | null;
}

/**
 * How a paused run resumes on its own (N283, N301; shown since N551):
 * - `at_open`: repeated rejects retry at the next regular open, `attempt` of `of`;
 * - `when_clear`: a broker, throttle or price outage, or a reconciliation
 *   mismatch, lifts once the cause has cleared;
 * - `gave_up`: the automatic retries or resumes are used up; a person resumes it.
 */
export type RunAutoResume =
  | { kind: 'at_open'; at: string; attempt: number; of: number }
  | { kind: 'when_clear'; cause: 'broker' | 'feed' | 'reconciliation' }
  | { kind: 'gave_up'; cause: 'rejects' | 'outage' };

/** Retries after repeated rejects before a person must look; the worker's REJECT_RETRIES (N301). */
const REJECT_RETRIES = 2;

/** What the worker's own pause state says about resuming on its own (N551). */
export function runAutoResume(
  state: {
    autoPause?: { kind: string; at: number; gaveUp?: boolean } | null;
    rejectRetries?: number;
  } | null,
): RunAutoResume | null {
  const pause = state?.autoPause;
  if (!pause) return null;
  if (pause.kind === 'repeated_rejects') {
    const retries = state?.rejectRetries ?? 0;
    if (pause.gaveUp || retries >= REJECT_RETRIES) return { kind: 'gave_up', cause: 'rejects' };
    const at = nextOpenAfter(pause.at);
    return at === undefined
      ? null
      : {
          kind: 'at_open',
          at: new Date(at).toISOString(),
          attempt: retries + 1,
          of: REJECT_RETRIES,
        };
  }
  if (pause.gaveUp) return { kind: 'gave_up', cause: 'outage' };
  return {
    kind: 'when_clear',
    cause:
      pause.kind === 'feed_loss'
        ? 'feed'
        : pause.kind === 'reconciliation_mismatch'
          ? 'reconciliation'
          : 'broker',
  };
}

/**
 * Every run of each strategy that is not stopped (N308): one per account at most, by index.
 * Paused runs first, so a strategy's `run` shows a pause wherever it is listed (N286).
 */
export async function activeRuns(
  tx: Transaction,
  strategyIds: readonly string[],
): Promise<Map<string, StrategyRunState[]>> {
  if (strategyIds.length === 0) return new Map();
  const rows = await tx
    .select({
      strategyId: strategyRuntimes.strategyId,
      runtimeId: strategyRuntimes.id,
      status: strategyRuntimes.status,
      pauseReason: strategyRuntimes.pauseReason,
      pausedBy: strategyRuntimes.pausedBy,
      pausedAt: strategyRuntimes.pausedAt,
      accountId: strategyRuntimes.accountId,
      accountName: tradingAccounts.nickname,
      accountMode: tradingAccounts.mode,
      startedAt: strategyRuntimes.startedAt,
      versionNo: strategyVersions.versionNo,
      startingCapital: strategyRuntimes.startingCapital,
      runUntil: strategyRuntimes.runUntil,
      stopAfterFirstCycle: strategyRuntimes.stopAfterFirstCycle,
      form: sql<string | null>`${strategyVersions.definition} ->> 'form'`,
      confirmedAt: sql<string | null>`${strategyRuntimes.state} -> 'machine' ->> 'confirmedAt'`,
      autoPause: sql<{
        kind: string;
        at: number;
        gaveUp?: boolean;
      } | null>`${strategyRuntimes.state} -> 'autoPause'`,
      rejectRetries: sql<number | null>`(${strategyRuntimes.state} ->> 'rejectRetries')::int`,
    })
    .from(strategyRuntimes)
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(
      and(
        inArray(strategyRuntimes.strategyId, [...strategyIds]),
        ne(strategyRuntimes.status, 'stopped'),
      ),
    )
    .orderBy(asc(strategyRuntimes.startedAt));
  const out = new Map<string, StrategyRunState[]>();
  for (const r of rows) {
    if (r.status === 'stopped') continue;
    const list = out.get(r.strategyId) ?? [];
    list.push({
      runtimeId: r.runtimeId,
      status: r.status,
      pauseReason: r.status === 'paused' ? r.pauseReason : null,
      accountId: r.accountId,
      accountName: r.accountName ?? 'Unknown account',
      accountMode: r.accountMode ?? 'paper',
      startedAt: r.startedAt,
      versionNo: r.versionNo ?? null,
      startingCapital: r.startingCapital,
      runUntil: r.runUntil ? runUntilDate(r.runUntil) : null,
      stopAfterFirstCycle: r.stopAfterFirstCycle,
      awaitingConfirmation: runAwaitsConfirmation({
        form: r.form,
        status: r.status,
        confirmedAt: r.confirmedAt,
      }),
      autoResume:
        r.status === 'paused' && !r.pausedBy
          ? runAutoResume({ autoPause: r.autoPause, rejectRetries: r.rejectRetries ?? 0 })
          : null,
      pausedByYouAt: r.status === 'paused' && r.pausedBy ? r.pausedAt : null,
    });
    out.set(r.strategyId, list);
  }
  for (const list of out.values()) {
    list.sort((a, b) => Number(b.status === 'paused') - Number(a.status === 'paused'));
  }
  return out;
}

/** The run each strategy shows where only one fits: a paused one first (N286, N308). */
export async function activeRunStates(
  tx: Transaction,
  strategyIds: readonly string[],
): Promise<Map<string, StrategyRunState>> {
  const runs = await activeRuns(tx, strategyIds);
  return new Map([...runs].flatMap(([id, list]) => (list[0] ? [[id, list[0]]] : [])));
}

/**
 * An actively executing strategy whose every live run still waits on Confirm
 * Start (N462), in SQL: the same test as `runAwaitsConfirmation` and
 * `strategyDisplayStatus`, so the Lab's Status filter matches its badges.
 */
const awaitingConfirmationSql = sql`(${strategies.status} = 'actively_executing'
  and exists (select 1 from strategy_runtime ar where ar.strategy_id = ${strategies.id} and ar.status <> 'stopped')
  and not exists (
    select 1 from strategy_runtime ar
    left join strategy_version av on av.id = ar.version_id
    where ar.strategy_id = ${strategies.id} and ar.status <> 'stopped'
      and not (coalesce(av.definition ->> 'form', '') = 'state_machine'
        and (ar.state -> 'machine' ->> 'confirmedAt') is null)))`;

/** The Lab's Status filter over displayed statuses (N462). */
function displayStatusFilter(statuses: readonly DisplayStatus[]): SQL {
  const parts: SQL[] = [];
  const plain = statuses.filter(
    (s): s is Exclude<StrategyStatus, 'actively_executing'> =>
      s !== 'actively_executing' && s !== 'awaiting_confirmation',
  );
  if (plain.length) parts.push(inArray(strategies.status, plain));
  if (statuses.includes('actively_executing'))
    parts.push(
      sql`(${strategies.status} = 'actively_executing' and not ${awaitingConfirmationSql})`,
    );
  if (statuses.includes('awaiting_confirmation')) parts.push(awaitingConfirmationSql);
  return or(...parts) as SQL;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listStrategies(
  tx: Transaction,
  query: StrategyListQuery = {},
): Promise<{ items: StrategySummary[]; total: number }> {
  const where: SQL[] = [isNull(strategies.deletedAt)];
  const archived = query.archived ?? 'exclude';
  if (archived === 'exclude') where.push(isNull(strategies.archivedAt));
  if (archived === 'only') where.push(isNotNull(strategies.archivedAt));
  if (query.search?.trim()) {
    const pattern = `%${escapeLike(query.search.trim())}%`;
    where.push(
      or(
        ilike(strategies.name, pattern),
        ilike(strategies.description, pattern),
        sql`array_to_string(${strategies.tags}, ' ') ilike ${pattern}`,
        // Its own Lab number (ADR 0065), or the number of the theory it builds (ADR 0054).
        ilike(strategies.labNumber, pattern),
        sql`exists (select 1 from ${strategyLibraryEntries} where ${strategyLibraryEntries.id} = ${strategies.libraryEntryId} and (${strategyLibraryEntries.registrationNumber} ilike ${pattern} or array_to_string(${strategyLibraryEntries.formerNumbers}, ' ') ilike ${pattern}))`,
      ) as SQL,
    );
  }
  if (query.statuses?.length) where.push(displayStatusFilter(query.statuses));
  if (query.shared) where.push(isNotNull(strategies.receivedShareId));
  if (query.category) where.push(eq(strategies.category, query.category));
  if (query.updatedFrom) where.push(gte(strategies.updatedAt, query.updatedFrom));
  if (query.updatedTo) where.push(lt(strategies.updatedAt, query.updatedTo));
  if (query.instrumentId) {
    where.push(
      exists(
        tx
          .select({ one: sql`1` })
          .from(strategyInstruments)
          .where(
            and(
              eq(strategyInstruments.strategyId, strategies.id),
              eq(strategyInstruments.instrumentId, query.instrumentId),
            ),
          ),
      ),
    );
  }

  const dir = query.direction === 'asc' ? 'asc' : 'desc';
  // Every column of the Lab list can sort (N167); empty values always go last.
  const sortColumn = {
    updated: sql`${strategies.updatedAt}`,
    created: sql`${strategies.createdAt}`,
    name: sql`lower(${strategies.name})`,
    status: sql`${strategies.status}`,
    number: sql`${strategies.labSequenceNo}`,
    theory: sql`(select ${strategyLibraryEntries.sequenceNo} from ${strategyLibraryEntries} where ${strategyLibraryEntries.id} = ${strategies.libraryEntryId})`,
    // Options before Stock-ETF, A to Z (N414).
    type: sql`${strategies.category}`,
    assets: sql`(select string_agg(distinct ${instruments.symbol}, ',' order by ${instruments.symbol}) from ${strategyInstruments} join ${instruments} on ${instruments.id} = ${strategyInstruments.instrumentId} where ${strategyInstruments.strategyId} = ${strategies.id})`,
    version: sql`${strategyVersions.versionNo}`,
    account: sql`${tradingAccounts.mode}`,
    backtest: sql`(select (${backtestRuns.summary} ->> 'netReturnPct')::numeric from ${backtestRuns} where ${backtestRuns.strategyId} = ${strategies.id} order by ${backtestRuns.createdAt} desc limit 1)`,
  }[query.sort ?? 'updated'];

  const rows = await tx
    .select({
      s: strategies,
      currentVersionNo: strategyVersions.versionNo,
      accountMode: tradingAccounts.mode,
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(strategies)
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategies.currentVersionId))
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategies.defaultAccountId))
    .where(and(...where))
    .orderBy(
      sql`${sortColumn} ${sql.raw(dir)} nulls last`,
      desc(strategies.updatedAt),
      asc(strategies.id),
    )
    .limit(Math.min(query.limit ?? 50, 2000))
    .offset(query.offset ?? 0);

  const ids = rows.map((r) => r.s.id);
  const uses = ids.length
    ? await tx
        .selectDistinct({
          strategyId: strategyInstruments.strategyId,
          id: instruments.id,
          symbol: instruments.symbol,
        })
        .from(strategyInstruments)
        .innerJoin(instruments, eq(instruments.id, strategyInstruments.instrumentId))
        .where(inArray(strategyInstruments.strategyId, ids))
        .orderBy(instruments.symbol)
    : [];

  const latestRuns = ids.length
    ? await tx
        .selectDistinctOn([backtestRuns.strategyId], {
          strategyId: backtestRuns.strategyId,
          runId: backtestRuns.id,
          status: backtestRuns.status,
          netReturnPct: sql<string | null>`${backtestRuns.summary} ->> 'netReturnPct'`,
          finishedAt: backtestRuns.finishedAt,
          createdAt: backtestRuns.createdAt,
          vsMarket: sql<StoredMarketComparison | null>`${backtestRuns.vsMarket} #- '{window,line}'`,
        })
        .from(backtestRuns)
        .where(inArray(backtestRuns.strategyId, ids))
        .orderBy(backtestRuns.strategyId, desc(backtestRuns.createdAt))
    : [];
  const latestByStrategy = new Map(
    latestRuns.map(({ strategyId, createdAt, vsMarket, ...run }) => [
      strategyId,
      { ...run, dataEra: backtestDataEra(createdAt), vsSpy: marketHeadline(vsMarket) },
    ]),
  );
  const runs = await activeRuns(tx, ids);
  // Each run's holdings line (N410), from its own fills.
  const held = await runHoldings(
    tx,
    [...runs.values()].flatMap((list) => list.map((r) => r.runtimeId)),
  );
  for (const list of runs.values()) for (const r of list) r.holdings = held.get(r.runtimeId);
  const numbers = await libraryNumbers(
    tx,
    rows.flatMap((r) => (r.s.libraryEntryId ? [r.s.libraryEntryId] : [])),
  );

  return {
    total: rows[0]?.total ?? 0,
    items: rows.map(({ s, currentVersionNo, accountMode }) => ({
      id: s.id,
      name: s.name,
      labNumber: s.labNumber,
      theoryNumber: (s.libraryEntryId && numbers.get(s.libraryEntryId)) || null,
      description: s.description,
      tags: s.tags,
      status: s.status,
      category: (s.category === 'options' ? 'options' : 'stock_etf') as StrategyCategory,
      hasBeenActive: s.hasBeenActive,
      currentVersionNo,
      accountMode,
      instruments: uses
        .filter((u) => u.strategyId === s.id)
        .map((u) => ({ id: u.id, symbol: u.symbol })),
      universe: universeOf(s.draftDefinition),
      latestBacktest: latestByStrategy.get(s.id) ?? null,
      shared: s.receivedShareId !== null,
      displayStatus: strategyDisplayStatus(s.status, runs.get(s.id) ?? []),
      run: runs.get(s.id)?.[0] ?? null,
      runs: runs.get(s.id) ?? [],
      archivedAt: s.archivedAt,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      rowVersion: s.rowVersion,
    })),
  };
}

export interface StrategyVersionSummary {
  id: string;
  versionNo: number;
  definitionHash: string;
  createdAt: Date;
  /** Made by changing only the initial capital (initial capital brief v0.2 §3.5). */
  capitalChange?: boolean;
}

export type StrategyForm = 'rules' | typeof MACHINE_FORM | typeof VOL_TARGET_FORM;

const formOf = (d: StoredDefinition): StrategyForm =>
  isMachineDefinition(d) ? MACHINE_FORM : isVolTargetDefinition(d) ? VOL_TARGET_FORM : 'rules';
const schemaVersionOf = (d: StoredDefinition) =>
  isMachineDefinition(d)
    ? MACHINE_SCHEMA_VERSION
    : isVolTargetDefinition(d)
      ? VOL_TARGET_SCHEMA_VERSION
      : d.schemaVersion;

/** A stored definition as the readers of a strategy see it (ADR 0124 P3a; N994). */
export function split(def: StoredDefinition): {
  form: StrategyForm;
  definition: StrategyDefinition;
  machine: MachineDefinition | null;
  volTarget: VolTargetDefinition | null;
} {
  if (isVolTargetDefinition(def))
    return {
      form: VOL_TARGET_FORM,
      definition: volTargetCarrier(def),
      machine: null,
      volTarget: def,
    };
  return isMachineDefinition(def)
    ? { form: MACHINE_FORM, definition: machineCarrier(def), machine: def, volTarget: null }
    : { form: 'rules', definition: def, machine: null, volTarget: null };
}

export interface StrategyDetail {
  id: string;
  name: string;
  /** Its own Strategy Lab number (ADR 0065); null until the first save with instruments. */
  labNumber: string | null;
  /** Its Strategy Library record (ADR 0054); null until the first save with instruments. */
  library: StrategyLibraryRecord | null;
  /** Who shared this copy (ADR 0056); null for a strategy made here. */
  sharedBy: SharedProvenance | null;
  description: string;
  tags: string[];
  status: StrategyStatus;
  /** Options or Stock-ETF, derived from the draft (N412). */
  category: StrategyCategory;
  /** The status to show (N462): Awaiting confirmation to start until Confirm Start. */
  displayStatus: DisplayStatus;
  /** Its paper run while it has one: running, or paused with the reason (N286). */
  run: StrategyRunState | null;
  /** Every run that is not stopped, one per account (N308). */
  runs: StrategyRunState[];
  hasBeenActive: boolean;
  /** Which form it is (ADR 0124). */
  form: StrategyForm;
  /**
   * The rules-form document. For a state machine it is the run carrier
   * (`machineCarrier`: no conditions, no legs), and `machine` holds the
   * definition; saving a rules document over a state machine is refused.
   */
  definition: StrategyDefinition;
  /** The state-machine document, or null for a rules strategy. */
  machine: MachineDefinition | null;
  /** The vol-target allocation document (N994), or null. */
  volTarget: VolTargetDefinition | null;
  definitionHash: string;
  currentVersion: StrategyVersionSummary | null;
  /** True when the draft differs from the current version. */
  hasUnpublishedChanges: boolean;
  versions: StrategyVersionSummary[];
  statusHistory: {
    fromStatus: StrategyStatus;
    toStatus: StrategyStatus;
    versionNo: number | null;
    reason: string | null;
    acknowledgedWarnings: string[];
    changedAt: Date;
  }[];
  /** N671, N672: run actions with who acted and through what, newest first (from the audit log). */
  runHistory: RunHistoryEntry[];
  baseCurrency: string;
  timezone: string;
  defaultAccountId: string | null;
  dataRouteId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  rowVersion: number;
}

/**
 * One run action in a strategy's status history (N671, N672, ADR 0186): who
 * acted (a named person and the surface they used, or the app with its
 * reason), on which account, and when. Read from the audit log, the same
 * records the Audit log shows, so the two never disagree.
 */
export type RunHistoryKind =
  'started' | 'paused' | 'kept_paused' | 'unpaused' | 'resumed' | 'stopped';

export type RunHistoryActor = { type: 'person'; name: string; surface: string } | { type: 'app' };

export interface RunHistoryEntry {
  kind: RunHistoryKind;
  by: RunHistoryActor;
  runtimeId: string | null;
  accountName: string | null;
  canceledOrders: number | null;
  reason: string | null;
  /**
   * N771: a start's acknowledged warnings and the reason given for each (null when none
   * was given: starts before reasons were asked for, or a request without one).
   */
  acknowledged?: { code: string; message: string; reason: string | null }[];
  at: Date;
}

/** N771: a start's acknowledgements as its audit record keeps them, old records included. */
function acknowledgementsOf(c: Record<string, unknown>): RunHistoryEntry['acknowledged'] {
  if (Array.isArray(c.acknowledgements)) {
    return c.acknowledgements.flatMap((a) => {
      const r = a as { code?: unknown; message?: unknown; reason?: unknown };
      return typeof r.code === 'string'
        ? [
            {
              code: r.code,
              message: typeof r.message === 'string' ? r.message : r.code,
              reason: typeof r.reason === 'string' && r.reason ? r.reason : null,
            },
          ]
        : [];
    });
  }
  if (Array.isArray(c.acknowledgedWarnings)) {
    return c.acknowledgedWarnings
      .filter((code): code is string => typeof code === 'string')
      .map((code) => ({ code, message: code, reason: null }));
  }
  return undefined;
}

const STRATEGY_RUN_ACTIONS: Record<string, RunHistoryKind> = {
  'strategy.started': 'started',
  'strategy.run_started': 'started',
  'strategy.run_paused': 'paused',
  'strategy.run_kept_paused': 'kept_paused',
  'strategy.run_unpaused': 'unpaused',
  'strategy.run_resumed': 'resumed',
  'strategy.stopped': 'stopped',
  'strategy.run_stopped': 'stopped',
};
const RUNTIME_RUN_ACTIONS: Record<string, RunHistoryKind> = {
  'runtime.paused': 'paused',
  'runtime.auto_paused': 'paused',
  'runtime.resumed': 'resumed',
};

/** Reason codes some older records hold, in words. */
const REASON_WORDS: Record<string, string> = {
  data_feed_deactivated: 'Its data feed was turned off.',
};

/** Display names and member IDs of the people who acted, as far as the reader may see them. */
export async function personNames(
  tx: Transaction,
  ids: readonly string[],
): Promise<Map<string, { name: string | null; code: string | null }>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: users.id, code: users.memberCode, name: profiles.displayName })
    .from(users)
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .where(inArray(users.id, [...ids]));
  return new Map(rows.map((r) => [r.id, { name: r.name ?? null, code: r.code || null }]));
}

/** A strategy's run actions, newest first: start, pause, unpause, keep paused, resume, stop. */
export async function runHistoryOf(
  tx: Transaction,
  strategyId: string,
): Promise<RunHistoryEntry[]> {
  const runtimes = await tx
    .select({ id: strategyRuntimes.id, accountName: tradingAccounts.nickname })
    .from(strategyRuntimes)
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
    .where(eq(strategyRuntimes.strategyId, strategyId));
  const accountOf = new Map(runtimes.map((r) => [r.id, r.accountName ?? null]));
  const rows = await tx
    .select({
      userId: auditEvents.userId,
      actorType: auditEvents.actorType,
      action: auditEvents.action,
      resourceId: auditEvents.resourceId,
      context: auditEvents.context,
      at: auditEvents.occurredAt,
    })
    .from(auditEvents)
    .where(
      or(
        and(
          eq(auditEvents.resourceType, 'strategy'),
          eq(auditEvents.resourceId, strategyId),
          inArray(auditEvents.action, Object.keys(STRATEGY_RUN_ACTIONS)),
        ),
        runtimes.length > 0
          ? and(
              eq(auditEvents.resourceType, 'strategy_runtime'),
              inArray(
                auditEvents.resourceId,
                runtimes.map((r) => r.id),
              ),
              inArray(auditEvents.action, Object.keys(RUNTIME_RUN_ACTIONS)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(auditEvents.occurredAt))
    .limit(200);
  // A person's resume writes runtime.resumed and, in the same transaction, the
  // strategy's own unpaused/resumed record; show that one only.
  const ownAt = new Set(
    rows
      .filter((r) => r.action === 'strategy.run_unpaused' || r.action === 'strategy.run_resumed')
      .map((r) => `${r.at.getTime()}:${String((r.context as { runtimeId?: unknown }).runtimeId)}`),
  );
  const kept = rows.filter(
    (r) => !(r.action === 'runtime.resumed' && ownAt.has(`${r.at.getTime()}:${r.resourceId}`)),
  );
  const ids = new Set<string>();
  for (const r of kept) {
    const actor = actorOf(r.context as Record<string, unknown>);
    if (actor) ids.add(actor.id);
    else if (r.actorType === 'user' && r.userId) ids.add(r.userId);
  }
  const names = await personNames(tx, [...ids]);
  return kept.map((r): RunHistoryEntry => {
    const c = (r.context ?? {}) as Record<string, unknown>;
    const onRuntime = r.action.startsWith('runtime.');
    const runtimeId = onRuntime
      ? r.resourceId
      : typeof c.runtimeId === 'string'
        ? c.runtimeId
        : null;
    const accountNames = Array.isArray(c.accountNames)
      ? c.accountNames.filter((n): n is string => typeof n === 'string')
      : Array.isArray(c.runtimeIds)
        ? c.runtimeIds.map((id) => accountOf.get(String(id)) ?? null).filter((n) => n !== null)
        : [];
    const accountName =
      typeof c.accountName === 'string'
        ? c.accountName
        : accountNames.length > 0
          ? accountNames.join(', ')
          : runtimeId
            ? (accountOf.get(runtimeId) ?? null)
            : null;
    const rawReason = typeof c.reason === 'string' ? c.reason : null;
    const actor = actorOf(c);
    const personId = actor?.id ?? (r.actorType === 'user' ? r.userId : null);
    const person = personId ? names.get(personId) : undefined;
    return {
      kind: (onRuntime ? RUNTIME_RUN_ACTIONS : STRATEGY_RUN_ACTIONS)[r.action] ?? 'paused',
      by:
        r.actorType === 'system' || !personId
          ? { type: 'app' }
          : {
              type: 'person',
              name: personText(person?.name, actor?.code ?? person?.code),
              surface: surfaceText(actor),
            },
      runtimeId,
      accountName,
      canceledOrders: typeof c.canceledOrders === 'number' ? c.canceledOrders : null,
      reason: rawReason ? (REASON_WORDS[rawReason] ?? rawReason) : null,
      ...(r.action === 'strategy.started' || r.action === 'strategy.run_started'
        ? (() => {
            const acknowledged = acknowledgementsOf(c);
            return acknowledged && acknowledged.length > 0 ? { acknowledged } : {};
          })()
        : {}),
      at: r.at,
    };
  });
}

export async function loadStrategyRow(tx: Transaction, id: string) {
  const [row] = await tx
    .select()
    .from(strategies)
    .where(and(eq(strategies.id, id), isNull(strategies.deletedAt)));
  if (!row) throw new StrategyError('not_found', 'Strategy not found');
  return row;
}

export async function getStrategy(tx: Transaction, id: string): Promise<StrategyDetail> {
  const row = await loadStrategyRow(tx, id);
  const versions = await tx
    .select({
      id: strategyVersions.id,
      versionNo: strategyVersions.versionNo,
      definitionHash: strategyVersions.definitionHash,
      createdAt: strategyVersions.createdAt,
      capitalChange: strategyVersions.capitalChange,
    })
    .from(strategyVersions)
    .where(eq(strategyVersions.strategyId, id))
    .orderBy(desc(strategyVersions.versionNo));
  const history = await tx
    .select({
      fromStatus: strategyStatusChanges.fromStatus,
      toStatus: strategyStatusChanges.toStatus,
      versionNo: strategyVersions.versionNo,
      reason: strategyStatusChanges.reason,
      acknowledgedWarnings: strategyStatusChanges.acknowledgedWarnings,
      changedAt: strategyStatusChanges.changedAt,
    })
    .from(strategyStatusChanges)
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyStatusChanges.versionId))
    .where(eq(strategyStatusChanges.strategyId, id))
    .orderBy(desc(strategyStatusChanges.changedAt));

  const current = versions.find((v) => v.id === row.currentVersionId) ?? null;
  return {
    id: row.id,
    name: row.name,
    labNumber: row.labNumber,
    library: await strategyLibraryRecord(tx, row.libraryEntryId),
    sharedBy: await sharedProvenance(tx, row.receivedShareId),
    description: row.description,
    tags: row.tags,
    status: row.status,
    ...(await (async () => {
      const runs = (await activeRuns(tx, [row.id])).get(row.id) ?? [];
      return { run: runs[0] ?? null, runs, displayStatus: strategyDisplayStatus(row.status, runs) };
    })()),
    category: strategyCategory(parseStoredOrThrow(row.draftDefinition)),
    hasBeenActive: row.hasBeenActive,
    ...split(parseStoredOrThrow(row.draftDefinition)),
    definitionHash: row.draftHash,
    currentVersion: current,
    hasUnpublishedChanges: current?.definitionHash !== row.draftHash,
    versions,
    statusHistory: history,
    runHistory: await runHistoryOf(tx, row.id),
    baseCurrency: row.baseCurrency,
    timezone: row.timezone,
    defaultAccountId: row.defaultAccountId,
    dataRouteId: row.dataRouteId,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    rowVersion: row.rowVersion,
  };
}

/** An immutable version's definition, for the version history view. */
export async function getStrategyVersion(tx: Transaction, strategyId: string, versionNo: number) {
  await loadStrategyRow(tx, strategyId);
  const [v] = await tx
    .select()
    .from(strategyVersions)
    .where(
      and(eq(strategyVersions.strategyId, strategyId), eq(strategyVersions.versionNo, versionNo)),
    );
  if (!v) throw new StrategyError('not_found', 'Version not found');
  return {
    id: v.id,
    versionNo: v.versionNo,
    definitionHash: v.definitionHash,
    createdAt: v.createdAt,
    ...split(parseStoredOrThrow(v.definition)),
  };
}

// ---------------------------------------------------------------------------
// Validation context from the tenant's own instruments, accounts and feeds

export async function loadValidationContext(
  tx: Transaction,
  now = new Date(),
): Promise<ValidationContext> {
  const instrumentRows = await tx
    .select({
      id: instruments.id,
      symbol: instruments.symbol,
      assetClass: instruments.assetClass,
      lotSize: instruments.lotSize,
      venue: instruments.venue,
      shortable: instruments.shortable,
    })
    .from(instruments)
    // Option contracts are never a leg's instrument: legs name the underlying (ADR 0123).
    .where(ne(instruments.assetClass, 'option'));
  const accountRows = await tx
    .select({
      id: tradingAccounts.id,
      nickname: tradingAccounts.nickname,
      mode: tradingAccounts.mode,
      isActive: tradingAccounts.isActive,
      platformActive: brokerConnections.isActive,
      provider: brokerConnections.provider,
      capabilities: tradingAccounts.capabilities,
      optionsLevel: tradingAccounts.brokerOptionsLevel,
    })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId));
  const routeRows = await tx
    .select({ assetClass: dataRoutes.assetClass, dataType: dataRoutes.dataType })
    .from(dataRoutes)
    .innerJoin(dataFeedConnections, eq(dataFeedConnections.id, dataRoutes.primaryFeedId))
    .where(eq(dataFeedConnections.isActive, true));

  const routes = new Set(routeRows.map((r) => `${r.assetClass}:${r.dataType}`));
  // Without a price feed of their own, a member's prices come from the admin's (N237).
  if (!(await hasOwnFeed(tx, 'prices'))) for (const k of await sharedRouteKeys(tx)) routes.add(k);
  return {
    instruments: new Map<string, InstrumentInfo>(
      instrumentRows.map((i) => [
        i.id,
        {
          symbol: i.symbol,
          assetClass: i.assetClass,
          lotSize: i.lotSize,
          venue: i.venue,
          shortable: i.shortable,
        },
      ]),
    ),
    accounts: new Map<string, AccountInfo>(
      accountRows.map((a) => [
        a.id,
        {
          nickname: a.nickname,
          mode: a.mode,
          isActive: a.isActive && a.platformActive,
          dryRunOnly: a.mode === 'live' && signsInWithOAuth(a.provider),
          capabilities:
            a.optionsLevel === null
              ? (a.capabilities as AccountCapabilities)
              : { ...(a.capabilities as AccountCapabilities), optionsLevel: a.optionsLevel },
        },
      ]),
    ),
    optionsTradingEnabled: optionsTradingEnabled(),
    hasFeed: (assetClass, dataType) => routes.has(`${assetClass}:${dataType}`),
    hasCompanyFeed: (await usableFundamentalsFeed(tx)) !== undefined,
    options: {
      feedOn: (await activeOptionsFeed(tx)) !== undefined,
      universe: new Set((await listOptionUniverse(tx)).map((u) => u.underlyingId)),
    },
    demoInstrumentsRemoved: !demoDataEnabled(),
    now,
  };
}

/**
 * §2.8's Start warning: another run on the same account trades one of this
 * machine's instruments, and shared-account netting can refuse or split
 * orders that cross zero. Only with an account, i.e. when starting.
 */
async function withMachineStartChecks(
  tx: Transaction,
  strategyId: string,
  /** The instruments its targets hold (a state machine's states, a vol target's pair). */
  targets: string[],
  accountId: string | undefined,
  result: ValidationResult,
): Promise<ValidationResult> {
  if (!accountId || targets.length === 0) return result;
  const rows = await tx
    .selectDistinct({ symbol: instruments.symbol })
    .from(strategyRuntimes)
    .innerJoin(strategyInstruments, eq(strategyInstruments.strategyId, strategyRuntimes.strategyId))
    .innerJoin(instruments, eq(instruments.id, strategyInstruments.instrumentId))
    .where(
      and(
        eq(strategyRuntimes.accountId, accountId),
        ne(strategyRuntimes.status, 'stopped'),
        ne(strategyRuntimes.strategyId, strategyId),
        eq(strategyInstruments.role, 'order'),
        inArray(strategyInstruments.instrumentId, targets),
      ),
    );
  if (rows.length === 0) return result;
  const symbols = rows.map((r) => r.symbol).sort();
  return {
    ...result,
    warnings: [
      ...result.warnings,
      {
        severity: 'warning',
        code: 'machine_shared_account',
        message: `Another run on this account trades ${symbols.join(', ')}. On a shared account the broker nets positions, so a rebalance can be refused or split where holdings cross zero.`,
        path: ['machine', 'states'],
      },
    ],
  };
}

export interface LatestBacktest {
  runId: string;
  definitionHash: string;
  finishedAt: Date;
  createdAt: Date;
}

/**
 * The latest completed back test, for the activation gate (§7.4). A missing
 * or mismatched one is a warning to acknowledge on paper (§20 #12, proposed).
 */
async function latestBacktestFor(
  tx: Transaction,
  strategyId: string,
): Promise<LatestBacktest | null> {
  const [run] = await tx
    .select({
      runId: backtestRuns.id,
      definitionHash: backtestRuns.definitionHash,
      finishedAt: backtestRuns.finishedAt,
      createdAt: backtestRuns.createdAt,
    })
    .from(backtestRuns)
    .where(and(eq(backtestRuns.strategyId, strategyId), eq(backtestRuns.status, 'completed')))
    .orderBy(desc(backtestRuns.finishedAt))
    .limit(1);
  return run?.finishedAt ? { ...run, finishedAt: run.finishedAt } : null;
}

/**
 * Validates the saved draft. With `accountId`, the rules are checked as a run on that
 * account trades them (N308): every leg on that account, against its capabilities.
 */
/**
 * N787 (spec Dec 18 P2-8): the notes (the strategy's free text) checked against
 * its rules; each place they disagree is a warning.
 */
function withNotesCheck(
  result: ValidationResult,
  notes: string,
  def: StrategyDefinition,
  instruments: ReadonlyMap<string, { symbol: string }>,
): ValidationResult {
  const bySymbol = new Set([...instruments.values()].map((i) => i.symbol.toUpperCase()));
  const problems = notesProblems(notes, def, {
    of: (id) => instruments.get(id)?.symbol,
    known: (s) => bySymbol.has(s),
  });
  if (problems.length === 0) return result;
  return {
    ...result,
    warnings: [
      ...result.warnings,
      ...problems.map((p) => ({
        severity: 'warning' as const,
        code: p.code,
        message: p.message,
        path: ['description'],
      })),
    ],
  };
}

export async function validateStoredStrategy(
  tx: Transaction,
  id: string,
  accountId?: string,
  /**
   * The initial capital the Start dialog shows, when the person changed it
   * there: the checks then see the rules as Start would write them back
   * (§3.5 of the initial capital brief), so a back test made at the old
   * capital reads as out of date before the run starts, not after.
   */
  capital?: string,
): Promise<{
  validation: ValidationResult;
  definitionHash: string;
  backtest: LatestBacktest | null;
}> {
  const row = await loadStrategyRow(tx, id);
  const saved = parseStoredOrThrow(row.draftDefinition);
  const draft =
    capital !== undefined && !sameCapital(capital, capitalOf(saved))
      ? withStoredCapital(saved, capital)
      : saved;
  const hash = draft === saved ? row.draftHash : definitionHash(draft);
  const ctx = await loadValidationContext(tx);
  const backtest = await latestBacktestFor(tx, id);
  const full = {
    ...ctx,
    definitionHash: hash,
    backtest: backtest && {
      definitionHash: backtest.definitionHash,
      completedAt: backtest.finishedAt,
      dataEra: backtestDataEra(backtest.createdAt),
    },
  };
  // A state machine's orders always go to the run's account (§2.5): nothing to bind.
  return {
    validation: isMachineDefinition(draft)
      ? await withMachineStartChecks(
          tx,
          id,
          machineTargets(draft),
          accountId,
          validateMachine(draft, full),
        )
      : isVolTargetDefinition(draft)
        ? await withMachineStartChecks(
            tx,
            id,
            volTargetInstruments(draft),
            accountId,
            validateVolTarget(draft, full),
          )
        : withNotesCheck(
            validateStrategy(accountId ? bindDefinitionToAccount(draft, accountId) : draft, full),
            row.description,
            draft,
            ctx.instruments,
          ),
    definitionHash: hash,
    backtest,
  };
}

// ---------------------------------------------------------------------------
// Writing

async function rebuildInstrumentIndex(
  tx: Transaction,
  userId: string,
  strategyId: string,
  def: StoredDefinition,
) {
  await tx.delete(strategyInstruments).where(eq(strategyInstruments.strategyId, strategyId));
  const uses = isMachineDefinition(def)
    ? machineInstrumentUses(def)
    : isVolTargetDefinition(def)
      ? volTargetInstrumentUses(def)
      : collectInstrumentUses(def);
  if (uses.length === 0) return;
  // Unknown instrument ids stay in the draft as validation errors; only real ones are indexed.
  const known = new Set(
    (
      await tx
        .select({ id: instruments.id })
        .from(instruments)
        .where(inArray(instruments.id, [...new Set(uses.map((u) => u.instrumentId))]))
    ).map((r) => r.id),
  );
  const unique = new Map(
    uses
      .filter((u) => known.has(u.instrumentId))
      .map((u) => [`${u.instrumentId}:${u.phase}:${u.role}`, u]),
  );
  if (unique.size === 0) return;
  await tx.insert(strategyInstruments).values(
    [...unique.values()].map((u) => ({
      userId,
      strategyId,
      instrumentId: u.instrumentId,
      phase: u.phase,
      role: u.role,
    })),
  );
  // The auto-add rule (options data brief v2 §2): a US stock or ETF in a strategy
  // joins the options universe, so its recording and history rebuild start.
  await addOptionUnderlyings(tx, [...known]);
}

async function insertVersion(
  tx: Transaction,
  userId: string,
  strategyId: string,
  def: StoredDefinition,
  hash: string,
) {
  const [last] = await tx
    .select({ n: strategyVersions.versionNo, definition: strategyVersions.definition })
    .from(strategyVersions)
    .where(eq(strategyVersions.strategyId, strategyId))
    .orderBy(desc(strategyVersions.versionNo))
    .limit(1);
  // A version whose initial capital differs from the one before is marked as a
  // capital change in version history (N535, ADR 0148). A first version isn't.
  const capitalChange =
    last !== undefined && !sameCapital(storedCapitalOf(last.definition), capitalOf(def));
  const [version] = await tx
    .insert(strategyVersions)
    .values({
      userId,
      strategyId,
      versionNo: (last?.n ?? 0) + 1,
      schemaVersion: schemaVersionOf(def),
      definition: def,
      definitionHash: hash,
      category: strategyCategory(def),
      capitalChange,
      createdBy: userId,
    })
    .returning();
  if (!version) throw new Error('Failed to create version');
  return version;
}

/**
 * The immutable version holding the current draft, for a back test to pin
 * (§7.2). Reuses the current version, or any earlier one with the same rules,
 * before snapshotting a new one. Only the version pointer moves: the draft and
 * `rowVersion` stay as they are, so an editor open elsewhere isn't invalidated.
 */
export async function pinDraftVersion(tx: Transaction, userId: string, id: string) {
  const row = await loadStrategyRow(tx, id);
  const definition = parseStoredOrThrow(row.draftDefinition);
  const [existing] = await tx
    .select({ id: strategyVersions.id, versionNo: strategyVersions.versionNo })
    .from(strategyVersions)
    .where(
      and(eq(strategyVersions.strategyId, id), eq(strategyVersions.definitionHash, row.draftHash)),
    )
    .orderBy(desc(strategyVersions.versionNo))
    .limit(1);
  const version = existing ?? (await insertVersion(tx, userId, id, definition, row.draftHash));
  if (row.currentVersionId !== version.id) {
    await tx.update(strategies).set({ currentVersionId: version.id }).where(eq(strategies.id, id));
  }
  return { row, definition, versionId: version.id, versionNo: version.versionNo };
}

/** Updates the row if its version still matches; tells "gone" apart from "changed". */
async function updateRow(
  tx: Transaction,
  id: string,
  expectedRowVersion: number,
  values: Partial<typeof strategies.$inferInsert>,
) {
  const [row] = await tx
    .update(strategies)
    .set({ ...values, rowVersion: sql`${strategies.rowVersion} + 1` })
    .where(
      and(
        eq(strategies.id, id),
        eq(strategies.rowVersion, expectedRowVersion),
        isNull(strategies.deletedAt),
      ),
    )
    .returning();
  if (row) return row;
  await loadStrategyRow(tx, id); // throws not_found
  throw new StrategyError(
    'conflict',
    'This strategy was changed somewhere else. Reload to see the latest version.',
  );
}

export interface CreateStrategyInput {
  name: string;
  description?: string | undefined;
  tags?: string[] | undefined;
  definition?: unknown;
  /** The Library entry to link, or a new record (the default). */
  library?: LibraryChoice | undefined;
  /** Set only when accepting a share (ADR 0056): the share this copy comes from. */
  receivedShareId?: string | undefined;
}

export async function createStrategy(
  tx: Transaction,
  userId: string,
  input: CreateStrategyInput,
): Promise<StrategyDetail> {
  // O231: a strategy created with options legs starts with the trailing stop off.
  const parsed = input.definition === undefined ? undefined : parseStoredOrThrow(input.definition);
  const def: StoredDefinition =
    parsed === undefined
      ? createDefinition()
      : isAllocationDefinition(parsed)
        ? parsed
        : optionsTrailingStopDefault(undefined, parsed);
  await assertWithinLimit(tx, userId, 'savedStrategies');
  const [profile] = await tx.select().from(profiles).where(eq(profiles.userId, userId));
  // New strategies start on the Alpaca paper account when there is one.
  const accountId = await preferredLegAccountId(tx);
  const hash = definitionHash(def);
  const [row] = await tx
    .insert(strategies)
    .values({
      userId,
      name: input.name,
      description: input.description ?? '',
      tags: input.tags ?? [],
      draftDefinition: def,
      draftSchemaVersion: schemaVersionOf(def),
      draftHash: hash,
      category: strategyCategory(def),
      baseCurrency: profile?.baseCurrency ?? 'USD',
      timezone: profile?.timezone ?? 'America/New_York',
      defaultAccountId: accountId,
      receivedShareId: input.receivedShareId ?? null,
    })
    .returning({ id: strategies.id });
  if (!row) throw new Error('Failed to create strategy');
  await rebuildInstrumentIndex(tx, userId, row.id, def);
  // Its Library record and number, in this transaction (ADR 0054).
  await applyLibraryChoice(tx, userId, row.id, input.library);
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'strategy.created',
    resourceType: 'strategy',
    resourceId: row.id,
    afterRef: hash,
  });
  return getStrategy(tx, row.id);
}

export interface UpdateStrategyInput {
  rowVersion: number;
  name?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  definition?: unknown;
  archived?: boolean | undefined;
  /** Moves between Created and Under testing. Start and stop have their own calls. */
  status?: 'created' | 'under_testing' | undefined;
  /** The builder's Library entry picker: link an entry or start a new record (ADR 0054). */
  library?: LibraryChoice | undefined;
}

/**
 * N1000 (ADR 0261): a strategy of a sealed research family keeps its seal. Taking it off, or
 * moving its first sealed day later, is refused; moving it earlier seals more and is allowed.
 */
export function researchSealChange(previous: unknown, next: unknown): string | undefined {
  const sealOf = (d: unknown) =>
    d && typeof d === 'object' && 'research' in d
      ? (d as { research?: { family: string; sealedFrom: string } }).research
      : undefined;
  const before = sealOf(previous);
  if (!before) return undefined;
  const after = sealOf(next);
  if (!after || after.sealedFrom > before.sealedFrom)
    return `This strategy belongs to the ${before.family} research, sealed from ${before.sealedFrom}: the seal can't be removed or moved later`;
  return undefined;
}

export async function updateStrategy(
  tx: Transaction,
  userId: string,
  id: string,
  input: UpdateStrategyInput,
): Promise<StrategyDetail> {
  const before = await loadStrategyRow(tx, id);
  const values: Partial<typeof strategies.$inferInsert> = {};
  const changed: string[] = [];

  if (input.name !== undefined && input.name !== before.name) {
    values.name = input.name;
    changed.push('name');
  }
  if (input.description !== undefined && input.description !== before.description) {
    values.description = input.description;
    changed.push('description');
  }
  if (input.tags !== undefined && input.tags.join('\u0000') !== before.tags.join('\u0000')) {
    values.tags = input.tags;
    changed.push('tags');
  }

  let def: StoredDefinition | undefined;
  let hash = before.draftHash;
  if (input.definition !== undefined) {
    const previous = parseStoredOrThrow(before.draftDefinition);
    const next = parseStoredOrThrow(input.definition);
    // A strategy keeps its form (ADR 0124): a state machine is never saved over a rules one.
    if (formOf(previous) !== formOf(next))
      throw new StrategyError(
        'invalid_definition',
        isMachineDefinition(previous)
          ? 'This is a state-machine strategy: save a state machine'
          : isVolTargetDefinition(previous)
            ? 'This is a vol-target strategy: save a vol-target allocation'
            : 'This is a rules strategy: a state machine or vol target is a new strategy',
      );
    // N1000 (ADR 0261): a sealed research family's seal stays, and its sealed days never shrink.
    const sealProblem = researchSealChange(previous, next);
    if (sealProblem) throw new StrategyError('invalid_definition', sealProblem);
    // O231: gaining a first options leg turns an untouched 1% trailing stop off.
    def =
      isAllocationDefinition(next) || isAllocationDefinition(previous)
        ? next
        : optionsTrailingStopDefault(previous, next);
    // N776: the rules sent back as they are (an agent's get_strategy, then a save of
    // its name) are no change, even where the stored draft predates a parse default.
    const change = capitalChangeOf(previous, def);
    if (change.kind === 'none') def = previous;
    // A bare initialCapital edit saves the way the editor's does (default limits follow it).
    if (change.kind === 'capital') def = change.definition;
    hash = definitionHash(def);
    if (hash !== before.draftHash && change.kind !== 'none') {
      // A running strategy's rules are locked, except its initial capital (D-e, N535): that
      // change becomes a new version below, and its live runs stay on theirs.
      if (before.status === 'actively_executing' && change.kind === 'rules') {
        throw new StrategyError('invalid_state', runningRulesMessage(change.parts), {
          reason: 'running_rules_locked',
          parts: change.parts,
        });
      }
      values.draftDefinition = def;
      values.draftSchemaVersion = schemaVersionOf(def);
      values.draftHash = hash;
      // Recomputed from the draft on every change (N412).
      values.category = strategyCategory(def);
      changed.push('definition');
    }
  }

  if (input.archived !== undefined && input.archived !== (before.archivedAt !== null)) {
    if (input.archived && before.status === 'actively_executing') {
      throw new StrategyError('invalid_state', 'Stop this strategy before archiving it');
    }
    values.archivedAt = input.archived ? new Date() : null;
    changed.push(input.archived ? 'archived' : 'unarchived');
  }

  let statusChange: { from: StrategyStatus; to: StrategyStatus } | undefined;
  if (input.status !== undefined && input.status !== before.status) {
    const plan = planTransition({ from: before.status, to: input.status });
    if (!plan.ok) throw new StrategyError('transition_blocked', plan.message, plan);
    values.status = input.status;
    statusChange = { from: before.status, to: input.status };
  }

  if (changed.length === 0 && !statusChange) {
    if (before.rowVersion !== input.rowVersion) {
      throw new StrategyError(
        'conflict',
        'This strategy was changed somewhere else. Reload to see the latest version.',
      );
    }
    if (input.library) await applyLibraryChoice(tx, userId, id, input.library);
    return getStrategy(tx, id);
  }

  // After a strategy has run, changed rules become a new immutable version (§6.2).
  let versionId: string | undefined;
  if (def && changed.includes('definition') && before.hasBeenActive) {
    const version = await insertVersion(tx, userId, id, def, hash);
    values.currentVersionId = version.id;
    versionId = version.id;
  }

  await updateRow(tx, id, input.rowVersion, values);
  if (def && changed.includes('definition')) await rebuildInstrumentIndex(tx, userId, id, def);
  // A save of the strategy itself (not only a status or archive change) gets it
  // its Library record if it has none yet (ADR 0054, brief D3 and D9).
  const saved = changed.some((c) => c !== 'archived' && c !== 'unarchived');
  if (input.library || saved) await applyLibraryChoice(tx, userId, id, input.library);
  if (statusChange) {
    await tx.insert(strategyStatusChanges).values({
      userId,
      strategyId: id,
      fromStatus: statusChange.from,
      toStatus: statusChange.to,
    });
  }
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: statusChange && changed.length === 0 ? 'strategy.status_changed' : 'strategy.updated',
    resourceType: 'strategy',
    resourceId: id,
    beforeRef: before.draftHash,
    afterRef: hash,
    context: {
      changed,
      ...(statusChange ? { fromStatus: statusChange.from, toStatus: statusChange.to } : {}),
      ...(versionId ? { versionId } : {}),
    },
  });
  return getStrategy(tx, id);
}

/** One strategy a bulk archive or restore named (N727). */
export interface BulkArchiveEntry {
  id: string;
  labNumber: string | null;
  name: string;
}

/** What a bulk archive or restore did (N727, ADR 0201). */
export interface BulkArchiveResult {
  /** Archived (or restored) by this call. */
  changed: BulkArchiveEntry[];
  /** Left as they were, each with why: still running, already so, or not found. */
  skipped: (BulkArchiveEntry & { reason: 'running' | 'unchanged' | 'not_found' })[];
}

/**
 * Archives or restores several strategies at once (N727, ADR 0201). Archiving
 * means what it means for one strategy (updateStrategy): reversible by Restore
 * and refused while the strategy is actively executing. A running strategy in
 * the selection is skipped and named, never archived, and never fails the rest.
 * Each change is its own `strategy.updated` audit record, as a row click writes.
 */
export async function setStrategiesArchived(
  tx: Transaction,
  userId: string,
  ids: string[],
  archived: boolean,
): Promise<BulkArchiveResult> {
  const unique = [...new Set(ids)];
  const rows =
    unique.length === 0
      ? []
      : await tx
          .select({
            id: strategies.id,
            name: strategies.name,
            labNumber: strategies.labNumber,
            status: strategies.status,
            archivedAt: strategies.archivedAt,
            draftHash: strategies.draftHash,
          })
          .from(strategies)
          .where(and(inArray(strategies.id, unique), isNull(strategies.deletedAt)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const result: BulkArchiveResult = { changed: [], skipped: [] };
  const eligible: typeof rows = [];
  for (const id of unique) {
    const row = byId.get(id);
    if (!row) {
      result.skipped.push({ id, labNumber: null, name: '', reason: 'not_found' });
      continue;
    }
    const entry = { id: row.id, labNumber: row.labNumber, name: row.name };
    if ((row.archivedAt !== null) === archived) {
      result.skipped.push({ ...entry, reason: 'unchanged' });
    } else if (archived && row.status === 'actively_executing') {
      result.skipped.push({ ...entry, reason: 'running' });
    } else {
      eligible.push(row);
    }
  }
  if (eligible.length === 0) return result;

  // The running check is repeated in the update itself, so a strategy started
  // between the read and the write is still never archived.
  const updated = await tx
    .update(strategies)
    .set({
      archivedAt: archived ? new Date() : null,
      rowVersion: sql`${strategies.rowVersion} + 1`,
    })
    .where(
      and(
        inArray(
          strategies.id,
          eligible.map((r) => r.id),
        ),
        isNull(strategies.deletedAt),
        archived ? isNull(strategies.archivedAt) : isNotNull(strategies.archivedAt),
        ...(archived ? [ne(strategies.status, 'actively_executing')] : []),
      ),
    )
    .returning({ id: strategies.id });
  const done = new Set(updated.map((u) => u.id));
  for (const row of eligible) {
    const entry = { id: row.id, labNumber: row.labNumber, name: row.name };
    if (!done.has(row.id)) {
      result.skipped.push({ ...entry, reason: archived ? 'running' : 'unchanged' });
      continue;
    }
    result.changed.push(entry);
    await recordAudit(tx, {
      userId,
      actorType: 'user',
      action: 'strategy.updated',
      resourceType: 'strategy',
      resourceId: row.id,
      beforeRef: row.draftHash,
      afterRef: row.draftHash,
      context: { changed: [archived ? 'archived' : 'unarchived'], bulk: true },
    });
  }
  return result;
}

/** Snapshots the draft as a new immutable version, unless it equals the current one. */
export async function publishVersion(
  tx: Transaction,
  userId: string,
  id: string,
  input: { rowVersion: number },
): Promise<{ strategy: StrategyDetail; created: boolean }> {
  const row = await loadStrategyRow(tx, id);
  const current = row.currentVersionId
    ? (
        await tx
          .select({ hash: strategyVersions.definitionHash })
          .from(strategyVersions)
          .where(eq(strategyVersions.id, row.currentVersionId))
      )[0]
    : undefined;
  if (current?.hash === row.draftHash) {
    if (row.rowVersion !== input.rowVersion) {
      throw new StrategyError(
        'conflict',
        'This strategy was changed somewhere else. Reload to see the latest version.',
      );
    }
    return { strategy: await getStrategy(tx, id), created: false };
  }
  const def = parseStoredOrThrow(row.draftDefinition);
  const version = await insertVersion(tx, userId, id, def, row.draftHash);
  await updateRow(tx, id, input.rowVersion, { currentVersionId: version.id });
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'strategy.version_published',
    resourceType: 'strategy',
    resourceId: id,
    afterRef: row.draftHash,
    context: { versionId: version.id, versionNo: version.versionNo },
  });
  return { strategy: await getStrategy(tx, id), created: true };
}

export async function duplicateStrategy(
  tx: Transaction,
  userId: string,
  id: string,
  input: { name?: string | undefined; description?: string | undefined } = {},
): Promise<StrategyDetail> {
  const source = await loadStrategyRow(tx, id);
  const name = input.name ?? `Copy of ${source.name}`.slice(0, 120);
  // A copy refers to the same theory as its source (ADR 0071), if any.
  const theory = await strategyLibraryRecord(tx, source.libraryEntryId);
  const copy = await createStrategy(tx, userId, {
    name,
    // N787 (spec Dec 18 P2-8): notes carried over unchanged are marked as copied
    // (a warning until edited); notes typed for the copy are its own.
    description:
      input.description === undefined || input.description.trim() === source.description.trim()
        ? copiedNotes(source.labNumber ?? source.name, source.description)
        : input.description,
    tags: source.tags,
    definition: source.draftDefinition,
    ...(theory?.status === 'registered'
      ? { library: { kind: 'entry' as const, registrationNumber: theory.registrationNumber } }
      : {}),
  });
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'strategy.duplicated',
    resourceType: 'strategy',
    resourceId: copy.id,
    beforeRef: source.draftHash,
    context: { sourceId: id },
  });
  return copy;
}

export async function deleteStrategy(
  tx: Transaction,
  userId: string,
  id: string,
  input: { rowVersion: number },
): Promise<void> {
  const row = await loadStrategyRow(tx, id);
  if (row.status === 'actively_executing') {
    throw new StrategyError('invalid_state', 'Stop this strategy before deleting it');
  }
  await updateRow(tx, id, input.rowVersion, { deletedAt: new Date() });
  await tx.delete(strategyInstruments).where(eq(strategyInstruments.strategyId, id));
  await unlinkDeletedStrategy(tx, userId, row);
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'strategy.deleted',
    resourceType: 'strategy',
    resourceId: id,
    beforeRef: row.draftHash,
  });
}

export interface StartStrategyInput {
  rowVersion: number;
  /** N672: the surface the person started it through, kept on the record. */
  via?: RunSurfaceDetail | undefined;
  acknowledgedWarnings?: readonly string[] | undefined;
  /** N771: warnings acknowledged with the person's reason; their codes count as acknowledged. */
  acknowledgements?: readonly { code: string; reason: string }[] | undefined;
  confirmed?: boolean | undefined;
  /**
   * The account the run trades on (N308). Defaults to the account the strategy's legs
   * name. A strategy already running on other accounts gets one more run.
   */
  accountId?: string | undefined;
  /**
   * A live account's own confirmation (ADR 0109), separate from paper: the person saw the
   * strategy, the account and its limits and chose real money. Required to start live.
   */
  liveConfirmed?: boolean | undefined;
  /** The mode the person chose; it must be the account's (ADR 0109). Paper when absent. */
  mode?: 'paper' | 'live' | undefined;
  /** The run's starting capital in dollars (N400); `DEFAULT_STARTING_CAPITAL` when absent. */
  startingCapital?: string | undefined;
  /**
   * N772 (spec Dec 18 Q3): the New York date the run stops itself after; null for
   * none. When absent, a strategy tagged test gets 7 days and others none.
   */
  runUntil?: string | null | undefined;
  /** N772: the run stops itself once its first cycle has closed. */
  stopAfterFirstCycle?: boolean | undefined;
  /** The time the run starts (tests); now when absent. */
  now?: Date | undefined;
}

/** The account a run starts on: the one asked for, else the legs', checked (N308). */
async function runAccountFor(
  tx: Transaction,
  draft: unknown,
  requested: string | undefined,
): Promise<{ id: string; nickname: string; mode: 'paper' | 'live' }> {
  const wanted = requested ?? legsAccount(draft) ?? (await preferredLegAccountId(tx));
  if (!wanted) {
    throw new StrategyError('transition_blocked', 'Add a trading account before starting', {
      reason: 'no_account',
      details: [],
    });
  }
  const [account] = await tx
    .select({
      id: tradingAccounts.id,
      nickname: tradingAccounts.nickname,
      mode: tradingAccounts.mode,
      isActive: tradingAccounts.isActive,
      platformActive: brokerConnections.isActive,
    })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(eq(tradingAccounts.id, wanted));
  if (!account) {
    throw new StrategyError('transition_blocked', 'Choose one of your trading accounts', {
      reason: 'unknown_account',
      details: [],
    });
  }
  if (!account.isActive || !account.platformActive) {
    throw new StrategyError(
      'transition_blocked',
      `${account.nickname} is turned off. Turn it on in Settings › Accounts, or choose another account`,
      { reason: 'account_off', details: [] },
    );
  }
  // A halted account starts nothing until the halt ends (ADR 0107).
  const halt = await accountHalt(tx, account.id);
  if (halt) {
    throw new StrategyError('transition_blocked', haltText(account.nickname, halt), {
      reason: 'account_halted',
      details: [],
    });
  }
  // A Hard error holding entries starts nothing new on the account (N606, ADR 0159).
  const hold = await accountEntryHold(tx, account.id);
  if (hold) {
    throw new StrategyError(
      'transition_blocked',
      `${account.nickname} can't start new runs: ${hold.reason} Resolve it once the account is back under its line.`,
      { reason: 'account_held', details: [] },
    );
  }
  return { id: account.id, nickname: account.nickname, mode: account.mode };
}

/**
 * Starts a strategy on paper, as a run on one account (N308). Requires a clean
 * validation for that account, every warning acknowledged and explicit confirmation,
 * and pins an immutable version (§6.3, §6.10). A strategy already actively executing
 * gets one more run, on another account, pinned to the same version; its other runs
 * are not touched.
 */
/** The definition hash of a strategy's current version, if it has one. */
async function currentVersionHash(
  tx: Transaction,
  versionId: string | null,
): Promise<string | undefined> {
  if (!versionId) return undefined;
  const [v] = await tx
    .select({ hash: strategyVersions.definitionHash })
    .from(strategyVersions)
    .where(eq(strategyVersions.id, versionId));
  return v?.hash;
}

/**
 * N781: what the Start checks read from the account: its equity (the broker's
 * when known, else the app's latest valuation, else its starting equity), the
 * allocation headroom, and the extra symbols that need a daily loss limit.
 */
export async function accountGuardrails(
  tx: Transaction,
  accountId: string,
): Promise<{ equity: string | null; headroomPct: string; lossLimitSymbols: string[] }> {
  const [a] = await tx
    .select({
      brokerEquity: tradingAccounts.brokerEquity,
      startingEquity: tradingAccounts.startingEquity,
      headroomPct: tradingAccounts.allocationHeadroomPct,
      lossLimitSymbols: tradingAccounts.lossLimitSymbols,
    })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.id, accountId));
  if (!a) return { equity: null, headroomPct: '100', lossLimitSymbols: [] };
  let equity = a.brokerEquity;
  if (!equity) {
    const [v] = await tx
      .select({ appEquity: accountValuations.appEquity })
      .from(accountValuations)
      .where(eq(accountValuations.accountId, accountId))
      .orderBy(desc(accountValuations.sessionDate))
      .limit(1);
    equity = v?.appEquity ?? a.startingEquity;
  }
  return { equity, headroomPct: a.headroomPct, lossLimitSymbols: a.lossLimitSymbols };
}

/** N781: the allocation (starting capital) of each run on the account that isn't stopped. */
export async function accountAllocations(
  tx: Transaction,
  accountId: string,
  exceptStrategyId?: string,
): Promise<AllocationRun[]> {
  const rows = await tx
    .select({
      name: strategies.name,
      labNumber: strategies.labNumber,
      capital: strategyRuntimes.startingCapital,
    })
    .from(strategyRuntimes)
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(
      and(
        eq(strategyRuntimes.accountId, accountId),
        ne(strategyRuntimes.status, 'stopped'),
        exceptStrategyId ? ne(strategyRuntimes.strategyId, exceptStrategyId) : undefined,
      ),
    )
    .orderBy(strategies.labNumber);
  return rows.map((r) => ({ label: r.labNumber ?? r.name, capital: r.capital }));
}

/** N781: the symbols a definition places orders in (not those it only reads). */
async function orderedSymbols(tx: Transaction, def: StoredDefinition): Promise<string[]> {
  const ids = new Set<string>();
  if (isMachineDefinition(def)) {
    for (const u of machineInstrumentUses(def)) if (u.role === 'order') ids.add(u.instrumentId);
  } else if (isVolTargetDefinition(def)) {
    for (const id of volTargetInstruments(def)) ids.add(id);
  } else {
    for (const u of collectInstrumentUses(def)) if (u.role === 'order') ids.add(u.instrumentId);
    if (def.trade.kind === 'group' && def.trade.universe.type !== 'builtin')
      for (const i of def.trade.universe.instrumentIds) ids.add(i);
  }
  if (ids.size === 0) return [];
  const rows = await tx
    .select({ symbol: instruments.symbol })
    .from(instruments)
    .where(inArray(instruments.id, [...ids]));
  return rows.map((r) => r.symbol);
}

/** N780/N781: the account budget and the daily loss limit rule, as Start judges them. */
export interface StartGuards {
  allocation: AllocationResult | null;
  lossLimit: { required: boolean; problem: string | null };
  sellsOptions: boolean;
}

export async function startGuards(
  tx: Transaction,
  strategyId: string,
  def: StoredDefinition,
  accountId: string,
  startingCapital: string,
): Promise<StartGuards> {
  const guard = await accountGuardrails(tx, accountId);
  const sells = !isAllocationDefinition(def) && sellsOptions(def);
  const rule = {
    sellsOptions: sells,
    symbols: await orderedSymbols(tx, def),
    extra: guard.lossLimitSymbols,
  };
  const allocation = guard.equity
    ? allocationBudget({
        equity: guard.equity,
        headroomPct: guard.headroomPct,
        running: await accountAllocations(tx, accountId, strategyId),
        adding: startingCapital,
      })
    : null;
  return {
    allocation,
    lossLimit: {
      required: lossLimitRequirement({ ...rule, dailyLossLimit: undefined }) !== null,
      problem: lossLimitRequirement({ ...rule, dailyLossLimit: strategyDailyLossLimit(def) }),
    },
    sellsOptions: sells,
  };
}

/** N781: the guards for a start on the account, at this capital (the strategy's own when absent). */
export async function startGuardsFor(
  tx: Transaction,
  id: string,
  accountId: string,
  capital?: string | undefined,
): Promise<StartGuards> {
  const row = await loadStrategyRow(tx, id);
  const def = parseStoredOrThrow(row.draftDefinition);
  return startGuards(tx, id, def, accountId, capital ?? capitalOf(def));
}

/**
 * N781 (spec Dec 18 P1-3): the pre-start checklist for a start on the account
 * (the strategy's own when none is named), at its initial capital, with the
 * run-until date a start would get unless one is given.
 */
export async function strategyStartChecklist(
  tx: Transaction,
  id: string,
  input: {
    accountId?: string | undefined;
    runUntil?: string | null | undefined;
    stopAfterFirstCycle?: boolean | undefined;
    now?: Date | undefined;
  } = {},
): Promise<ChecklistItem[]> {
  const row = await loadStrategyRow(tx, id);
  const def = parseStoredOrThrow(row.draftDefinition);
  let accountId: string | null = null;
  try {
    accountId = (await runAccountFor(tx, row.draftDefinition, input.accountId)).id;
  } catch {
    accountId = null;
  }
  const { validation } = await validateStoredStrategy(tx, id, accountId ?? undefined);
  const runUntil =
    input.runUntil === undefined
      ? defaultRunUntilDate(row.tags, input.now ?? new Date())
      : input.runUntil;
  const extra = runUntilWarning({
    tags: row.tags,
    runUntil,
    stopAfterFirstCycle: input.stopAfterFirstCycle,
  });
  const guards = accountId ? await startGuards(tx, id, def, accountId, capitalOf(def)) : null;
  return startChecklist({
    warnings: [...validation.warnings, ...(extra ? [extra] : [])],
    allocation: guards?.allocation ?? null,
    lossLimit: guards?.lossLimit ?? { required: false, problem: null },
    sellsOptions: guards?.sellsOptions ?? false,
    test: isTestStrategy(row.tags),
  });
}

export async function startStrategy(
  tx: Transaction,
  userId: string,
  id: string,
  input: StartStrategyInput,
): Promise<StrategyDetail> {
  let row = await loadStrategyRow(tx, id);
  if (row.archivedAt)
    throw new StrategyError('invalid_state', 'Restore this strategy before starting it');
  // N784 (spec Dec 18 P2-5): an unrenamed copy can't start.
  const copyName = copyNameProblem(row.name);
  if (copyName)
    throw new StrategyError('transition_blocked', copyName, {
      reason: 'copy_not_renamed',
      details: [copyName],
    });
  // The definition's initial capital, unless the Start dialog changed it (N535, ADR 0148).
  const savedDef = parseStoredOrThrow(row.draftDefinition);
  // N1005 (ADR 0266): bracket execution runs in back tests only; paper and live refuse it here,
  // on every start path, as well as in the validation Start needs clean.
  if ('bracket' in savedDef && savedDef.bracket)
    throw new StrategyError('transition_blocked', BRACKET_BACKTEST_ONLY_MESSAGE, {
      reason: 'bracket_backtest_only',
      details: [BRACKET_BACKTEST_ONLY_MESSAGE],
    });
  let startingCapital: string;
  try {
    startingCapital =
      input.startingCapital === undefined
        ? capitalOf(savedDef)
        : startingCapitalOf(input.startingCapital);
  } catch (error) {
    throw new StrategyError('transition_blocked', (error as Error).message, {
      reason: 'starting_capital',
    });
  } // N772: when the run stops itself. A test strategy gets 7 days unless the person chose.
  const startedAt = input.now ?? new Date();
  const runUntilDay =
    input.runUntil === undefined ? defaultRunUntilDate(row.tags, startedAt) : input.runUntil;
  const runUntilRefused = runUntilDay ? runUntilProblem(runUntilDay, startedAt) : null;
  if (runUntilRefused)
    throw new StrategyError('transition_blocked', runUntilRefused, { reason: 'run_until' });
  const limits = {
    runUntil: runUntilDay ? runUntilInstant(runUntilDay) : null,
    stopAfterFirstCycle: input.stopAfterFirstCycle === true,
  };

  const account = await runAccountFor(tx, row.draftDefinition, input.accountId);
  if ((input.mode ?? 'paper') !== account.mode) {
    throw new StrategyError(
      'transition_blocked',
      account.mode === 'live'
        ? `${account.nickname} is a live account: start it with the live confirmation`
        : `${account.nickname} is a paper account`,
      { reason: 'mode_mismatch', details: [] },
    );
  }
  // N958 (ADR 0241): a live TradeStation run starts in its dry run, whose orders go to the
  // simulator, so it needs no live switch; sending for real is a separate step.
  const dryRun = account.mode === 'live' && (await accountSignsInWithOAuth(tx, account.id));
  if (account.mode === 'live') {
    // The live gate (ADR 0109): the server's flag, a real-time feed, its own confirmation.
    const problem = await liveStartProblem(tx, account.id, id, { dryRun });
    if (problem) {
      throw new StrategyError('transition_blocked', problem.message, {
        reason: problem.reason,
        details: [],
      });
    }
    if (input.accountId !== account.id || input.liveConfirmed !== true) {
      throw new StrategyError(
        'transition_blocked',
        `Confirm that this run trades real money on ${account.nickname}`,
        { reason: 'live_unconfirmed', details: [] },
      );
    }
  }
  // Options runs and stock/ETF runs never share an account, and options runs
  // start only where options can trade (options brief v0.2 §§5.4–5.6, ADR 0123).
  const stored = parseStoredOrThrow(row.draftDefinition);
  const machine = isAllocationDefinition(stored);
  const optionUses = machine ? [] : optionsUses(stored);
  const optionsProblem = optionsStartProblem({
    uses: optionUses,
    account: await optionsAccountView(tx, account.id),
    enabled: optionsTradingEnabled(),
  });
  if (optionsProblem) {
    throw new StrategyError('transition_blocked', optionsProblem.message, {
      reason: optionsProblem.reason,
      details: [],
    });
  }
  // N560 (ADR 0154): an undefined-risk set can't run; Alpaca accepts no uncovered short options.
  if (!machine && hasUndefinedRisk(stored)) {
    throw new StrategyError('transition_blocked', UNDEFINED_RISK_START_REFUSAL, {
      reason: 'undefined_risk',
      details: [],
    });
  }
  // N781 (spec Dec 18 P1-2): a strategy that sells options or trades a leveraged or
  // volatility ETF needs its own daily loss limit; the runs on the account fit its budget.
  const guards = await startGuards(tx, id, stored, account.id, startingCapital);
  if (guards.lossLimit.problem) {
    throw new StrategyError('transition_blocked', guards.lossLimit.problem, {
      reason: 'loss_limit_required',
      details: [guards.lossLimit.problem],
    });
  }
  if (guards.allocation && !guards.allocation.ok) {
    throw new StrategyError('transition_blocked', guards.allocation.message, {
      reason: 'allocation_budget',
      details: [guards.allocation.message],
    });
  }
  // O276: a Wheel is the only run on its account trading its stock (ADR 0126).
  // ADR 0169: state-machine runs count on both sides of the check.
  const wheelProblem = await wheelAccountProblem(tx, {
    strategyId: id,
    accountId: account.id,
    definition: stored,
  });
  if (wheelProblem) {
    throw new StrategyError('transition_blocked', wheelProblem, {
      reason: 'wheel_shared_stock',
      details: [],
    });
  }
  // N932 (ADR 0234): on an account taking stocks and options together, an
  // options run never shares its stock with another options run (N933).
  const mixedProblem = await mixedAccountProblem(tx, {
    strategyId: id,
    accountId: account.id,
    definition: stored,
  });
  if (mixedProblem) {
    throw new StrategyError('transition_blocked', mixedProblem, {
      reason: 'mixed_shared_stock',
      details: [],
    });
  }
  const adding = row.status === 'actively_executing';
  if (adding) {
    const [existing] = await tx
      .select({ id: strategyRuntimes.id })
      .from(strategyRuntimes)
      .where(
        and(
          eq(strategyRuntimes.strategyId, id),
          eq(strategyRuntimes.accountId, account.id),
          ne(strategyRuntimes.status, 'stopped'),
        ),
      );
    if (existing) {
      throw new StrategyError(
        'transition_blocked',
        `This strategy already runs on ${account.nickname}`,
        { reason: 'already_running', details: [] },
      );
    }
    if (row.rowVersion !== input.rowVersion) {
      throw new StrategyError(
        'conflict',
        'This strategy was changed somewhere else. Reload to see the latest version.',
      );
    }
  }
  // A capital changed at Start overrides the definition's (§3.5, N535): the draft takes
  // it (with any limits still at their defaults, D-f), and the version step below makes
  // the new version the run binds. Beside a live run this is the one change allowed
  // (D-e): those runs keep their version and their captured capital.
  let expectedRowVersion = input.rowVersion;
  let capitalWrittenBack = false;
  /** The definition the new version holds: the draft, with the Start capital when it changed. */
  let runDef: StoredDefinition = stored;
  if (!sameCapital(startingCapital, capitalOf(savedDef))) {
    if (adding && (await currentVersionHash(tx, row.currentVersionId)) !== row.draftHash) {
      throw new StrategyError('invalid_state', 'Stop this strategy before changing its rules');
    }
    const next = withStoredCapital(savedDef, startingCapital);
    row = await updateRow(tx, id, input.rowVersion, {
      draftDefinition: next,
      draftSchemaVersion: schemaVersionOf(next),
      draftHash: definitionHash(next),
      category: strategyCategory(next),
    });
    expectedRowVersion = row.rowVersion;
    capitalWrittenBack = true;
    runDef = next;
  }
  const { validation, backtest } = await validateStoredStrategy(tx, id, account.id);
  // N781 (spec Dec 18 P1-3): a test strategy that would run without an end is acknowledged.
  const noEnd = runUntilWarning({
    tags: row.tags,
    runUntil: runUntilDay,
    stopAfterFirstCycle: limits.stopAfterFirstCycle,
  });
  if (noEnd) validation.warnings.push(noEnd);
  const plan = planTransition({
    // Another run starts from the same checks as a first start (N308).
    from: adding ? 'off' : row.status,
    to: 'actively_executing',
    validation,
    acknowledgedWarnings: [
      ...(input.acknowledgedWarnings ?? []),
      ...(input.acknowledgements ?? []).map((a) => a.code),
    ],
    confirmed: input.confirmed ?? false,
  });
  if (!plan.ok) {
    throw new StrategyError('transition_blocked', plan.message, {
      reason: plan.reason,
      details: plan.details ?? [],
      validation,
    });
  }
  // A paper run keeps its bars loaded between passes: only how many is limited (ADR 0087).
  // A state machine reads a few daily series of its signal instruments (§2.5); no group.
  const blocker = machine
    ? undefined
    : paperWorkloadProblem(stored, groupMemberCount(stored), nyDate(new Date()));
  if (blocker) {
    throw new StrategyError('transition_blocked', blocker, {
      reason: 'paper_workload',
      details: [blocker],
      validation,
    });
  }
  // The plan counts strategies; another run of a running one adds none (N308).
  if (!adding) await assertWithinLimit(tx, userId, 'activeStrategies');

  let versionId = row.currentVersionId;
  if ((await currentVersionHash(tx, versionId)) !== row.draftHash) {
    if (adding && !capitalWrittenBack) {
      // Rules can't change while it runs, so this only happens with a stale draft.
      throw new StrategyError('invalid_state', 'Stop this strategy before changing its rules');
    }
    const version = await insertVersion(tx, userId, id, runDef, row.draftHash);
    versionId = version.id;
  }
  const acknowledged = [...new Set(validation.warnings.map((w) => w.code))];
  // N771: each acknowledged warning with the reason given for it, for the history.
  const reasons = new Map((input.acknowledgements ?? []).map((a) => [a.code, a.reason.trim()]));
  const acknowledgements = acknowledged.map((code) => ({
    code,
    message: validation.warnings.find((w) => w.code === code)?.message ?? code,
    reason: reasons.get(code) || null,
  }));

  if (!adding) {
    await updateRow(tx, id, expectedRowVersion, {
      status: 'actively_executing',
      hasBeenActive: true,
      currentVersionId: versionId,
    });
  } else if (versionId !== row.currentVersionId) {
    // The capital-only version the new run binds becomes the strategy's current one;
    // the live runs stay on theirs (D-e).
    await tx.update(strategies).set({ currentVersionId: versionId }).where(eq(strategies.id, id));
  }
  if (!versionId) throw new StrategyError('invalid_state', 'The strategy has no version to run');
  // The worker picks the runtime up on its next poll (§8.1).
  const runtimeId = await createRuntime(
    tx,
    userId,
    id,
    versionId,
    account.id,
    account.mode,
    optionUses.length > 0,
    startingCapital,
    limits,
    dryRun,
  );
  if (!adding) {
    await tx.insert(strategyStatusChanges).values({
      userId,
      strategyId: id,
      fromStatus: row.status,
      toStatus: 'actively_executing',
      versionId,
      acknowledgedWarnings: acknowledged,
    });
  }
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: adding ? 'strategy.run_started' : 'strategy.started',
    resourceType: 'strategy',
    resourceId: id,
    afterRef: row.draftHash,
    context: {
      mode: account.mode,
      versionId,
      fromStatus: row.status,
      acknowledgedWarnings: acknowledged,
      acknowledgements,
      latestBacktestId: backtest?.runId ?? null,
      runtimeId,
      accountId: account.id,
      accountName: account.nickname,
      startingCapital,
      capitalWrittenBack,
      runUntil: runUntilDay,
      stopAfterFirstCycle: limits.stopAfterFirstCycle,
      actor: await personActor(tx, userId, input.via),
    },
  });
  await notify(tx, {
    userId,
    kind: 'strategy_started',
    title: adding
      ? `${strategyLabelOf(row)} started on ${account.nickname} (${account.mode})`
      : account.mode === 'live'
        ? `${strategyLabelOf(row)} started on ${account.nickname} (LIVE)`
        : `${strategyLabelOf(row)} started on paper`,
    body: 'New orders appear in Orders as its rules trigger.',
    link: `/orders?started=${id}`,
    resourceType: 'strategy_runtime',
    resourceId: runtimeId,
    dedupeKey: `started:${runtimeId}`,
  });
  // The account's rules see the new run at once (brief v0.2 §5; N611).
  await evaluateAccountRulesNow(tx, { userId, accountId: account.id });
  return getStrategy(tx, id);
}

/**
 * N772 (spec Dec 18 Q3): stops a run that reached its run-until date, or whose
 * first cycle closed when it was set to stop after it. Working orders and
 * positions are left as any stop leaves them (§8.1); the notice and the run
 * history say why. Returns the reason when it stopped the run.
 */
export async function stopRunAtLimit(
  tx: Transaction,
  run: {
    id: string;
    userId: string;
    strategyId: string;
    limits: { runUntil: Date | null; stopAfterFirstCycle: boolean };
  },
  now: Date,
): Promise<string | null> {
  if (!run.limits.runUntil && !run.limits.stopAfterFirstCycle) return null;
  const [closed] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(strategyCycles)
    .where(and(eq(strategyCycles.runtimeId, run.id), eq(strategyCycles.status, 'closed')));
  const reason = runLimitReached(run.limits, closed?.n ?? 0, now);
  if (!reason) return null;
  const [live] = await tx
    .select({ status: strategyRuntimes.status })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, run.id));
  if (!live || live.status === 'stopped') return null;
  const row = await loadStrategyRow(tx, run.strategyId);
  await stopStrategy(tx, run.userId, run.strategyId, {
    rowVersion: row.rowVersion,
    reason,
    runtimeId: run.id,
    actor: 'system',
  });
  return reason;
}

export async function stopStrategy(
  tx: Transaction,
  userId: string,
  id: string,
  input: {
    rowVersion: number;
    reason?: string | undefined;
    /** Separate, explicit choices (§8.1); neither happens by default. */
    cancelOpenOrders?: boolean | undefined;
    closePositions?: boolean | undefined;
    /**
     * Stops only this run (N308); the strategy's runs on other accounts carry on. Without
     * it every run stops.
     */
    runtimeId?: string | undefined;
    /**
     * `system`: the run stopped itself, e.g. an options process whose every
     * unit reached End (ADR 0127, C2); the reason is then told in the notice.
     */
    actor?: 'user' | 'system' | undefined;
    /** N672: the surface a person stopped it through, kept on the record. */
    via?: RunSurfaceDetail | undefined;
  },
): Promise<StrategyDetail> {
  const row = await loadStrategyRow(tx, id);
  const plan = planTransition({ from: row.status, to: 'off' });
  if (!plan.ok) {
    throw new StrategyError(
      'transition_blocked',
      `Only an actively executing strategy can be stopped; this one is ${STATUS_LABELS[row.status]}`,
    );
  }
  const runs = (await activeRuns(tx, [id])).get(id) ?? [];
  if (input.runtimeId && !runs.some((r) => r.runtimeId === input.runtimeId)) {
    throw new StrategyError('not_found', 'That run of this strategy is not running');
  }
  const remaining = input.runtimeId ? runs.filter((r) => r.runtimeId !== input.runtimeId) : [];
  if (remaining.length === 0) {
    await updateRow(tx, id, input.rowVersion, { status: 'off' });
  } else if (row.rowVersion !== input.rowVersion) {
    throw new StrategyError(
      'conflict',
      'This strategy was changed somewhere else. Reload to see the latest version.',
    );
  }
  // No new orders from here on. Working orders and positions are left alone
  // unless the person chose otherwise (§8.1).
  const runtimeIds = await stopRuntime(tx, userId, id, input.runtimeId);
  let canceledOrders = 0;
  let closeOrders = 0;
  for (const runtimeId of runtimeIds) {
    if (input.cancelOpenOrders) {
      canceledOrders += await cancelWorkingOrders(tx, userId, {
        runtimeId,
        reason: 'Canceled when the strategy was stopped',
      });
    }
    if (input.closePositions && (await listPositions(tx, { runtimeId })).length > 0) {
      closeOrders += (await closePositions(tx, userId, { runtimeId })).orders;
    }
  }
  if (remaining.length === 0) {
    await tx.insert(strategyStatusChanges).values({
      userId,
      strategyId: id,
      fromStatus: row.status,
      toStatus: 'off',
      versionId: row.currentVersionId,
      reason: input.reason ?? null,
    });
  }
  const stopped = runs.filter((r) => runtimeIds.includes(r.runtimeId));
  await recordAudit(tx, {
    userId,
    actorType: input.actor ?? 'user',
    action: remaining.length === 0 ? 'strategy.stopped' : 'strategy.run_stopped',
    resourceType: 'strategy',
    resourceId: id,
    context: {
      versionId: row.currentVersionId,
      runtimeId: runtimeIds[0] ?? null,
      runtimeIds,
      canceledOrders,
      closeOrders,
      accountNames: runtimeIds.map(
        (rid) => runs.find((r) => r.runtimeId === rid)?.accountName ?? null,
      ),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.actor === 'system' ? {} : { actor: await personActor(tx, userId, input.via) }),
    },
  });
  for (const runtimeId of runtimeIds) {
    const run = stopped.find((r) => r.runtimeId === runtimeId);
    const choices = [
      ...(canceledOrders > 0 ? [`${canceledOrders} working orders canceled`] : []),
      ...(closeOrders > 0 ? [`${closeOrders} close orders sent`] : []),
    ];
    await notify(tx, {
      userId,
      kind: 'strategy_stopped',
      // The account is named when other runs carry on (N308).
      title: `${strategyLabelOf(row)} stopped${run && remaining.length > 0 ? ` on ${run.accountName}` : ''}`,
      body:
        input.actor === 'system' && input.reason
          ? `${input.reason}. No new orders; positions were left as they are.`
          : choices.length
            ? `No new orders. ${choices.join('; ')}.`
            : 'No new orders. Working orders and positions were left as they are.',
      link: `/orders?strategy=${id}`,
      resourceType: 'strategy_runtime',
      resourceId: runtimeId,
      dedupeKey: `stopped:${runtimeId}`,
    });
  }
  // The account's rules see the run gone at once (brief v0.2 §5; N611).
  for (const accountId of new Set(stopped.map((r) => r.accountId))) {
    if (accountId) await evaluateAccountRulesNow(tx, { userId, accountId });
  }
  return getStrategy(tx, id);
}

/**
 * The initial capital migration (initial capital brief v0.2 §3.7, D-c, ADR
 * 0148): a strategy with a run going (running or paused) takes that run's
 * starting capital; every other strategy keeps the field absent, which is the
 * default $10,000. Only the amount is written: no leg and no limit changes.
 * When the draft is the current version, the amount is also saved as a new
 * version marked as a capital change, and the runs going keep theirs. A draft
 * that already names a capital is left alone, so it runs once. Requires the
 * owner connection (it reads every tenant).
 */
export async function adoptRunningCapital(tx: Transaction): Promise<{ updated: number }> {
  const runs = await tx
    .select({
      strategyId: strategyRuntimes.strategyId,
      capital: strategyRuntimes.startingCapital,
    })
    .from(strategyRuntimes)
    .where(ne(strategyRuntimes.status, 'stopped'))
    .orderBy(desc(strategyRuntimes.startedAt));
  // The latest run going decides (strategies with several runs, N396).
  const capitalByStrategy = new Map<string, string>();
  for (const r of runs) {
    if (!capitalByStrategy.has(r.strategyId)) {
      capitalByStrategy.set(r.strategyId, normaliseCapital(r.capital));
    }
  }
  let updated = 0;
  for (const [strategyId, capital] of capitalByStrategy) {
    if (sameCapital(capital, DEFAULT_INITIAL_CAPITAL)) continue;
    const [row] = await tx
      .select()
      .from(strategies)
      .where(and(eq(strategies.id, strategyId), isNull(strategies.deletedAt)));
    if (!row) continue;
    const draft = row.draftDefinition as { initialCapital?: unknown } | null;
    if (!draft || draft.initialCapital !== undefined) continue;
    let def: StoredDefinition;
    try {
      def = parseStoredOrThrow(row.draftDefinition);
    } catch {
      continue;
    }
    // Only the amount: the limits and legs stay exactly as they were (§3.7).
    const next = { ...def, initialCapital: capital } as StoredDefinition;
    const hash = definitionHash(next);
    const values: Partial<typeof strategies.$inferInsert> = {
      draftDefinition: next,
      draftSchemaVersion: schemaVersionOf(next),
      draftHash: hash,
    };
    if (row.currentVersionId) {
      const currentHash = await currentVersionHash(tx, row.currentVersionId);
      if (currentHash === row.draftHash) {
        const version = await insertVersion(tx, row.userId, row.id, next, hash);
        values.currentVersionId = version.id;
      }
    }
    await updateRow(tx, row.id, row.rowVersion, values);
    updated += 1;
  }
  return { updated };
}
