import {
  STRATEGY_CATEGORIES,
  type OrderState,
  type PlannedOrder,
  type StrategyCategory,
  type StrategyDefinition,
  type MachineDefinition,
  type ReferenceDetail,
} from '@tm/domain';
import type { TriggerExplain } from '@tm/domain/trigger-explain';
import { z } from 'zod';

/**
 * Request and response shapes for orders, positions and execution controls
 * (Design v1.0 §8.1, §8.3, §14.3). Decimals travel as strings, times as ISO
 * 8601 UTC; the browser shows them in the viewer's time zone.
 */

export const ORDER_VIEWS = ['all', 'working', 'filled', 'closed', 'scheduled'] as const;
export type OrderViewDto = (typeof ORDER_VIEWS)[number];
export const ORDER_PHASES = ['entry', 'exit', 'flatten'] as const;

const TIME_ZONES = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);

/** Query string for GET /orders. Dates are calendar days in `tz`, inclusive. */
/**
 * Columns the Orders list sorts by on the server, across every page (not just
 * the 50 rows on screen). Without one the list is newest submitted first.
 */
export const ORDER_SORTS = [
  'order',
  'number',
  'phase',
  'instrument',
  'side',
  'filled',
  'type',
  'status',
  'submitted',
  'filledAt',
  'entryPrice',
  'exitPrice',
  'account',
  'mode',
] as const;
export type OrderSortDto = (typeof ORDER_SORTS)[number];

/**
 * A header filter on one Orders column, applied on the server to every order
 * before paging (list layouts brief v0.2 §3, N594): ticked values (a blank
 * value is "no value"), a number range or values or Gains/Losses, or days
 * From/To in `tz` (the browser turns quick ranges into days) or no date.
 */
export const orderColumnFilter = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('values'), values: z.array(z.string().max(200)).min(1).max(200) }),
  z.object({
    kind: z.literal('number'),
    values: z.array(z.number().finite()).max(200).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    sign: z.enum(['gains', 'losses']).optional(),
  }),
  z.object({
    kind: z.literal('date'),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    blank: z.boolean().optional(),
  }),
]);
export type OrderColumnFilterDto = z.infer<typeof orderColumnFilter>;
const orderColumnFilters = z.partialRecord(z.enum(ORDER_SORTS), orderColumnFilter);
export type OrderColumnFiltersDto = z.infer<typeof orderColumnFilters>;

/** `cf`: the header filters as JSON in one query value. */
const columnFiltersParam = z
  .string()
  .max(8000)
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Column filters are not valid' });
      return z.NEVER;
    }
  })
  .pipe(orderColumnFilters);

export const listOrdersQuery = z.object({
  view: z.enum(ORDER_VIEWS).default('all'),
  strategyId: z.uuid().optional(),
  runtimeId: z.uuid().optional(),
  cycleId: z.uuid().optional(),
  phase: z.enum(ORDER_PHASES).optional(),
  instrumentId: z.uuid().optional(),
  accountId: z.uuid().optional(),
  /** Orders of strategies of one type, Options or Stock-ETF (N413). */
  type: z.enum(STRATEGY_CATEGORIES).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  /** Orders created at or after this instant (N502): the 24h preset's rolling window. */
  since: z.iso.datetime({ offset: true }).optional(),
  tz: z
    .string()
    .refine((tz) => TIME_ZONES.has(tz), 'Choose a valid time zone')
    .default('UTC'),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  /** Orders to skip, for numbered pages (N399). */
  offset: z.coerce.number().int().min(0).default(0),
  /** The column the whole list is sorted by, before it is cut into pages. */
  sort: z.enum(ORDER_SORTS).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  /** The second sort, for ties in the first (N592). */
  sort2: z.enum(ORDER_SORTS).optional(),
  dir2: z.enum(['asc', 'desc']).optional(),
  /** Header filters (N594), JSON. */
  cf: columnFiltersParam.optional(),
  /**
   * N649: `1` keeps attempts refused before they reached the broker. The
   * Orders list leaves them out: they are decision events, not orders.
   */
  unsent: z
    .enum(['0', '1'])
    .optional()
    .transform((v) => v === '1'),
});
export type ListOrdersQuery = z.input<typeof listOrdersQuery>;

