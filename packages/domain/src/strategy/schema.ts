import { z } from 'zod';
import { initialCapitalSchema } from './capital';
import { STOCK_GROUP_IDS } from '../market/stock-groups';
import { BAR_INTERVALS, MARKET_FIELDS, PRICE_ADJUSTMENTS, SESSIONS } from './catalog';

/**
 * Strategy definition, schema version 3 (Design v1.0 §6, §13.2; proposal §4.5;
 * the Strategy Lab simplification, ADR 0049; What to trade, Entry, Exit,
 * ADR 0073).
 *
 * A definition is a validated tree, never display text. It is stored as one
 * JSON document per immutable strategy version. Structural rules live here;
 * rules that need outside context (instruments, accounts, feeds) live in
 * validate.ts. Older documents are migrated on read (migrate-v1.ts, migrate-v2.ts).
 */
export const STRATEGY_SCHEMA_VERSION = 7 as const;

/** Decimal values travel as strings so no precision is lost (§17.1). */
export const decimalString = z
  .string()
  .regex(/^-?\d{1,18}(\.\d{1,10})?$/, 'Must be a decimal number');
export const positiveDecimalString = decimalString.refine(
  (v) => !v.startsWith('-') && /[1-9]/.test(v),
  'Must be greater than zero',
);

const id = z.string().min(1).max(64);
export type NodeId = string;

// ---------------------------------------------------------------------------
// Expressions (§6.4). Each market or indicator expression names its own
// instrument; nothing inherits a strategy-wide symbol.
// ---------------------------------------------------------------------------

const seriesSource = {
  instrumentId: z.string().uuid({ message: 'Choose an instrument' }),
  interval: z.enum(BAR_INTERVALS),
  adjustment: z.enum(PRICE_ADJUSTMENTS).default('split_and_dividend'),
  session: z.enum(SESSIONS).default('regular'),
};

export interface ConstantExpr {
  kind: 'constant';
  id: NodeId;
  value: string;
}
export interface MarketExpr {
  kind: 'market';
  id: NodeId;
  instrumentId: string;
  field: (typeof MARKET_FIELDS)[number];
  interval: (typeof BAR_INTERVALS)[number];
  adjustment: (typeof PRICE_ADJUSTMENTS)[number];
  session: (typeof SESSIONS)[number];
  /** Bars back from the current one: 0 is the latest completed bar. */
  offset: number;
}
export interface IndicatorExpr {
  kind: 'indicator';
  id: NodeId;
  name: string;
  params: Record<string, number | string>;
  instrumentId: string;
  field: (typeof MARKET_FIELDS)[number];
  interval: (typeof BAR_INTERVALS)[number];
  adjustment: (typeof PRICE_ADJUSTMENTS)[number];
  session: (typeof SESSIONS)[number];
  offset: number;
}
/**
 * What a strategy holds in the current cycle (Design v1.0 §6.4 extension).
 * Values exist only once Entry legs have filled, so they belong in Exit rules
 * and Exit order prices. The mark is the close of the latest completed bar at
 * the expression's interval, which also sets how often the rule is checked.
 */
/**
 * `off_peak_pct` (N217, ADR 0074): how far the latest close is off the best
 * close since Entry filled, in percent (below it for a long, above it for a
 * short). It is the trailing stop as an Exit when condition, read at the
 * Check Exit bar size like the stops (O144).
 */
/** `minutes_held` (N255): whole minutes since the cycle's earliest Entry fill, the intraday time stop. */
export const POSITION_FIELDS = [
  'entry_price',
  'gain_pct',
  'pnl',
  'quantity',
  'off_peak_pct',
  'days_held',
  'minutes_held',
  'atrs_below_entry',
  'expected_moves_1d',
  'expected_moves_5d',
] as const;
export type PositionField = (typeof POSITION_FIELDS)[number];
export interface PositionExpr {
  kind: 'position';
  id: NodeId;
  instrumentId: string;
  field: PositionField;
  /** `atrs_below_entry` only: the ATR period (N221); 20 when absent. */
  period?: number | undefined;
  interval: (typeof BAR_INTERVALS)[number];
  adjustment: (typeof PRICE_ADJUSTMENTS)[number];
  session: (typeof SESSIONS)[number];
}
export const CALC_OPS = ['add', 'sub', 'mul', 'div', 'neg', 'abs', 'min', 'max'] as const;
export interface CalcExpr {
  kind: 'calc';
  id: NodeId;
  op: (typeof CALC_OPS)[number];
  args: Expr[];
}
/**
 * A named metric from the shared metric registry (v1.2 item 1, principle 3):
 * the same definition serves conditions, Selection-group ranking and the
 * screener. Metrics read daily bars; `params` follow the metric's spec.
 */
export interface MetricExpr {
  kind: 'metric';
  id: NodeId;
  metric: string;
  params: Record<string, number | string>;
  instrumentId: string;
  /** Bars back from the current one, as on market values (absent is 0). */
  offset?: number | undefined;
}
/**
 * A statistical function over any expression, evaluated bar by bar over its
 * own history (v1.2 item 3): standard deviation, z-score and Bollinger bands
 * of a price, a calculated spread or another indicator, and the Bollinger
 * BandWidth (v1.2 item 5).
 */
export const STAT_FUNCTIONS = [
  'STDDEV',
  'ZSCORE',
  'BB_UPPER',
  'BB_MIDDLE',
  'BB_LOWER',
  'BANDWIDTH',
] as const;
export type StatFunction = (typeof STAT_FUNCTIONS)[number];
export interface StatExpr {
  kind: 'stat';
  id: NodeId;
  fn: StatFunction;
  input: Expr;
  period: number;
  /** Band width in standard deviations, for the Bollinger functions and BandWidth. */
  multiplier?: string | undefined;
  /** Bars back from the current one, as on market values. */
  offset?: number | undefined;
}
export type Expr =
  ConstantExpr | MarketExpr | IndicatorExpr | PositionExpr | CalcExpr | MetricExpr | StatExpr;

const offset = z.number().int().min(0).max(500).default(0);

export const constantExprSchema = z.object({
  kind: z.literal('constant'),
  id,
  value: decimalString,
});
export const marketExprSchema = z.object({
  kind: z.literal('market'),
  id,
  field: z.enum(MARKET_FIELDS),
  offset,
  ...seriesSource,
});
export const indicatorExprSchema = z.object({
  kind: z.literal('indicator'),
  id,
  name: z.string().min(1).max(32),
  params: z.record(z.string(), z.union([z.number(), z.string().max(32)])),
  field: z.enum(MARKET_FIELDS),
  offset,
  ...seriesSource,
});

export const positionExprSchema = z.object({
  kind: z.literal('position'),
  id,
  field: z.enum(POSITION_FIELDS),
  period: z.number().int().min(1).max(500).optional(),
  ...seriesSource,
});

export const metricExprSchema = z.object({
  kind: z.literal('metric'),
  id,
  metric: z.string().min(1).max(40),
  params: z.record(z.string(), z.union([z.number(), z.string().max(64)])),
  instrumentId: z.string().uuid({ message: 'Choose an instrument' }),
  offset: z.number().int().min(0).max(500).optional(),
});

