import {
  STRATEGY_CATEGORIES,
  DISPLAY_STATUSES,
  type DisplayStatus,
  type MachineDefinition,
  type VolTargetDefinition,
  type StrategyDefinition,
  type StrategyStatus,
  type ValidationResult,
} from '@tm/domain';
import { z } from 'zod';

/**
 * Request and response shapes for /api/v1/strategies (Design v1.0 §14.1).
 * Requests are validated with these schemas on the server; responses are
 * plain JSON, so dates travel as ISO strings and decimals as strings.
 */

const name = z
  .string()
  .trim()
  .min(1, 'Give the strategy a name')
  .max(120, 'Use 120 characters or fewer');
const description = z.string().trim().max(2000, 'Use 2,000 characters or fewer');
const tags = z
  .array(z.string().trim().min(1).max(32, 'Tags are 32 characters at most'))
  .max(20, 'Use up to 20 tags')
  .transform((t) => [...new Set(t)]);
const rowVersion = z.number().int().positive();

/**
 * The theory picker (ADR 0072): refer to any theory by its number, or to none.
 * A strategy and a theory are separate objects; many strategies may refer to
 * the same theory.
 */
export const libraryChoice = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('entry'),
    registrationNumber: z.string().trim().toUpperCase().min(5).max(16),
  }),
  z.object({ kind: z.literal('none') }),
]);
export type LibraryChoiceRequest = z.input<typeof libraryChoice>;

/** The theory a strategy refers to, as the API returns it; null when it refers to none. */
export interface StrategyLibraryDto {
  entryId: string;
  registrationNumber: string;
  name: string;
  status: 'registered' | 'retired';
}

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
export const ARCHIVE_FILTERS = ['exclude', 'include', 'only'] as const;