/** GET /orders/values: one column's values over every order the other filters keep (N594). */
export const orderValuesQuery = listOrdersQuery.extend({ column: z.enum(ORDER_SORTS) });
export type OrderValuesQuery = z.input<typeof orderValuesQuery>;
export interface OrderValuesResponse {
  /** Each value with how many orders have it; '' stands for no value. At most 500. */
  values: { value: string; count: number }[];
}

export const closePositionsRequest = z
  .object({ runtimeId: z.uuid(), instrumentId: z.uuid().optional() })
  .strict();
export type ClosePositionsRequest = z.input<typeof closePositionsRequest>;

export const killSwitchRequest = z
  .object({ engaged: z.boolean(), reason: z.string().trim().max(500).optional() })
  .strict();
export type KillSwitchRequest = z.input<typeof killSwitchRequest>;

export const cancelAllRequest = z.object({ confirmed: z.literal(true) }).strict();

export interface OrderRowDto {
  id: string;
  mode: 'paper' | 'live';
  /** Who created it: the strategy, a person, or the system (flattening). */
  source: 'strategy' | 'user' | 'system';
  /**
   * Why a safety close was placed, in words (N306). Every safety close placed
   * from N306 on has one; earlier ones show null.
   */
  closeReason: string | null;
  /**
   * An options order (ADR 0123): the contract in plain words, the quote its
   * limit came from, and, for an entry decided while the market was closed,
   * the contract first picked. Null for every stock and ETF order.
   */
  option?: {
    words: string;
    contract: string;
    quote?: { bid: string; ask: string; at: string; ageSec?: number | undefined } | undefined;
    /** N478: a nearby strike stood in for the rule's pick. */
    swap?:
      | { targetStrike: string; chosenStrike: string; targetContract: string; why: string }
      | undefined;
    /** N509: a later expiry stood in for a target expiry wide across its band. */
    expiryStep?: { fromExpiry: string; toExpiry: string; why: string } | undefined;
    /**
     * N507: a credit set's net at the mids, its floor and its width, per share.
     * N569: `pct` is the floor's basis, 20 for one spread, 10 for a multi-spread set.
     */
    net?: { mid: string; floor: string; width: string; pct?: number | undefined } | undefined;
    decided?: { words: string; at: string } | undefined;
    lifecycle?: string | undefined;
    /** Phase O2: the combo in words, its net limit, max loss, buying power and close path. */
    combo?:
      | {
          legs: string[];
          /** Absent when a leg was left unpriced (`unpriced` names it). */
          netLimit?: string | undefined;
          /** Q2: the leg the quote gate left without a price, so no net was worked out. */
          unpriced?: string | undefined;
          sets: string;
          maxLoss?: string | undefined;
          buyingPower?: string | undefined;
          path?: 'combo' | 'legs_short_first' | undefined;
          /** N512: each leg's quote at pricing time. */
          quotes?:
            | {
                words: string;
                bid: string;
                ask: string;
                at: string;
                ageSec?: number | undefined;
              }[]
            | undefined;
        }
      | undefined;
    /** Phase O2: the delta rule's Greeks, the broker's or the app's own. */
    greeks?: { source: 'broker' | 'app'; delta: string } | undefined;
    /** Phase O3: a covered call or cash-secured put. */
    sold?:
      | { kind: 'covered_call' | 'cash_secured_put'; maxLoss: string; buyingPower: string }
      | undefined;
    /** Phase O3: the roll that placed it. */
    roll?: number | undefined;
  } | null;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066), shown with its name; null if none. */
  strategyNumber: string | null;
  runtimeId: string;
  cycleId: string;
  cycleSeq: number;
  phase: 'entry' | 'exit' | 'flatten';
  legLabel: string;
  instrumentId: string;
  symbol: string;
  side: string;
  quantity: string;
  orderType: string;
  limitPrice: string | null;
  stopPrice: string | null;
  timeInForce: string;
  state: OrderState;
  filledQuantity: string;
  averagePrice: string | null;
  /** The instrument's latest price (N330); null when none is known yet. */
  lastPrice: number | null;
  /** When that price was traded. */
  lastPriceAt: string | null;
  accountId: string;
  accountName: string;
  /** PAPER or LIVE, shown in words beside the account (N309). */
  accountMode: 'paper' | 'live';
  reason: string | null;
  cancelRequested: boolean;
  createdAt: string;
  submittedAt: string | null;
  filledAt: string | null;
  terminalAt: string | null;
}