const statExprSchema = z.object({
  kind: z.literal('stat'),
  id,
  fn: z.enum(STAT_FUNCTIONS),
  get input(): z.ZodType<Expr> {
    return exprSchema;
  },
  period: z.number().int().min(2, 'Use at least 2 bars').max(500),
  multiplier: positiveDecimalString.optional(),
  offset: z.number().int().min(0).max(500).optional(),
});

const calcExprSchema = z
  .object({
    kind: z.literal('calc'),
    id,
    op: z.enum(CALC_OPS),
    get args(): z.ZodArray<z.ZodType<Expr>> {
      return z.array(exprSchema);
    },
  })
  .superRefine((c, ctx) => {
    const unary = c.op === 'neg' || c.op === 'abs';
    const variadic = c.op === 'min' || c.op === 'max';
    const n = c.args.length;
    const ok = unary ? n === 1 : variadic ? n >= 2 : n === 2;
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['args'],
        message: unary
          ? `${c.op} takes exactly one value`
          : variadic
            ? `${c.op} takes at least two values`
            : `${c.op} takes exactly two values`,
      });
    }
  });

export const exprSchema: z.ZodType<Expr> = z.discriminatedUnion('kind', [
  constantExprSchema,
  marketExprSchema,
  indicatorExprSchema,
  positionExprSchema,
  calcExprSchema,
  metricExprSchema,
  statExprSchema,
]);

// ---------------------------------------------------------------------------
// Conditions (§6.4): Boolean groups of comparisons with AND/OR and NOT.
// ---------------------------------------------------------------------------

export const COMPARISON_OPERATORS = [
  'lt',
  'lte',
  'gt',
  'gte',
  'eq',
  'neq',
  'crosses_above',
  'crosses_below',
  'between',
  'outside',
  'is_available',
  'is_stale',
  // A yes/no metric such as Earnings window needs nothing to compare with (N216).
  'is_true',
  // Standings (N437, ADR 0130): the pattern miner's four atom forms, on a metric.
  'top_quintile',
  'bottom_quintile',
  'own_high',
  'own_low',
  // Tenths across the group's members that day (discovery value v2 B1, N981).
  'top_tenth',
  'bottom_tenth',
] as const;
export type ComparisonOperator = (typeof COMPARISON_OPERATORS)[number];

/** A metric's standing on the day (N437, ADR 0130): across the group, or in its own past year. */
export const STANDING_OPERATORS = [
  'top_quintile',
  'bottom_quintile',
  'own_high',
  'own_low',
  'top_tenth',
  'bottom_tenth',
] as const;
export type StandingOperator = (typeof STANDING_OPERATORS)[number];
/** Ranked across the group's members that day: groups only (N441 in Phase 2). */
export const CROSS_STANDINGS: readonly ComparisonOperator[] = [
  'top_quintile',
  'bottom_quintile',
  'top_tenth',
  'bottom_tenth',
];
/** Ranked in the instrument's own previous known values: any strategy. */
export const OWN_STANDINGS: readonly ComparisonOperator[] = ['own_high', 'own_low'];
export const isStanding = (op: ComparisonOperator): op is StandingOperator =>
  (STANDING_OPERATORS as readonly string[]).includes(op);

export const UNARY_OPERATORS: readonly ComparisonOperator[] = [
  'is_available',
  'is_stale',
  'is_true',
  ...STANDING_OPERATORS,
];
export const RANGE_OPERATORS: readonly ComparisonOperator[] = ['between', 'outside'];

export interface Comparison {
  kind: 'comparison';
  id: NodeId;
  left: Expr;
  operator: ComparisonOperator;
  /** Absent for unary operators. */
  right?: Expr | undefined;
  /** Upper bound for range operators; `right` is the lower bound. */
  upper?: Expr | undefined;
}
export interface ConditionGroup {
  kind: 'group';
  id: NodeId;
  op: 'and' | 'or';
  negate: boolean;
  children: ConditionNode[];
}
export type ConditionNode = ConditionGroup | Comparison;

export const comparisonSchema = z
  .object({
    kind: z.literal('comparison'),
    id,
    left: exprSchema,
    operator: z.enum(COMPARISON_OPERATORS),
    right: exprSchema.optional(),
    upper: exprSchema.optional(),
  })
  .superRefine((c, ctx) => {
    const unary = UNARY_OPERATORS.includes(c.operator);
    const range = RANGE_OPERATORS.includes(c.operator);
    if (!unary && !c.right) {
      ctx.addIssue({ code: 'custom', path: ['right'], message: 'Add a value to compare with' });
    }
    if (range && !c.upper) {
      ctx.addIssue({ code: 'custom', path: ['upper'], message: 'Add an upper bound' });
    }
  });

export const conditionGroupSchema = z.object({
  kind: z.literal('group'),
  id,
  op: z.enum(['and', 'or']),
  negate: z.boolean().default(false),
  get children(): z.ZodArray<z.ZodType<ConditionNode>> {
    return z.array(conditionNodeSchema);
  },
});

export const conditionNodeSchema: z.ZodType<ConditionNode> = z.discriminatedUnion('kind', [
  conditionGroupSchema,
  comparisonSchema,
]);

// ---------------------------------------------------------------------------
// Planned orders and timing (§6.6, §6.8)
// ---------------------------------------------------------------------------

export const ORDER_SIDES = [
  'buy',
  'sell',
  'sell_short',
  'buy_to_cover',
  'close',
  'reduce',
] as const;
export type OrderSide = (typeof ORDER_SIDES)[number];
/**
 * `risk` (one risk quantity, ADR 0049): lose at most an amount if the stop is
 * hit. The amount is dollars or a % of equity; the distance to the stop is
 * the leg's stop price, or the Entry's risk distance (ATR × multiple).
 */
/**
 * `pct_capital` (N534, ADR 0148): a fixed share of the strategy's initial
 * capital, never of current equity. Stock and ETF legs of rules strategies
 * only; a run or back test trades it as the dollar amount it comes to
 * (`bindCapital`).
 */
export const QUANTITY_TYPES = ['units', 'notional', 'pct_equity', 'risk', 'pct_capital'] as const;
export type QuantityType = (typeof QUANTITY_TYPES)[number];
export const RISK_AMOUNT_UNITS = ['dollars', 'pct_equity'] as const;
export const RISK_DISTANCES = ['stop_price', 'atr'] as const;
export const ORDER_TYPES = ['market', 'limit', 'stop', 'stop_limit'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];
export const TIME_IN_FORCE = ['day', 'gtc', 'ioc', 'fok'] as const;
export const RELATIVE_UNITS = ['s', 'min', 'h', 'd'] as const;
export const PHASE_EVENTS = [
  'entry_trigger',
  'entry_submitted',
  'entry_partial_fill',
  'entry_full_fill',
  'position_opened',
] as const;
export type PhaseEvent = (typeof PHASE_EVENTS)[number];
export const LEG_EVENTS = ['submitted', 'filled'] as const;