/** Query string for GET /strategies. Repeated `status` params filter by several statuses. */
export const listStrategiesQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z
    .union([z.enum(DISPLAY_STATUSES), z.array(z.enum(DISPLAY_STATUSES))])
    .transform((s) => (Array.isArray(s) ? s : [s]))
    .optional(),
  instrumentId: z.uuid().optional(),
  updatedFrom: z.iso.date().optional(),
  updatedTo: z.iso.date().optional(),
  archived: z.enum(ARCHIVE_FILTERS).default('exclude'),
  /** `shared=1`: only copies shared with you (ADR 0056). */
  shared: z
    .enum(['1', 'true'])
    .transform(() => true)
    .optional(),
  /** Only strategies of one type, Options or Stock-ETF (N413). */
  type: z.enum(STRATEGY_CATEGORIES).optional(),
  /** By strategy number, ascending, unless asked otherwise (N188). */
  sort: z.enum(STRATEGY_SORTS).default('number'),
  direction: z.enum(['asc', 'desc']).default('asc'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListStrategiesQuery = z.input<typeof listStrategiesQuery>;

export const createStrategyRequest = z.object({
  name,
  description: description.optional(),
  tags: tags.optional(),
  /** Omit to start from an empty definition with the confirmed defaults. */
  definition: z.unknown().optional(),
  /** Omit for a new Library record (created once the strategy has instruments). */
  library: libraryChoice.optional(),
});
export type CreateStrategyRequest = z.input<typeof createStrategyRequest>;

export const updateStrategyRequest = z
  .object({
    rowVersion,
    name: name.optional(),
    description: description.optional(),
    tags: tags.optional(),
    definition: z.unknown().optional(),
    archived: z.boolean().optional(),
    status: z.enum(['created', 'under_testing']).optional(),
    library: libraryChoice.optional(),
  })
  .strict();
export type UpdateStrategyRequest = z.input<typeof updateStrategyRequest>;

/** Archive or restore several strategies at once (N727, ADR 0201). */
export const bulkArchiveStrategiesRequest = z
  .object({
    ids: z.array(z.uuid()).min(1).max(2000),
    archived: z.boolean(),
  })
  .strict();
export type BulkArchiveStrategiesRequest = z.input<typeof bulkArchiveStrategiesRequest>;

export interface BulkArchiveEntryDto {
  id: string;
  labNumber: string | null;
  name: string;
}

/** What a bulk archive or restore did; running strategies are skipped and named. */
export interface BulkArchiveStrategiesDto {
  changed: BulkArchiveEntryDto[];
  skipped: (BulkArchiveEntryDto & { reason: 'running' | 'unchanged' | 'not_found' })[];
}

export const rowVersionRequest = z.object({ rowVersion }).strict();
export const duplicateStrategyRequest = z
  .object({ name: name.optional(), description: description.optional() })
  .strict();

export const startStrategyRequest = z
  .object({
    rowVersion,
    /** Paper or live: it must match the chosen account, so every start says which (ADR 0109). */
    mode: z.enum(['paper', 'live']),
    /** N961: a live start needs the owner's password again; never stored or logged. */
    password: z.string().max(200).optional(),
    confirmed: z.literal(true, { error: 'Confirm to start this strategy' }),
    acknowledgedWarnings: z.array(z.string().max(64)).max(50).default([]),
    /**
     * N771 (spec Dec 18 Q2): each warning acknowledged with the person's reason, kept
     * with the start in the strategy's history. Its codes count as acknowledged too.
     */
    acknowledgements: z
      .array(
        z
          .object({
            code: z.string().max(64),
            reason: z.string().trim().min(1, 'Give a reason for each warning').max(500),
          })
          .strict(),
      )
      .max(50)
      .default([]),
    /** The account the run trades on (N308); the legs' account when absent. */
    accountId: z.uuid().optional(),
    /** A live run's own confirmation, separate from paper (ADR 0109). */
    liveConfirmed: z.literal(true).optional(),
    /** The run's starting capital in dollars (N400); $10,000 when absent. */
    startingCapital: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, 'Enter an amount in dollars, such as 10000')
      .refine((v) => Number(v) >= 100, 'Enter at least $100')
      .refine((v) => Number(v) <= 100_000_000, 'Enter at most $100,000,000')
      .optional(),
    /**
     * N772 (spec Dec 18 Q3): the New York date the run stops itself after; null for
     * none. Absent: a strategy tagged test gets 7 days, others none.
     */
    runUntil: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
      .nullable()
      .optional(),
    /** N772: the run stops itself once its first cycle has closed. */
    stopAfterFirstCycle: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.mode === 'paper' || (b.liveConfirmed === true && b.accountId !== undefined), {
    error: 'Confirm that this run trades real money, on the account you chose',
    path: ['liveConfirmed'],
  });
export type StartStrategyRequest = z.input<typeof startStrategyRequest>;

/** Stopping ends new orders only; cancelling and closing are separate, explicit choices (§8.1). */
export const stopStrategyRequest = z
  .object({
    rowVersion,
    reason: z.string().trim().max(500).optional(),
    cancelOpenOrders: z.boolean().default(false),
    closePositions: z.boolean().default(false),
    /** Stops only this run (N308); the strategy's runs on other accounts carry on. */
    runtimeId: z.uuid().optional(),
  })
  .strict();
export type StopStrategyRequest = z.input<typeof stopStrategyRequest>;

// ---------------------------------------------------------------------------
// Responses

/**
 * N671, N672: one run action in the status history: who acted (a named person
 * and the surface they used, or the app with its reason), on which account, when.
 */
export interface RunHistoryEntryDto {
  kind: 'started' | 'paused' | 'kept_paused' | 'unpaused' | 'resumed' | 'stopped';
  /**
   * N771: a start's acknowledged warnings, with the reason given for each (null on
   * starts before reasons were asked for, or one sent without one).
   */
  acknowledged?: { code: string; message: string; reason: string | null }[];
  /** "Yong (U0001)" and "Installed app on phone (Safari on iPhone)", or the app. */
  by: { type: 'person'; name: string; surface: string } | { type: 'app' };
  runtimeId: string | null;
  accountName: string | null;
  /** Orders a Pause canceled. */
  canceledOrders: number | null;
  reason: string | null;
  at: string;
}

/** A strategy's paper run (N286): paused shows with its reason everywhere it is listed. */

export interface StrategyRunStateDto {
  runtimeId: string;
  status: 'running' | 'paused';
  pauseReason: string | null;
  /** The account the run trades on (N308), with its label and PAPER or LIVE. */
  accountId: string | null;
  accountName: string;
  accountMode: 'paper' | 'live';
  startedAt: string;
  /** The strategy version the run is pinned to. */
  versionNo: number | null;
  /** The capital the run sizes and limits against, chosen at Start (N400). */
  startingCapital: string;
  /** N772: the New York date the run stops itself after, or null. */
  runUntil?: string | null;
  /** N772: the run stops itself once its first cycle has closed. */
  stopAfterFirstCycle?: boolean;
  /** Started but still waiting on Confirm Start (N462): it has placed no orders. */
  awaitingConfirmation: boolean;
  /**
   * How a paused run resumes on its own (N551), or null when only a person can:
   * repeated rejects retry at the next open (`at`, retry `attempt` of `of`); an
   * outage or a reconciliation mismatch lifts once it clears; `gave_up` once
   * the automatic tries are used up.
   */
  autoResume?:
    | { kind: 'at_open'; at: string; attempt: number; of: number }
    | { kind: 'when_clear'; cause: 'broker' | 'feed' | 'reconciliation' }
    | { kind: 'gave_up'; cause: 'rejects' | 'outage' }
    | null;
  /**
   * N671: when a person paused the run by hand (ISO), or null. Such a pause
   * never resumes on its own; only Unpause lifts it.
   */
  pausedByYouAt?: string | null;
}

export interface StrategySummaryDto {
  id: string;
  name: string;
  /** The strategy's own Strategy Lab number (ADR 0065), e.g. S00032-SD. */
  labNumber: string | null;
  /** The theory it refers to, or null when it refers to none (ADR 0072). */
  theoryNumber: string | null;
  description: string;
  tags: string[];
  status: StrategyStatus;
  /** The status to show (N462): Awaiting confirmation to start until Confirm Start. */
  displayStatus: DisplayStatus;
  hasBeenActive: boolean;
  currentVersionNo: number | null;
  accountMode: 'paper' | 'live' | null;
  instruments: { id: string; symbol: string }[];
  /** What a group strategy trades, in words (N790); null for named instruments. */
  universe: string | null;
  latestBacktest: {
    runId: string;
    status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
    netReturnPct: string | null;
    finishedAt: string | null;
    /** N634: 'iex' for runs created before the SIP switch. */
    dataEra: 'iex' | 'sip';
    /** N883: its trades less SPY over the same days, % a trade; null when not computed. */
    vsSpy: { differencePct: number; t: number | null; trades: number } | null;
  } | null;
  /** A copy received by sharing (ADR 0056). */
  shared: boolean;
  /** Its paper run while it has one (N286). */
  run: StrategyRunStateDto | null;
  /** Every run that is not stopped, one per account (N308). */
  runs: StrategyRunStateDto[];
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

/** "Shared by Yong (U0001)" on a received copy (ADR 0056). */
export interface SharedProvenanceDto {
  shareId: string;
  /** Null once the sender's account is purged. */
  senderName: string | null;
  senderCode: string;
  senderIsAdmin: boolean;
  sourceNumber: string;
  acceptedAt: string | null;
}

export interface StrategyListDto {
  items: StrategySummaryDto[];
  total: number;
}

export interface StrategyVersionSummaryDto {
  id: string;
  versionNo: number;
  definitionHash: string;
  createdAt: string;
  /** Made by changing only the initial capital (initial capital brief v0.2 §3.5). */
  capitalChange?: boolean;
}

export interface StrategyDetailDto {
  id: string;
  name: string;
  library: StrategyLibraryDto | null;
  /** Who shared this copy (ADR 0056); null for a strategy made here. */
  sharedBy: SharedProvenanceDto | null;
  description: string;
  tags: string[];
  status: StrategyStatus;
  /** The status to show (N462): Awaiting confirmation to start until Confirm Start. */
  displayStatus: DisplayStatus;
  /** Its paper run while it has one (N286). */
  run: StrategyRunStateDto | null;
  /** Every run that is not stopped, one per account (N308). */
  runs: StrategyRunStateDto[];
  hasBeenActive: boolean;
  /** For a state machine, the carrier: its execution and collar, no rules (ADR 0124 P3a). */
  definition: StrategyDefinition;
  /** Rules or state machine (ADR 0124); a machine's own document is in `machine`. */
  form: 'rules' | 'state_machine' | 'vol_target';
  machine: MachineDefinition | null;
  /** A vol-target allocation's own document (N994), or null. */
  volTarget: VolTargetDefinition | null;
  definitionHash: string;
  currentVersion: StrategyVersionSummaryDto | null;
  hasUnpublishedChanges: boolean;
  versions: StrategyVersionSummaryDto[];
  statusHistory: {
    fromStatus: StrategyStatus;
    toStatus: StrategyStatus;
    versionNo: number | null;
    reason: string | null;
    acknowledgedWarnings: string[];
    changedAt: string;
  }[];
  /** N671, N672: run actions with who acted and through what, newest first. */
  runHistory?: RunHistoryEntryDto[];
  baseCurrency: string;
  timezone: string;
  defaultAccountId: string | null;
  dataRouteId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

/** A state machine's stays on paper, run by run (state-machine brief v1.4 §2.6, ADR 0124 P3b). */
export interface MachineStaysDto {
  states: { id: string; name: string }[];
  runs: {
    runtimeId: string;
    accountName: string;
    stays: {
      stateId: string;
      from: string;
      to: string;
      sessions: number;
      returnPct: null;
      /** The strategy's P/L over the stay, in dollars. */
      pnl: string | null;
      ongoing: boolean;
    }[];
  }[];
}

export interface StrategyVersionDto extends StrategyVersionSummaryDto {
  definition: StrategyDefinition;
}

export interface ValidateStrategyDto extends ValidationResult {
  definitionHash: string;
  /** The latest completed back test, shown before Start (§7.4). */
  latestBacktest: { runId: string; definitionHash: string; finishedAt: string } | null;
  /**
   * N781 (spec Dec 18 P1-3): with an account, its budget check and the daily loss limit
   * rule, for the Start dialog's checklist; null without one.
   */
  startGuards: {
    allocation: { ok: boolean; message: string } | null;
    lossLimit: { required: boolean; problem: string | null };
    sellsOptions: boolean;
  } | null;
}

export interface PublishVersionDto {
  strategy: StrategyDetailDto;
  created: boolean;
}