export interface ScheduledRowDto {
  id: string;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066), shown with its name; null if none. */
  strategyNumber: string | null;
  runtimeId: string;
  cycleId: string;
  cycleSeq: number;
  phase: 'entry' | 'exit' | 'flatten';
  legId: string | null;
  legLabel: string;
  symbol: string | null;
  side: string | null;
  dueAt: string;
}

export interface OrderListDto {
  orders: OrderRowDto[];
  scheduled: ScheduledRowDto[];
  /** By view, plus `rejected` alone (mobile cockpit §3): `closed` also counts canceled, expired and failed. */
  counts: Record<OrderViewDto, number> & { rejected: number };
}

export interface OrderDetailDto extends OrderRowDto {
  versionId: string;
  versionNo: number | null;
  attempt: number;
  idempotencyKey: string;
  brokerOrderId: string | null;
  rawStatus: string | null;
  eligibleAt: string;
  referencePrice: string;
  /** N743 (ADR 0207): the session close the reference is, with the feed's last trade beside it. */
  referenceDetail: ReferenceDetail | null;
  extendedHours: boolean;
  fees: string;
  risk: {
    ok: boolean;
    code?: string;
    checks: { code: string; passed: boolean; limit?: string; value?: string }[];
  };
  sourceRule: {
    plannedOrder: PlannedOrder | null;
    condition: StrategyDefinition['entry']['condition'] | null;
    trigger: StrategyDefinition['entry']['trigger'] | null;
  };
  triggerEvent: {
    id: string;
    result: string;
    qualified: boolean;
    dataTime: string;
    evaluatedAt: string;
    values: Record<string, unknown>;
    /** Why it came out as it did (N742); rebuilt from `values` for older events. */
    explain: TriggerExplain | null;
    explainStored: boolean;
  } | null;
  fills: { id: string; quantity: string; price: string; fee: string; filledAt: string }[];
  timeline: {
    seq: number;
    source: string;
    fromState: OrderState | null;
    toState: OrderState | null;
    kind: string;
    detail: Record<string, unknown>;
    providerAt: string | null;
    receivedAt: string;
  }[];
  /** State-machine orders only (N523, ADR 0147): the stored decision behind it. */
  decision: OrderDecisionDto | null;
}

/** One stored condition check of a deciding row (ConditionCheck as stored). */
export interface DecisionCheckDto {
  id: string;
  truth: boolean | null;
  left?: string | null;
  right?: string | null;
  upper?: string | null;
}

export interface OrderDecisionDto {
  /** The machine of the order's own version: names its rows and states. */
  machine: MachineDefinition;
  /** The transition whose cycle the order belongs to; null when none was recorded. */
  transition: {
    seq: number;
    kind: 'start' | 'switch' | 'process';
    decidedOn: string;
    fromStateId: string | null;
    toStateId: string;
    rowId: string | null;
    why: DecisionCheckDto[];
    /** Start rows recorded since N523: how the replay entered the starting state. */
    entered: {
      on: string;
      fromStateId: string | null;
      rowId: string | null;
      why: DecisionCheckDto[];
    } | null;
    outcome: string;
    rounds: number;
    completedOn: string | null;
  } | null;
}

export interface PositionDto {
  runtimeId: string;
  versionId: string;
  category: StrategyCategory;
  runtimeStatus: 'running' | 'paused' | 'stopped';
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066), shown with its name; null if none. */
  strategyNumber: string | null;
  instrumentId: string;
  symbol: string;
  accountId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  quantity: string;
  averageCost: string | null;
  lastFillPrice: string;
  lastFillAt: string;
  /** N513: the latest price (the last one while the market is shut); null without one. */
  lastPrice: string | null;
  lastPriceAt: string | null;
  lastPriceStale: boolean;
  /** Shares a contract: 100 for a standard option, 1 for stocks and ETFs. */
  multiplier: string;
  /** Quantity × last price × multiplier, signed; null without a price. */
  marketValue: string | null;
  /** Market value less what was paid (N515), and as a % of it; null without a price. */
  unrealized: string | null;
  unrealizedPct: string | null;
  closing: boolean;
  /** N827: the latest close you asked for on this position, with how it ended; null if none. */
  lastClose: CloseAttemptDto | null;
}

/**
 * N827: one close you asked for (from Stop or Close): its order's state, the
 * stored reason (the broker's or the app's words) and the time of the outcome.
 */