/** ISO 8601 with an explicit offset; a time without a zone is invalid (§6.8). */
const zonedTimestamp = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/,
    'Enter a date and time with a time zone',
  )
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Not a real date and time');

export const timingSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('immediate') }),
  z.object({
    mode: z.literal('exact'),
    at: zonedTimestamp,
    /** IANA zone the user picked, kept for display; `at` carries the offset. */
    zone: z.string().min(1),
  }),
  z.object({
    mode: z.literal('relative'),
    amount: z.number().positive('Delay must be greater than zero').max(100_000),
    unit: z.enum(RELATIVE_UNITS),
    reference: z.union([
      z.object({ kind: z.literal('phase'), event: z.enum(PHASE_EVENTS) }),
      z.object({ kind: z.literal('leg'), legId: id, event: z.enum(LEG_EVENTS) }),
    ]),
  }),
]);
export type Timing = z.infer<typeof timingSchema>;

export const QUANTITY_ROUNDINGS = ['up', 'down', 'nearest'] as const;
export type QuantityRounding = (typeof QUANTITY_ROUNDINGS)[number];

/**
 * The options form of a leg (options trading brief v0.2 §5.1, ADR 0123): the
 * leg's `instrumentId` stays the underlying, and this names a picker rule, not
 * a contract. The resolver turns it into one contract when the order is
 * decided (§6). Absent on every stock and ETF leg, so older definitions parse
 * and hash unchanged.
 */
export const OPTION_RIGHTS = ['call', 'put'] as const;
export const optionStrikeRuleSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('atm') }),
  /** +p is p% out of the money for both rights; negative is in the money. */
  z.object({ type: z.literal('moneynessPct'), pct: z.number().min(-50).max(50) }),
  /**
   * Phase O2 (§10): the strike whose delta is nearest this, as an absolute
   * value (0.30 is a 30-delta call or put), from the broker's Greeks at decision
   * time, or the app's own from the same quote when the broker gives none.
   */
  z.object({ type: z.literal('delta'), delta: z.number().min(0.05).max(0.95) }),
]);
export const optionLegSchema = z.object({
  right: z.enum(OPTION_RIGHTS),
  strikeRule: optionStrikeRuleSchema,
  expiryRule: z.object({
    targetDte: z.number().int().min(1).max(730),
    minDte: z.number().int().min(0).max(730),
    /**
     * N931: pass over an expiry on which no contract of the leg's right has
     * open interest yet (usually one listed in the last session or two). On
     * paper read from the day's contract list; in a back test, no contract of
     * that right traded on any day before the decision day. Absent is off, so
     * older definitions parse and hash unchanged.
     */
    skipNoOpenInterest: z.boolean().optional(),
  }),
});
export type OptionLeg = z.infer<typeof optionLegSchema>;
export type OptionStrikeRule = z.infer<typeof optionStrikeRuleSchema>;

export const plannedOrderSchema = z.object({
  id,
  legLabel: z.string().trim().min(1, 'Name this leg').max(40),
  instrumentId: z.string().uuid({ message: 'Choose an instrument' }),
  accountId: z.string().uuid({ message: 'Choose an account' }),
  side: z.enum(ORDER_SIDES),
  quantity: z.object({
    type: z.enum(QUANTITY_TYPES),
    value: positiveDecimalString,
    /**
     * How a fractional size becomes whole lots. `up` (the builder's default
     * since N273) rounds up, so a size below one unit buys one. Absent still
     * parses as `down`, so saved strategies keep sizing as before.
     */
    rounding: z.enum(QUANTITY_ROUNDINGS).default('down'),
    /** `risk` only: whether `value` is dollars or a % of equity. */
    amountIn: z.enum(RISK_AMOUNT_UNITS).optional(),
    /** `risk` only: the stop distance, from the leg's stop price or the Entry's risk distance. */
    distanceFrom: z.enum(RISK_DISTANCES).optional(),
  }),
  orderType: z.enum(ORDER_TYPES),
  limitPrice: exprSchema.optional(),
  stopPrice: exprSchema.optional(),
  timeInForce: z.enum(TIME_IN_FORCE).default('day'),
  timing: timingSchema.prefault({ mode: 'immediate' }),
  notes: z.string().max(500).optional(),
  /**
   * Entry legs only (v1.2 item 2): the leg fires only when the Entry
   * condition and this condition are both true. Expressions on the leg's
   * own instrument may use `CONTEXT_INSTRUMENT_ID`.
   */
  legCondition: conditionGroupSchema.optional(),
  /** Options legs only (§5.1): the contract picker; `instrumentId` is the underlying. */
  option: optionLegSchema.optional(),
});
export type PlannedOrder = z.infer<typeof plannedOrderSchema>;

/** Whether a leg trades options (§5.1). */
export const isOptionLeg = (o: Pick<PlannedOrder, 'option'>): boolean => o.option !== undefined;

// ---------------------------------------------------------------------------
// Phases, execution policy and risk (§6.5, §6.7, §6.9, §8.6)
// ---------------------------------------------------------------------------

export const TRIGGER_MODES = ['on_transition', 'while_true', 'once_per_cycle'] as const;

/**
 * When a phase's condition fires (§6.5): the builder's one "Fire when"
 * control. `once_per_cycle` fires once per cycle: the Entry trigger re-arms
 * when a cycle closes. The cooldown counts evaluations (bars), not seconds.
 */
export const triggerSchema = z.object({
  mode: z.enum(TRIGGER_MODES).default('on_transition'),
  cooldownBars: z.number().int().min(0).max(1000).default(0),
  confirmationBars: z.number().int().min(0).max(100).default(0),
});
export type Trigger = z.infer<typeof triggerSchema>;
export const DEFAULT_TRIGGER: Trigger = {
  mode: 'on_transition',
  cooldownBars: 0,
  confirmationBars: 0,
};

/**
 * "Immediately" (N273): fires on every check the condition is true, with
 * nothing to confirm or wait for. The Fire when a new strategy, phase or
 * entry group starts with; the builder hides the other Fire when fields.
 */
export const IMMEDIATE_TRIGGER: Trigger = {
  mode: 'while_true',
  cooldownBars: 0,
  confirmationBars: 0,
};

/** Whether a Fire when is "Immediately": any check the condition holds fires. */
export const isImmediateTrigger = (t: Trigger | undefined): boolean =>
  !t || (t.mode === 'while_true' && t.confirmationBars === 0 && t.cooldownBars === 0);

export const phaseSchema = z.object({
  condition: conditionGroupSchema,
  trigger: triggerSchema.prefault({}),
  orders: z.array(plannedOrderSchema).max(20),
});
export type Phase = z.infer<typeof phaseSchema>;

// ---------------------------------------------------------------------------
// v1.2: Selection groups, per-leg fire mode, exit rules and the schedule.
// Every field is optional and absent on v1.1 definitions, so they parse,
// hash and run exactly as before (design principle 5).
// ---------------------------------------------------------------------------