export interface CloseAttemptDto {
  intentId: string;
  state: OrderState;
  reason: string | null;
  requestedAt: string;
  /** When it ended (failed, rejected, canceled, expired, filled); null while still working. */
  endedAt: string | null;
  /** Waiting, unsent, for the market to open (options close outside market hours). */
  heldForOpen: boolean;
}

export interface PositionListDto {
  positions: PositionDto[];
}

export interface RuntimeSummaryDto {
  id: string;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066), shown with its name; null if none. */
  strategyNumber: string | null;
  /** The type of the version the run trades (N413). */
  category: StrategyCategory;
  status: 'running' | 'paused' | 'stopped';
  pauseReason: string | null;
  /** Started but still waiting on Confirm Start (N462): it has placed no orders. */
  awaitingConfirmation: boolean;
  /** The account the run trades on (N308), with its label and PAPER or LIVE. */
  accountId: string | null;
  accountName: string;
  accountMode: 'paper' | 'live';
  /** The fallback feed its account prices from now (ADR 0108); null on its primary or routes. */
  fallbackFeed: string | null;
  startedAt: string;
  stoppedAt: string | null;
  workingOrders: number;
  /** A state machine: cycle counts and win rate read "See States" (brief v0.2 §3.5). */
  machine: boolean;
  /**
   * This run's cycles by outcome (N280), from the ledger (brief v0.2 §3.5): completed (every
   * lot it opened has closed), active (Entry filled,
   * not yet exited), rejected (ended with nothing filled), entering (Entry still working).
   */
  cycles: { completed: number; active: number; rejected: number; entering: number };
  /** Cycles that completed in today's session (N326). */
  completedToday: number;
  /** Cycles rejected (ended with nothing filled) in today's session (N329). */
  rejectedToday: number;
  /**
   * Today's return (N327): realized plus unrealized P/L over today's session in dollars,
   * its parts, and as a % of the capital at work that session (null with none).
   */
  today: { pnl: string; realized: string; unrealized: string; pct: string | null };
  /** Realized profit or loss of this run's completed cycles, in dollars (N304). */
  realizedPnl: string;
  /** Completed cycles that closed with a gain (N304). */
  wins: number;
  /** When this run's latest cycle's Entry fired; null before its first (N304). */
  lastEntryAt: string | null;
  /**
   * The strategy's record over every run it has had, stopped ones included (N677):
   * what Completed, Rejected, Realized P/L and Win rate on the list show, as the
   * strategy's execution page Results card counts them.
   */
  allRuns: { runs: number; completed: number; rejected: number; wins: number; realizedPnl: string };
  /** Its state in plain words, such as "Holding" or "In Cash" (mobile cockpit §2.3). */
  stateLabel: string;
  /** When that state began (ISO time or session date); null when unknown. */
  stateSince: string | null;
  /** Its book's equity in dollars: cash plus holdings (mobile cockpit §3). */
  equity: string;
  /** Starting capital, holdings value, cash and % gain on the capital (N543, as N519). */
  startingCapital: string;
  holdingsValue: string;
  cash: string;
  gainPct: string | null;
}

/** What a figure on Strategies in execution counts, for its detail list (N305). */
export const RUN_DETAIL_KINDS = [
  'working',
  'completed',
  'active',
  'rejected',
  'entering',
  /** Cycles completed in today's session (N326). */
  'completed_today',
  /** Cycles rejected in today's session (N329). */
  'rejected_today',
  /** Cycles behind Today's return: completed today, or still holding a position (N327). */
  'today',
  /** Completed cycles over every run of the strategy (N677). */
  'all_completed',
  /** Rejected cycles over every run of the strategy (N677). */
  'all_rejected',
] as const;
export type RunDetailKindDto = (typeof RUN_DETAIL_KINDS)[number];

/** Query string for GET /execution/runtimes/{runtimeId}/detail. */
export const runDetailQuery = z.object({ kind: z.enum(RUN_DETAIL_KINDS) });

export interface RunDetailCycleDto {
  id: string;
  seq: number;
  status: 'entry_working' | 'open' | 'exit_working' | 'closed' | 'aborted';
  /** What it came to, from the ledger (brief v0.2 §3.5); null for a cycle that filled nothing. */
  outcome: 'completed' | 'active' | 'rejected' | 'entering' | null;
  entryTriggeredAt: string;
  positionOpenedAt: string | null;
  closedAt: string | null;
  /** Net P/L after every fee, as Performance has it, once completed; null before (§3.4). */
  realizedPnl: string | null;
  fees: string | null;
  /** Net as a % of the cycle's capital; null until completed. */
  returnPct: string | null;
  note: string | null;
  /** Whether the cycle's own fills still leave something held. */
  holding: boolean;
}