/**
 * The schedules before N227, as saved: bar cadences (every 1-minute, 5-minute
 * or hourly bar), once a day after the close, and calendar periods, with
 * `at` for a check after the open (N226). Still read; converted by
 * `scheduleFrom` when parsed.
 */
export const SCHEDULE_FREQUENCIES = [
  'bar1m',
  'bar5m',
  'bar1h',
  'daily',
  'weekly',
  'monthEnd',
  'quarterEnd',
  'yearEnd',
] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];
export const SCHEDULE_TIMES = ['close', 'open1m', 'open5m', 'open1h'] as const;
export type ScheduleTime = (typeof SCHEDULE_TIMES)[number];

/**
 * When a part is checked (N227, ADR 0078), in three choices: which bar, its
 * size, and on which days. `entry.schedule` gates Entry and a group's filter
 * and ranking; `exit.schedule` gates Exit (ADR 0073).
 *
 * - which: every bar of that size, the 1st or 2nd of the session, the last
 *   (ending at the close, so checked after the close), before the open, or
 *   before the close (at the end of the bar that ends one bar before the
 *   close, so orders fill in the session; N925).
 * - bar: 1-minute, 5-minute, 30-minute, hourly or daily. Every 1-day bar is
 *   once a day after the close.
 * - days: every trading day, or the last trading day of each week, month,
 *   quarter or year.
 */
export const SCHEDULE_WHICH = [
  'every',
  'first',
  'second',
  'last',
  'beforeOpen',
  'beforeClose',
] as const;
export type ScheduleWhich = (typeof SCHEDULE_WHICH)[number];
export const SCHEDULE_BARS = ['1m', '5m', '30m', '1h', '1d'] as const;
export type ScheduleBar = (typeof SCHEDULE_BARS)[number];
export const SCHEDULE_DAYS = ['daily', 'weekly', 'monthEnd', 'quarterEnd', 'yearEnd'] as const;
export type ScheduleDays = (typeof SCHEDULE_DAYS)[number];

/**
 * An optional time window on a check (N943, ADR 0236): the check runs only
 * when its bar ends between `from` and `to` (both included, New York wall
 * clock, every trading session), on days from `firstDate` to `lastDate` when
 * set (both included). Never at or after a session's close. Absent: no
 * window, the check behaves as it always has.
 */
export interface ScheduleWindow {
  /** HH:MM, America/New_York. */
  from: string;
  /** HH:MM, America/New_York; at least `from`. */
  to: string;
  /** YYYY-MM-DD: the first session the window applies on. */
  firstDate?: string | undefined;
  /** YYYY-MM-DD: the last session the window applies on. */
  lastDate?: string | undefined;
}

export interface Schedule {
  which: ScheduleWhich;
  bar: ScheduleBar;
  days: ScheduleDays;
  /** N943: only check inside this time window. */
  window?: ScheduleWindow | undefined;
}

/** A schedule saved before N227 (`{ frequency, at }`) in the three choices; same checks. */
export function scheduleFrom(frequency: ScheduleFrequency, at?: ScheduleTime): Schedule {
  switch (frequency) {
    case 'bar1m':
      return { which: 'every', bar: '1m', days: 'daily' };
    case 'bar5m':
      return { which: 'every', bar: '5m', days: 'daily' };
    case 'bar1h':
      return { which: 'every', bar: '1h', days: 'daily' };
    default:
      if (at === 'open1m') return { which: 'first', bar: '1m', days: frequency };
      if (at === 'open5m') return { which: 'first', bar: '5m', days: frequency };
      if (at === 'open1h') return { which: 'first', bar: '1h', days: frequency };
      return { which: 'every', bar: '1d', days: frequency };
  }
}

const windowTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Use a time as HH:MM, for example 15:50' });
const windowDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Use a date as YYYY-MM-DD' });

/** N943 (ADR 0236): a check's optional time window. */
export const scheduleWindowSchema = z.object({
  from: windowTime,
  to: windowTime,
  firstDate: windowDate.optional(),
  lastDate: windowDate.optional(),
});

const newScheduleSchema = z.object({
  which: z.enum(SCHEDULE_WHICH),
  bar: z.enum(SCHEDULE_BARS),
  days: z.enum(SCHEDULE_DAYS),
  window: scheduleWindowSchema.optional(),
});
const legacyScheduleSchema = z.object({
  frequency: z.enum(SCHEDULE_FREQUENCIES),
  at: z.enum(SCHEDULE_TIMES).optional(),
});

/** Reads both shapes; saved strategies are not rewritten, so their hashes stay. */
export const scheduleSchema: z.ZodType<Schedule> = z.union([
  newScheduleSchema,
  legacyScheduleSchema.transform((s) => scheduleFrom(s.frequency, s.at)),
]);

/** A metric from the registry with its parameters (see metrics.ts). */
export const metricRefSchema = z.object({
  metric: z.string().min(1).max(40),
  params: z.record(z.string(), z.union([z.number(), z.string().max(64)])).default({}),
});
export type MetricRef = z.infer<typeof metricRefSchema>;

/** The built-in stock groups (ADR 0080): S&P 500, Nasdaq 100, Dow 30, … and the S&P 500 sectors. */
export const BUILTIN_UNIVERSES = STOCK_GROUP_IDS;
export type BuiltinUniverse = (typeof BUILTIN_UNIVERSES)[number];

/** A group's members (ADR 0073): a built-in universe or the person's own list. */
export const groupUniverseSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('builtin'),
    id: z.enum(BUILTIN_UNIVERSES),
    /**
     * N1001 (ADR 0262): back tests read the group's member history only, and fail (never fall
     * back to today's list) when the run's days, warm-up included, lie outside it. Absent is
     * today's behaviour.
     */
    historicalOnly: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('list'),
    instrumentIds: z
      .array(z.string().uuid({ message: 'Choose an instrument' }))
      .min(1, 'Add at least one instrument to the list')
      .max(600),
  }),
]);
export type GroupUniverse = z.infer<typeof groupUniverseSchema>;

export const selectionCountSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('fixed'), value: z.number().int().min(1).max(600) }),
  z.object({ type: z.literal('percent'), value: z.number().gt(0).max(100) }),
]);
export type SelectionCount = z.infer<typeof selectionCountSchema>;

/** Rank by a metric, highest or lowest first, and keep the top N or N%. */
export const groupRankingSchema = metricRefSchema.extend({
  /** Highest value first, or lowest first (cheapest by P/E style). */
  direction: z.enum(['desc', 'asc']),
  count: selectionCountSchema,
});
export type GroupRanking = z.infer<typeof groupRankingSchema>;

/**
 * What to trade (ADR 0073), the first part of every strategy.
 *
 * - `assets`: specific instruments, the ones the Entry legs trade (so they
 *   can never disagree). One is the usual case; several are entered and
 *   exited together as one position. The builder picks them in What to trade
 *   and writes them to the legs.
 * - `group`: a universe, an optional filter each member must pass, then an
 *   optional ranking. Each candidate is traded on its own by the one Entry
 *   leg ("each pick"). Without a ranking every member that passes is a
 *   candidate, up to the risk limit on instruments held.
 */
export const tradeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assets') }),
  z.object({
    kind: z.literal('group'),
    universe: groupUniverseSchema,
    /** Evaluated per member before ranking; failing or unknown members are left out. */
    filter: conditionGroupSchema.optional(),
    ranking: groupRankingSchema.optional(),
    /**
     * The Entry leg's amount is the total, split equally over the N picks
     * (schema 2's form, kept for converted strategies). Absent: per pick.
     */
    splitTotal: z.boolean().optional(),
  }),
]);
export type Trade = z.infer<typeof tradeSchema>;
export type GroupTrade = Extract<Trade, { kind: 'group' }>;

/**
 * Schema 2's "Selection group of these legs" (ADR 0049 D3), kept as saved
 * (ADR 0073): the Entry legs are ranked by the metric and the top N
 * qualifying legs fire, each with its own quantity. The builder no longer
 * offers it.
 */
export const rankedLegsSchema = groupRankingSchema.extend({
  preFilter: conditionGroupSchema.optional(),
});
export type RankedLegs = z.infer<typeof rankedLegsSchema>;

export const POSITION_DIRECTIONS = ['long', 'short'] as const;
export type PositionDirection = (typeof POSITION_DIRECTIONS)[number];

/**
 * One risk distance per Entry (ADR 0049): the stop is `atrMultiple` ×
 * ATR(`atrPeriod`) of daily bars from the entry price. Risk-sized legs that
 * size from the ATR read it, and so does the ATR stop unless it overrides it,
 * so sizing and the stop can't drift apart.
 */
export const riskDistanceSchema = z.object({
  atrPeriod: z.number().int().min(1).max(500),
  atrMultiple: positiveDecimalString,
});
export type RiskDistance = z.infer<typeof riskDistanceSchema>;

export const entryPhaseSchema = phaseSchema.extend({
  /** When Entry (and a group's filter and ranking) is checked; absent: `defaultSchedule`. */
  schedule: scheduleSchema.optional(),
  risk: riskDistanceSchema.optional(),
  /** Kept as saved (ADR 0073): schema 2's ranked legs. */
  rankedLegs: rankedLegsSchema.optional(),
});
export type EntryPhase = z.infer<typeof entryPhaseSchema>;

export const EXIT_RULE_KINDS = [
  'timeStop',
  'atrStop',
  'expectedMove',
  'trailingStop',
  'leftGroup',
  'optionTarget',
  'optionDte',
  'optionRoll',
] as const;
export const EXPECTED_MOVE_SIDES = ['either', 'gain', 'loss'] as const;
export const exitRuleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('timeStop'),
    id,
    /** Trading days held, counting the day the position opened. */
    barsHeld: z.number().int().min(1, 'Hold for at least 1 day').max(2520),
  }),
  /**
   * v1.2 item 9: exit when a daily close crosses the entry price minus (long)
   * or plus (short) the stop distance as measured at entry: the Entry's risk
   * distance, or `override` when the person set one of its own (ADR 0049).
   * The level is fixed at entry; a trailing stop is not part of this round.
   */
  z.object({
    kind: z.literal('atrStop'),
    id,
    override: riskDistanceSchema.optional(),
  }),
  /**
   * Options brief v2 §10 item 10 (ADR 0053): exit when a daily close has moved
   * from the entry price by more than `multiple` × the expected move recorded
   * when Entry was decided (the options signal over `horizon` days). The move
   * is fixed at entry; `side` limits it to a gain or a loss.
   */
  z.object({
    kind: z.literal('expectedMove'),
    id,
    horizon: z.union([z.literal(1), z.literal(5)]),
    multiple: positiveDecimalString,
    side: z.enum(EXPECTED_MOVE_SIDES),
  }),
  /**
   * ADR 0059: exit when a daily close is more than `percent` % below the
   * highest close since Entry filled (above the lowest, for a short). The
   * peak starts at the entry price and only moves in the position's favour.
   */
  z.object({
    kind: z.literal('trailingStop'),
    id,
    percent: positiveDecimalString.refine((v) => Number(v) < 100, 'Use less than 100%'),
  }),
  /**
   * ADR 0073, groups only: at each Entry check, sell a holding that no longer
   * passes the filter or the ranking (schema 2's rebalance exit; its absence
   * is schema 2's `keepHoldings`).
   */
  z.object({ kind: z.literal('leftGroup'), id }),
  /**
   * Options brief v0.2 §8.4 (ADR 0123), options legs only: exit when a
   * position's premium has gained `pct` % of what was paid for it (O2 reads
   * a combo's max profit). Reads the contract premium, never the underlying.
   */
  z.object({
    kind: z.literal('optionTarget'),
    id,
    pct: positiveDecimalString.refine((v) => Number(v) <= 1000, 'Use 1000% or less'),
  }),
  /** §8.4: close a contract when it has `days` calendar days or fewer to expiry. */
  z.object({
    kind: z.literal('optionDte'),
    id,
    days: z.number().int().min(1, 'Close at least 1 day before expiry').max(365),
  }),
  /**
   * Phase O3 (ADR 0123): roll a contract when it has `days` calendar days or
   * fewer to expiry: close what the cycle holds in options and open them again
   * from the Entry's rules, in the same cycle (shares a covered call sells on
   * stay held).
   */
  z.object({
    kind: z.literal('optionRoll'),
    id,
    days: z.number().int().min(1, 'Roll at least 1 day before expiry').max(365),
  }),
]);
export type ExitRule = z.infer<typeof exitRuleSchema>;

export const exitPhaseSchema = phaseSchema.extend({
  /**
   * Absent with a Selection group or per-leg conditions: there the Exit
   * condition is checked directly on every bar, with no trigger (ADR 0049).
   */
  trigger: triggerSchema.optional(),
  /** "Mirror Entry legs" (ADR 0049): the Exit legs are generated from the Entry legs. */
  mirrorEntry: z.boolean().optional(),
  /** Rules combined with the Exit condition by OR: the first to trigger exits. */
  rules: z.array(exitRuleSchema).max(6).optional(),
  /**
   * When the Exit condition and the exit rules are checked (ADR 0073). Absent:
   * on every bar the run steps on, as schema 2 did.
   */
  schedule: scheduleSchema.optional(),
});
export type ExitPhase = z.infer<typeof exitPhaseSchema>;

/**
 * v1.2 item 8: another entry group, with its own direction, Entry and Exit.
 * The strategy's own Entry and Exit are the first group; these follow it.
 * Exits belong to their group, as the strategy's Exit belongs to its Entry.
 */
export const entryGroupSchema = z.object({
  id,
  label: z.string().trim().min(1, 'Name this group').max(40),
  entry: entryPhaseSchema,
  exit: exitPhaseSchema,
});
export type EntryGroup = z.infer<typeof entryGroupSchema>;