/** The cycles and orders behind one figure of a run (N305), newest cycle first. */
export interface RunDetailDto {
  runtimeId: string;
  kind: RunDetailKindDto;
  /** An options process run (one cycle for all its sales, N482). */
  process: boolean;
  /** Every cycle the figure counts; `cycles` holds at most the newest 300. */
  totalCycles: number;
  cycles: RunDetailCycleDto[];
  orders: OrderRowDto[];
}

export const INCIDENT_KINDS = [
  'reconciliation_mismatch',
  'repeated_rejects',
  'stale_data',
  'feed_loss',
  'broker_disconnected',
  'safety_close',
  'account_daily_loss',
  'account_drawdown',
  'account_feed',
  // Account monitoring (N469, ADR 0139).
  'account_shortfall',
  'account_buying_power',
  'account_oversubscribed',
  'account_drift',
  // Error & notification rules (N605, N608; ADR 0159).
  'rule_alert',
  'strategy_loss_stop',
  'feed_failover',
  // N667 (ADR 0184).
  'close_blocked',
  // N685 (ADR 0188).
  'entry_not_taken',
  'open_batch_miss',
] as const;
export type IncidentKindDto = (typeof INCIDENT_KINDS)[number];

export interface IncidentDto {
  id: string;
  kind: IncidentKindDto;
  runtimeId: string | null;
  accountId: string | null;
  summary: string;
  details: Record<string, unknown>;
  pausedRuntimes: number;
  openedAt: string;
  /** A rule incident's band (N605); null for the built-in kinds. */
  band?: 'notification' | 'hard' | null;
  /** An open Hard error holding its account's new entries (N606). */
  holdsEntries?: boolean;
  ruleId?: string | null;
}

/** A price incident that closed itself, with how long it lasted (N328). */
export interface ClosedIncidentDto extends IncidentDto {
  resolvedAt: string;
  resolution: string | null;
  durationSec: number | null;
}

/** An incident's place in the log (brief v0.2 §7; N610). */
export type IncidentLogStatusDto =
  'open' | 'escalated' | 'resolved' | 'dismissed' | 'auto_closed' | 'closed_by_upgrade';

/** One row of Execution › Incidents (N610): open ones first, then history. */
export interface IncidentLogRowDto {
  id: string;
  kind: IncidentKindDto;
  title: string;
  ruleId: string | null;
  ruleName: string | null;
  band: 'notification' | 'hard' | null;
  scope: 'account' | 'run' | 'system';
  scopeName: string;
  accountId: string | null;
  accountName: string | null;
  accountMode: 'paper' | 'live' | null;
  runtimeId: string | null;
  strategyId: string | null;
  category: string | null;
  openedAt: string;
  status: IncidentLogStatusDto;
  resolvedAt: string | null;
  resolvedBy: 'user' | 'system' | null;
  resolution: string | null;
  readings: string | null;
  summary: string;
  holdsEntries: boolean;
  pausedRuntimes: number;
}

export interface IncidentLogDto {
  incidents: IncidentLogRowDto[];
  /** Every incident stored; the list holds the newest `incidents.length`. */
  total: number;
}

export type IncidentEventKindDto =
  | 'opened'
  | 'escalated'
  | 'dismissed'
  | 'resolve_refused'
  | 'resolved'
  | 'reopened'
  | 'auto_closed'
  | 'closed_by_upgrade'
  | 'paused'
  | 'auto_resumed'
  | 'retry_scheduled'
  | 'gave_up'
  | 'entries_held'
  | 'note';

/** One step of an incident's history (§5), with the readings at that moment. */
export interface IncidentEventDto {
  id: string;
  kind: IncidentEventKindDto;
  actor: 'user' | 'system';
  at: string;
  readings: string | null;
  note: string | null;
  /** Taken from the incident row: it is older than the history (N607). */
  derived: boolean;
}

/** An incident's detail (§7): the rule in sentences and the whole history. */
export interface IncidentDetailDto extends IncidentLogRowDto {
  rule: {
    name: string;
    description: string;
    notify: string | null;
    hard: string | null;
    consequence: string;
    autoClose: boolean;
  } | null;
  events: IncidentEventDto[];
}