export const executionSchema = z.object({
  multiLegPolicy: z.enum(['concurrent', 'sequential', 'after_prior_fill']),
  /** Leg ids in submission order, for sequential policies. */
  legOrder: z.array(id).optional(),
  legTimeoutSec: z.number().int().min(1).max(86_400),
  onLegFailure: z.enum(['cancel_remaining', 'flatten_filled', 'leave_and_alert']),
  entryMilestone: z.enum(['full_fill', 'partial_fill']),
  reentry: z.object({
    mode: z.enum(['single_cycle', 'pyramid', 'independent_cycles']),
    cap: z.number().int().min(1).max(100).optional(),
  }),
  marketHoursPolicy: z.enum(['queue', 'cancel', 'extended_if_supported']),
  holidayCalendar: z.enum(['NYSE']),
  staleDataSec: z.number().int().min(1).max(86_400),
  /**
   * "Allow timed entries without conditions" (ADR 0049): legs with an exact or
   * relative timing go at their time alone, without the phase condition, and
   * an exact-timed Entry leg can open a cycle by itself (§6.8).
   */
  timingOnly: z.boolean().optional(),
  /**
   * "Flatten at session end" (N256): at the last bar of each regular session,
   * after Exit when, anything still held closes at that bar's close with exit
   * reason "Session end". Needs intraday bars; absent is off.
   */
  flattenAtSessionEnd: z.boolean().optional(),
});
export type ExecutionPolicy = z.infer<typeof executionSchema>;

export const riskProfileSchema = z.object({
  maxOrderNotional: positiveDecimalString.optional(),
  maxStrategyExposure: positiveDecimalString.optional(),
  maxActiveOrders: z.number().int().min(1).max(1000).optional(),
  dailyLossLimit: positiveDecimalString.optional(),
  priceCollarPct: positiveDecimalString.optional(),
  /** How many instruments may be held at once (not orders: see maxActiveOrders). */
  maxInstrumentsHeld: z.number().int().min(1).max(1000).optional(),
  maxDrawdownPct: positiveDecimalString.optional(),
  /**
   * Strategy trailing stop (N290, ADR 0099): once the strategy holds
   * positions, every position closes when the strategy's value falls more than
   * this % of the money in its positions below its best since entry. Absent is
   * off; new strategies start at 1%.
   */
  trailingStopPct: positiveDecimalString.optional(),
  /**
   * The user set the trailing stop themselves (O231, 2026-11-27), so the
   * options default (off) never overrides it. Absent: the value, if any, is
   * the creation default.
   */
  trailingStopSet: z.literal(true).optional(),
  /**
   * The person typed Maximum order size or Maximum strategy exposure
   * themselves (D-f, N536): the figure is then pinned when the initial
   * capital changes. Absent: a limit at its default share of the capital
   * follows the capital.
   */
  maxOrderNotionalSet: z.literal(true).optional(),
  maxStrategyExposureSet: z.literal(true).optional(),
});
export type RiskProfile = z.infer<typeof riskProfileSchema>;

/** Risk limits that must be set before activation (§6.10, decisions of 2026-10-04). */
export const REQUIRED_RISK_LIMITS = [
  'maxOrderNotional',
  'maxStrategyExposure',
  'maxActiveOrders',
  'dailyLossLimit',
  'priceCollarPct',
] as const satisfies readonly (keyof RiskProfile)[];

/**
 * An options process (process brief v0.1, ADR 0127; N417): the Wheel
 * generalized. A list of blocks, each one options leg of the Entry (keyed by
 * the block's id: its side says Sell or Buy, its option says Put or Call, and
 * its strike and expiry rules are the leg's), with what to do when the
 * block's position ends: go to another block, repeat this one, or end. Each
 * unit walks the blocks on its own track (C1, Yong 2026-11-29); how many
 * contracts to open is the planner's, from the run's book, never the legs'
 * quantities. The Wheel is its preset (`WHEEL_DEFAULTS`). Absent on every
 * other strategy.
 */
export const PROCESS_MAX_BLOCKS = 6;

/** Where a block's outcome leads. */
export const processTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('repeat') }),
  z.object({ kind: z.literal('end') }),
  z.object({ kind: z.literal('block'), blockId: z.string().min(1) }),
  /**
   * N734: the cycle closes and the unit waits, holding no new position, until
   * the Entry condition fires at a scheduled check (the Entry's own Fire
   * when); it then starts again at Block 1. Repeat still rolls at once.
   */
  z.object({ kind: z.literal('awaitEntry') }),
]);
export type ProcessTarget = z.infer<typeof processTargetSchema>;

/** The exits a block may set on its own position (brief §2): the options exit rules. */
export const processExitSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('optionTarget'),
    id,
    pct: positiveDecimalString.refine((v) => Number(v) <= 1000, 'Use 1000% or less'),
  }),
  z.object({
    kind: z.literal('optionDte'),
    id,
    days: z.number().int().min(1, 'Close at least 1 day before expiry').max(365),
  }),
  z.object({
    kind: z.literal('optionRoll'),
    id,
    days: z.number().int().min(1, 'Roll at least 1 day before expiry').max(365),
  }),
  /**
   * A sold set's stop (N565, ADR 0154): close the set when buying it back
   * costs `multiple` x the credit taken at entry or more. The net loss at the
   * trigger is (multiple - 1) x the credit.
   */
  z.object({
    kind: z.literal('optionStop'),
    id,
    multiple: positiveDecimalString
      .refine((v) => Number(v) > 1, 'Use a multiple above 1')
      .refine((v) => Number(v) <= 100, 'Use 100 or less'),
  }),
  /**
   * The delta-touch exit (missing-exits brief §3 A, N714): close when a sold
   * leg's absolute delta reaches `delta`. `scope` says what closes: the whole
   * set (absent reads as it) or the touched leg only. Sold blocks only.
   */
  z.object({
    kind: z.literal('optionDelta'),
    id,
    delta: positiveDecimalString.refine((v) => Number(v) < 1, 'Use a delta below 1'),
    scope: z.enum(['set', 'leg']).optional(),
  }),
  /**
   * The expiry-day pin-risk close (brief §3 B, N715): on the expiry date, from
   * `time` New York time, each sold leg in the money, or within `bufferPct` %
   * of its strike, closes; the other legs ride to expiry. On a sold set it
   * replaces the built-in 15:00 whole-set close. Sold blocks only.
   */
  z.object({
    kind: z.literal('optionPin'),
    id,
    time: z
      .string()
      .regex(/^\d{2}:\d{2}$/, 'Use a time like 15:00')
      .refine((v) => v >= '09:30' && v <= '15:59', 'Use a time from 09:30 to 15:59'),
    bufferPct: decimalString.refine((v) => Number(v) >= 0 && Number(v) <= 20, 'Use 0% to 20%'),
  }),
]);
export type ProcessExit = z.infer<typeof processExitSchema>;

/** A leg set's legs (amendment A1): 1 to 4 options legs of one block. */
export const PROCESS_MAX_SET_LEGS = 4;

/** An IV gate bound: a percentile from 0 to 100 (N716). */
const ivPercentileBound = z
  .number()
  .min(0, 'Use a percentile from 0 to 100')
  .max(100, 'Use a percentile from 0 to 100');

export const processBlockSchema = z.object({
  /** The block's id, also the id of its (first) leg in the Entry. */
  id: z.string().min(1),
  /**
   * An Asset block (amendment B1, N426): buys one 100-share lot for the unit,
   * or sells every lot the unit holds, at market, on the process's own
   * underlying. Its leg is a share order keyed by the block's id: its side
   * says Buy or Sell. Absent on an option block.
   */
  kind: z.literal('asset').optional(),
  /**
   * A leg set (amendment A1, N424): the ids of the block's Entry legs, its own
   * id first; 1 to 4, opened and closed together. Absent reads as `[id]`, so
   * every block saved before the amendment is a set of one. Each leg's own
   * side says Buy or Sell; a set that sells a leg is defined risk (N431).
   */
  legs: z
    .array(z.string().min(1))
    .min(1)
    .max(PROCESS_MAX_SET_LEGS, `A block has at most ${PROCESS_MAX_SET_LEGS} legs`)
    .optional(),
  /**
   * A sold set's choice for the shares an assigned put delivers (sold-set
   * design D1, N432): `sell` them at market with the set's other legs (the
   * default, absent reads as it), or `hold` them as the unit's lot. Shares
   * an assigned call delivers are always bought back. Sold sets only.
   */
  assignedShares: z.enum(['sell', 'hold']).optional(),
  /**
   * Undefined-risk brief v0.2 §2 (N560, ADR 0154): the user's explicit
   * permission for this set to sell more of a right than it buys. Off (absent)
   * keeps the defined-risk rule (N431); on, the set saves and back tests with
   * a standing warning, counts at its stress loss, and Start is refused
   * (Alpaca accepts no uncovered short options).
   */
  allowUndefinedRisk: z.boolean().optional(),
  /**
   * Undefined-risk brief v0.2 §5 (P2, N566, ADR 0154): the block opens only
   * when the underlying's stored IV percentile (1 year, the
   * `options.iv_percentile_252d` signal stock strategies read) is at or above
   * `minPercentile`. An unknown reading sits the day out, recorded.
   *
   * IV gate range brief v0.1 (N716, ADR 0199): a range with two optional,
   * inclusive bounds. `minPercentile` is the lower bound (so every gate saved
   * as "at least X" parses unchanged, its hash too) and `maxPercentile` the
   * upper; at least one is set. Kept on the block (Yong's option A): the
   * editor shows each block's range in an Entry conditions section first.
   */
  ivGate: z
    .object({
      minPercentile: ivPercentileBound.optional(),
      maxPercentile: ivPercentileBound.optional(),
    })
    .refine(
      (g) => g.minPercentile !== undefined || g.maxPercentile !== undefined,
      'Set a lower or an upper bound',
    )
    .refine(
      (g) =>
        g.minPercentile === undefined ||
        g.maxPercentile === undefined ||
        g.minPercentile <= g.maxPercentile,
      { message: 'Make the lower bound no more than the upper bound', path: ['maxPercentile'] },
    )
    .optional(),
  /** Optional; shown as its action in words when empty. */
  name: z.string().trim().max(60).optional(),
  /** Sell Call blocks only: never sell a call below the shares' average cost (§2). */
  costFloor: z.boolean().optional(),
  /**
   * N648: a single Sell Put or Sell Call block's minimum credit, dollars a
   * contract (e.g. "90" for a $0.90 premium). Its entry walks from the mid
   * toward it and never under it; absent, the walk stops at the bid at
   * placement.
   * N805 (ADR 0219): any options block that sells a leg: "only enter if the
   * package nets at least this credit", dollars a set (one contract of each
   * leg). $0.00 is allowed (no debit). Live it is judged on the mids and the
   * set's limit never goes under it; a back test judges the set's own fill
   * prices. Absent: no guard, as before.
   */
  minCredit: decimalString
    .refine((v) => !v.startsWith('-'), 'Use zero or more')
    .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'Use dollars and cents')
    .refine((v) => Number(v) <= 100_000, 'Use $100,000 or less')
    .optional(),
  // One of each kind at most (process_exit_twice): target, close before expiry, roll, stop (N643).
  exits: z.array(processExitSchema).max(6, 'A block sets at most one of each exit').optional(),
  /**
   * Where each outcome leads (§3). `assigned` is a sold put assigned or a sold
   * call called away, so it is set on Sell blocks only. Each is required
   * where the block's kind has it (validation names a missing one).
   */
  on: z.object({
    expired: processTargetSchema.optional(),
    assigned: processTargetSchema.optional(),
    closedEarly: processTargetSchema.optional(),
    /** An Asset block's one outcome: its shares were bought or sold (B3). */
    filled: processTargetSchema.optional(),
  }),
});
export type ProcessBlock = z.infer<typeof processBlockSchema>;

export const processSchema = z.object({
  /** U: units, 1 unit = 1 contract ↔ 100 shares; fixed once started (O280). */
  units: z.number().int().min(1, 'Use at least 1 unit').max(100),
  blocks: z
    .array(processBlockSchema)
    .min(1, 'A process needs at least one block')
    .max(PROCESS_MAX_BLOCKS, `A process has at most ${PROCESS_MAX_BLOCKS} blocks`),
});
export type ProcessSettings = z.infer<typeof processSchema>;

/** N1000 (ADR 0261): a research family and the first day sealed for it. */
export const researchSealSchema = z.object({
  /** Who the seal is for, in words: "T01–T05 hourly pullback". */
  family: z.string().trim().min(1).max(60),
  /** YYYY-MM-DD: the first day no back test may read. */
  sealedFrom: windowDate,
});
export type ResearchSeal = z.infer<typeof researchSealSchema>;

/**
 * N1005 (ADR 0266): bracket execution for the hourly pullback research (Phase 3 spec v0.3).
 * Back tests only: paper and live refuse a strategy that has it. Absent on every other
 * strategy, so older definitions parse, hash and run unchanged.
 */