export const resolveIncidentRequest = z
  .object({ note: z.string().trim().max(500).optional() })
  .strict();
export type ResolveIncidentRequest = z.input<typeof resolveIncidentRequest>;

export interface ExecutionStatusDto {
  /** The NYSE session "today" means on Strategies in execution (N326), as a New York date. */
  todaySession: string;
  halted: { at: string; reason: string | null } | null;
  runtimes: RuntimeSummaryDto[];
  /** Open incidents: reconciliation mismatches, repeated rejects, data and broker problems. */
  incidents: IncidentDto[];
  /** Price incidents that closed themselves in the last few hours (N328). */
  recentlyClosed: ClosedIncidentDto[];
}

/** Query string for GET /execution/stopped (cycle-records brief v0.2 §3.6). */
export const stoppedRunsQuery = z.object({
  accountId: z.string().uuid().optional(),
  strategyId: z.string().uuid().optional(),
  runtimeId: z.string().uuid().optional(),
  type: z.enum(['options', 'stock_etf']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type StoppedRunsQuery = z.input<typeof stoppedRunsQuery>;

/** Stopped runs, newest stop first, one page (brief v0.2 §3.6). */
export interface StoppedRunsDto {
  todaySession: string;
  /** Every stopped run the filters match, before the page. */
  total: number;
  runtimes: RuntimeSummaryDto[];
}

/** One recorded check of a cycle's Exit when (N657), as the runtime stored it. */
export interface CycleExitCheckDto {
  id: string;
  /** End of the newest bar the check read: for a daily rule, the close it judged. */
  dataTime: string;
  evaluatedAt: string;
  /** 'true', 'false' or 'unknown' (a value it needed was missing or stale). */
  result: string;
  /** The rule held and its trigger let it fire, so the Exit was placed. */
  fired: boolean;
  /** Leaf values by expression id, as stored with the check. */
  values: Record<string, string | null>;
}

/** A cycle's Exit when checks, newest first (N657). */
export interface CycleExitChecksDto {
  cycleId: string;
  /** The Exit when the run's version checks; null for runs without one. */
  condition: StrategyDefinition['exit']['condition'] | null;
  /** The instrument "this instrument" stands for in a group pick's cycle. */
  contextInstrumentId: string | null;
  symbols: Record<string, string>;
  checks: CycleExitCheckDto[];
  /** More checks are stored than the list holds. */
  more: boolean;
}

// ---------------------------------------------------------------------------
// Notifications (§16.3)

export const NOTIFICATION_KINDS = [
  'strategy_started',
  'strategy_stopped',
  'triggered',
  'order_rejected',
  'order_canceled',
  'partial_fill',
  'filled',
  'disconnect',
  'stale_data',
  'risk_pause',
  'reconciliation_mismatch',
  'billing',
  'share_received',
  'share_accepted',
  'share_declined',
  'storage_alert',
  'option_assigned',
  'option_called_away',
  'process_moved',
  'account_alert',
  'option_sit_outs',
  'corporate_action',
  'lab_alert',
] as const;
export type NotificationKindDto = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationDto {
  id: string;
  kind: NotificationKindDto;
  title: string;
  body: string;
  /** An in-app path. */
  link: string | null;
  createdAt: string;
  read: boolean;
}

export interface NotificationListDto {
  notifications: NotificationDto[];
  unread: number;
}

export const listNotificationsQuery = z.object({
  unread: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const markNotificationsReadRequest = z.union([
  z.object({ all: z.literal(true) }).strict(),
  z.object({ ids: z.array(z.uuid()).min(1).max(200) }).strict(),
]);
export type MarkNotificationsReadRequest = z.input<typeof markNotificationsReadRequest>;

/** Kinds that always show because they stop trading; they cannot be muted. */
export const ALWAYS_SHOWN_NOTIFICATION_KINDS = [
  'risk_pause',
  'reconciliation_mismatch',
  'disconnect',
  'billing',
] as const satisfies readonly NotificationKindDto[];

export interface NotificationPrefsDto {
  muted: NotificationKindDto[];
}

export const updateNotificationPrefsRequest = z
  .object({ muted: z.array(z.enum(NOTIFICATION_KINDS)).max(NOTIFICATION_KINDS.length) })
  .strict();
export type UpdateNotificationPrefsRequest = z.input<typeof updateNotificationPrefsRequest>;