export const bracketExecutionSchema = z
  .object({
    /** Section 1 (D1, D2): a buy limit at U = S ÷ maxEntryRatio, working on the next bar only. */
    entry: z
      .object({
        maxEntryRatio: decimalString.refine(
          (v) => Number(v) > 0 && Number(v) < 1,
          'Between 0 and 1, such as 0.92',
        ),
        expiry: z.literal('next_bar'),
        /** Fewer planned shares place nothing; fewer filled keep protection but no profit-take. */
        minShares: z.number().int().min(1).max(1000),
      })
      .strict(),
    /** Section 4 (D4): shares = floor(riskPct% of marked-to-market equity ÷ (U − S)). */
    sizing: z
      .object({
        riskPct: positiveDecimalString.refine((v) => Number(v) <= 10, 'At most 10%'),
        basis: z.literal('max_entry'),
      })
      .strict(),
    /** Sections 2, 5.1 and 6 (D3, D5, D6). */
    protection: z
      .object({
        /** The frozen stop S: the lowest low of the last `lowBars` bars less `atrMultiple` ATR14. */
        initial: z
          .object({
            kind: z.literal('frozen_lowest_minus_atr'),
            lowBars: z.number().int().min(1).max(50),
            atrMultiple: decimalString.refine((v) => Number(v) >= 0 && Number(v) <= 5, '0 to 5'),
          })
          .strict(),
        /** Sell floor(filled ÷ divisor) once at entry + atR × R₀ (D5: a third at +2R); absent for none. */
        profitTake: z
          .object({
            divisor: z.number().int().min(2).max(10),
            atR: positiveDecimalString.refine((v) => Number(v) <= 20, 'At most 20'),
          })
          .strict()
          .optional(),
        /**
         * newStop = max(previous, EMA(emaBars) − atrMultiple × ATR14), from the next bar; absent
         * for none. It starts once the profit-take has filled completely (D5), the only
         * activation built, so it needs a profit-take.
         */
        trail: z
          .object({
            kind: z.literal('ema_minus_atr'),
            emaBars: z.number().int().min(2).max(200),
            atrMultiple: decimalString.refine((v) => Number(v) >= 0 && Number(v) <= 5, '0 to 5'),
            activation: z.literal('after_profit_take'),
          })
          .strict()
          .optional(),
      })
      .strict()
      .refine((p) => !p.trail || p.profitTake, {
        message:
          'The trailing stop starts after the profit-take has filled, so it needs a profit-take',
        path: ['trail'],
      }),
    /** Section 7 (N925): sold before the close of this session, counting the entry session as 1. */
    scheduledExit: z
      .object({
        sessions: z.number().int().min(1).max(250),
        at: z.literal('before_close'),
      })
      .strict(),
    /**
     * O1: the research run's costs, pinned in the rules so a change to the app's defaults can't
     * move the baseline. They replace the back test's own commission and slippage settings.
     */
    costs: z
      .object({
        commissionPerShare: decimalString.refine((v) => Number(v) >= 0, 'Zero or more'),
        /**
         * Must be 0. A minimum per fill can't be reserved for ahead of time: each partial fill
         * of an entry would owe the minimum again, so the reservation for the shares still open
         * could need more than the cash left (Yong's review of PR 978, 2 Jan 2027). Every
         * scenario S0–S4 has none.
         */
        commissionMin: decimalString.refine(
          (v) => Number(v) === 0,
          "Bracket execution doesn't support a minimum commission per fill: use 0",
        ),
        slippageBps: decimalString.refine((v) => Number(v) >= 0 && Number(v) <= 500, '0 to 500'),
      })
      .strict(),
  })
  .strict();
export type BracketExecution = z.infer<typeof bracketExecutionSchema>;

/**
 * N1005: the research cost scenarios (spec v0.3 section 11; Yong, 2 Jan 2027), pinned values
 * that never follow the app's defaults. S1 is the baseline. S4 charges every executed share,
 * entry and exit, with no minimum.
 */
export const BRACKET_COST_SCENARIOS = {
  S0: { commissionPerShare: '0', commissionMin: '0', slippageBps: '0' },
  S1: { commissionPerShare: '0', commissionMin: '0', slippageBps: '5' },
  S2: { commissionPerShare: '0', commissionMin: '0', slippageBps: '10' },
  S3: { commissionPerShare: '0', commissionMin: '0', slippageBps: '20' },
  S4: { commissionPerShare: '0.0035', commissionMin: '0', slippageBps: '5' },
} as const satisfies Record<string, BracketExecution['costs']>;
export type BracketCostScenario = keyof typeof BRACKET_COST_SCENARIOS;

/**
 * N1005: the two exit profiles of the T01–T05 design. The engine reads only the settings, never
 * a profile or strategy name.
 * - `frozen_stop` (T01, T02, T03): the frozen protective stop and the scheduled session-20 exit;
 *   no profit-take and no trail.
 * - `scale_out_trail` (T04, T05): the same, plus a third sold at +2R, and the EMA20 − 0.25 ATR14
 *   trail once that third has filled.
 */
export type BracketProfile = 'frozen_stop' | 'scale_out_trail';

/**
 * A fresh bracket setting for a profile at a cost scenario (S1 by default). Each call builds new
 * objects, so a change to one strategy's copy can never reach another's, and the T04 exits can't
 * be inherited by T01–T03: they are only added for `scale_out_trail`.
 */
export function bracketProfile(
  profile: BracketProfile,
  costs: BracketCostScenario = 'S1',
): BracketExecution {
  const base: BracketExecution = {
    entry: { maxEntryRatio: '0.92', expiry: 'next_bar', minShares: 3 },
    sizing: { riskPct: '0.5', basis: 'max_entry' },
    protection: {
      initial: { kind: 'frozen_lowest_minus_atr', lowBars: 4, atrMultiple: '0.25' },
    },
    scheduledExit: { sessions: 20, at: 'before_close' },
    costs: { ...BRACKET_COST_SCENARIOS[costs] },
  };
  if (profile === 'scale_out_trail') {
    base.protection.profitTake = { divisor: 3, atR: '2' };
    base.protection.trail = {
      kind: 'ema_minus_atr',
      emaBars: 20,
      atrMultiple: '0.25',
      activation: 'after_profit_take',
    };
  }
  return bracketExecutionSchema.parse(base);
}

export const strategyDefinitionSchema = z.object({
  schemaVersion: z.literal(STRATEGY_SCHEMA_VERSION),
  /**
   * Initial capital in dollars (N533, ADR 0148), shown in What to trade.
   * Absent is the default $10,000 (`capitalOf`), so older definitions parse
   * and hash unchanged.
   */
  initialCapital: initialCapitalSchema.optional(),
  /** What to trade (ADR 0073). */
  trade: tradeSchema,
  entry: entryPhaseSchema,
  exit: exitPhaseSchema,
  execution: executionSchema,
  risk: riskProfileSchema,
  /** More entry groups after the strategy's own Entry and Exit (v1.2 item 8). */
  groups: z.array(entryGroupSchema).max(3).optional(),
  /** An options process, the Wheel among them (N417, ADR 0127); absent on every other strategy. */
  process: processSchema.optional(),
  /**
   * A research family whose later years are sealed (N1000, ADR 0261): no back test of this
   * strategy, or of any copy of it, may read a bar on or after `sealedFrom`, warm-up included.
   * Absent on every other strategy, so older definitions parse and hash unchanged.
   */
  research: researchSealSchema.optional(),
  /**
   * Bracket execution (N1005, ADR 0266): back tests only, opt-in. Absent on every other
   * strategy, so older definitions parse and hash unchanged.
   */
  bracket: bracketExecutionSchema.optional(),
});
export type StrategyDefinition = z.infer<typeof strategyDefinitionSchema>;
export type PhaseName = 'entry' | 'exit';
export type ExitTrigger = ExitPhase['trigger'];
