import Decimal from 'decimal.js';
import { z } from 'zod';
import { twoDecimalsPlain } from '../decimals';
import { initialCapitalSchema } from './capital';
import { createDefinition } from './defaults';
import { isPeriodEnd } from './schedule';
import {
  DEFAULT_MACHINE_EXECUTION,
  DEFAULT_MACHINE_RISK,
  machineExecutionSchema,
  machineRiskSchema,
} from './machine-schema';
import { computeMetric, metricRequirements, type MetricReader } from './metrics';
import { decimalString, type MarketExpr, type StrategyDefinition } from './schema';
import type { InstrumentUse } from './tree';

/**
 * The vol-target allocation form (vol-target brief, Jan 1 2027; N994, ADR 0256). A third
 * top-level form beside the rules form and the state machine: it has no Entry or Exit and no
 * states or rows. At each decision close it reads the realized volatility of its 1× instrument
 * (the app's one `volatility` measure: sample standard deviation of daily simple returns over
 * the window, × √252), sets leverage L = target ÷ realized, floored at 0 and capped, and holds
 * the blend of the 1× instrument and its 3× sibling that gives L, the rest in cash:
 *
 * - L ≤ 1: L in the 1× instrument, 1 − L cash;
 * - 1 < L ≤ 3: (3 − L)/2 in the 1× and (L − 1)/2 in the 3×, so a + 3b = L and a + b = 1.
 *
 * The 3× instrument is traded at its own prices, never simulated as 3× the 1×. The decision is
 * made once per cadence (the last trading day of each week, or every day) at the close and
 * filled at the next open, in the back test and on paper alike: both call `volTargetDecision`.
 *
 * Turning the weights into whole-share orders is the rebalancing arithmetic the state machines
 * use (`planRebalance`), shared and unchanged; nothing else of the state machine is read.
 */
export const VOL_TARGET_FORM = 'vol_target' as const;
export const VOL_TARGET_SCHEMA_VERSION = 1 as const;

/** The leverage of the sibling instrument: P0 supports a 3× sibling only (brief §P0 2). */
export const VOL_TARGET_SIBLING_MULTIPLE = 3;
export const VOL_TARGET_CADENCES = ['weekly', 'daily'] as const;
export type VolTargetCadence = (typeof VOL_TARGET_CADENCES)[number];

export const VOL_TARGET_CADENCE_LABELS: Record<VolTargetCadence, string> = {
  weekly: 'Weekly (last trading day of each week)',
  daily: 'Daily (every trading day)',
};

const uuid = z.string().uuid({ message: 'Choose an instrument' });
const pctIn = (min: number, max: number, message: string) =>
  decimalString.refine((v) => Number(v) > min && Number(v) <= max, message);

export const volTargetAllocationSchema = z
  .object({
    /** The 1× instrument: held below 1× leverage, and the one whose volatility is read. */
    baseInstrumentId: uuid,
    /** Its 3× sibling, held above 1× leverage. */
    leveragedInstrumentId: uuid,
    /** Annualised volatility the blend aims at, in percent: 25 is 25% a year. */
    targetVolPct: pctIn(0, 200, 'A target between 0% and 200% a year'),
    /** Trading days of daily returns the realized volatility reads. */
    volWindow: z.number().int().min(2).max(252),
    /** The most leverage the blend may take, 0 < cap ≤ 3. */
    maxLeverage: pctIn(0, VOL_TARGET_SIBLING_MULTIPLE, 'A cap above 0 and at most 3'),
    cadence: z.enum(VOL_TARGET_CADENCES),
    /**
     * Rebalance band in percentage points of equity: a decision close whose every target
     * weight is within this of the weight held trades nothing. 0 trades every decision (legs
     * under 0.5% of equity are never traded, as in the state machines).
     */
    bandPct: decimalString.refine(
      (v) => Number(v) >= 0 && Number(v) <= 50,
      'A band between 0 and 50 points',
    ),
  })
  .superRefine((a, ctx) => {
    if (a.baseInstrumentId === a.leveragedInstrumentId)
      ctx.addIssue({
        code: 'custom',
        path: ['leveragedInstrumentId'],
        message: 'Choose a different instrument for the 3× sibling',
      });
  });
export type VolTargetAllocation = z.infer<typeof volTargetAllocationSchema>;

export const volTargetDefinitionSchema = z.object({
  form: z.literal(VOL_TARGET_FORM),
  volTargetVersion: z.literal(VOL_TARGET_SCHEMA_VERSION),
  /** Initial capital in dollars (N533, ADR 0148); absent is the default $10,000. */
  initialCapital: initialCapitalSchema.optional(),
  allocation: volTargetAllocationSchema,
  /** The allocation forms' execution and limits (% of equity), as the state machine's. */
  execution: machineExecutionSchema,
  risk: machineRiskSchema,
});
export type VolTargetDefinition = z.infer<typeof volTargetDefinitionSchema>;

/** The brief's reference parameters: 25% target, 21 days, cap 3, weekly, no band. */
export const DEFAULT_VOL_TARGET_ALLOCATION: Omit<
  VolTargetAllocation,
  'baseInstrumentId' | 'leveragedInstrumentId'
> = {
  targetVolPct: '25',
  volWindow: 21,
  maxLeverage: '3',
  cadence: 'weekly',
  bandPct: '0',
};

export function createVolTargetDefinition(
  baseInstrumentId: string,
  leveragedInstrumentId: string,
  overrides: Partial<VolTargetAllocation> = {},
): VolTargetDefinition {
  return {
    form: VOL_TARGET_FORM,
    volTargetVersion: VOL_TARGET_SCHEMA_VERSION,
    allocation: {
      ...DEFAULT_VOL_TARGET_ALLOCATION,
      baseInstrumentId,
      leveragedInstrumentId,
      ...overrides,
    },
    execution: { ...DEFAULT_MACHINE_EXECUTION },
    // No price collar by default (N994): a collar cancels the rebalance on a big opening gap,
    // which is when the blend most needs to change (March 2020 lost 5 points to it).
    risk: withoutCollar(DEFAULT_MACHINE_RISK),
  };
}

function withoutCollar<T extends { priceCollarPct?: string | undefined }>(risk: T): T {
  const rest = { ...risk };
  delete rest.priceCollarPct;
  return rest;
}

export const isVolTargetForm = (d: unknown): boolean =>
  !!d && typeof d === 'object' && (d as { form?: unknown }).form === VOL_TARGET_FORM;

// ---------------------------------------------------------------------------
// The decision (shared by the back test and the paper runtime)
// ---------------------------------------------------------------------------

/** The realized volatility measure the form reads: the app's `volatility` metric. */
export const volTargetVolRef = (a: Pick<VolTargetAllocation, 'volWindow'>) => ({
  metric: 'volatility',
  params: { window: a.volWindow },
});

/** The daily series the decision reads (the 1× instrument's closes over the window). */
export function volTargetSeries(def: VolTargetDefinition): MarketExpr[] {
  return metricRequirements(
    volTargetVolRef(def.allocation),
    def.allocation.baseInstrumentId,
  ) as MarketExpr[];
}

export const volTargetInstruments = (def: VolTargetDefinition): string[] => [
  def.allocation.baseInstrumentId,
  def.allocation.leveragedInstrumentId,
];

export interface VolTargetWeights {
  /** Leverage L after the floor and the cap. */
  leverage: Decimal;
  /** Fractions of equity: 1× instrument, 3× instrument, cash; they add to 1. */
  base: Decimal;
  leveraged: Decimal;
  cash: Decimal;
}

const ONE = new Decimal(1);
const ZERO = new Decimal(0);
const M = new Decimal(VOL_TARGET_SIBLING_MULTIPLE);

/** The blend that gives leverage L (brief, "Blend"), after the floor at 0 and the cap. */
export function volTargetWeights(rawLeverage: Decimal, cap: Decimal): VolTargetWeights {
  const leverage = Decimal.max(ZERO, Decimal.min(rawLeverage, cap, M));
  if (leverage.lte(ONE))
    return { leverage, base: leverage, leveraged: ZERO, cash: ONE.minus(leverage) };
  // a + M·b = L and a + b = 1, so b = (L − 1)/(M − 1) and a = (M − L)/(M − 1).
  const leveraged = leverage.minus(ONE).div(M.minus(ONE));
  return { leverage, base: ONE.minus(leveraged), leveraged, cash: ZERO };
}

export interface VolTargetDecision {
  /** The New York trading day of the decision close. */
  on: string;
  /** Whether this close is one the cadence decides on. */
  decisionDay: boolean;
  /** Annualised realized volatility of the 1× instrument at this close; undefined without history. */
  vol: Decimal | undefined;
  /** Undefined when the volatility can't be read (too little history, zero volatility). */
  weights: VolTargetWeights | undefined;
}

/**
 * The decision at the close of `on`: the realized volatility up to and including that close,
 * and the blend it sets. `reader` reads the bars as of that close (the back test's MarketView,
 * the paper pass's bars), so it cannot see the future.
 */
export function volTargetDecision(
  def: VolTargetDefinition,
  reader: MetricReader,
  on: string,
): VolTargetDecision {
  const a = def.allocation;
  const vol = computeMetric(volTargetVolRef(a), a.baseInstrumentId, reader, 0);
  const decisionDay = isVolTargetDecisionDay(a.cadence, on);
  if (!vol || !vol.gt(0)) return { on, decisionDay, vol, weights: undefined };
  const raw = new Decimal(a.targetVolPct).div(100).div(vol);
  return { on, decisionDay, vol, weights: volTargetWeights(raw, new Decimal(a.maxLeverage)) };
}

/** Whether the cadence decides at the close of this trading day. */
export const isVolTargetDecisionDay = (cadence: VolTargetCadence, on: string): boolean =>
  isPeriodEnd(cadence === 'weekly' ? 'weekly' : 'daily', on);

/** Weight places kept in a target: a millionth of a percent. */
const WEIGHT_PLACES = 6;

/** The targets `planRebalance` reads: % of equity per instrument, cash the remainder. */
export function volTargetTargets(
  def: VolTargetDefinition,
  w: VolTargetWeights,
): { instrumentId: string; weightPct: string }[] {
  const pct = (d: Decimal) =>
    d.times(100).toDecimalPlaces(WEIGHT_PLACES, Decimal.ROUND_DOWN).toString();
  const out: { instrumentId: string; weightPct: string }[] = [];
  if (w.base.gt(0))
    out.push({ instrumentId: def.allocation.baseInstrumentId, weightPct: pct(w.base) });
  if (w.leveraged.gt(0))
    out.push({ instrumentId: def.allocation.leveragedInstrumentId, weightPct: pct(w.leveraged) });
  return out;
}

/**
 * Whether a decision trades (the rebalance band): false when the band is above 0 and every
 * target weight is within it of the weight now held (fractions of equity).
 */
export function volTargetOutsideBand(
  def: VolTargetDefinition,
  legs: readonly { fraction: Decimal }[],
): boolean {
  const band = new Decimal(def.allocation.bandPct).div(100);
  if (band.isZero()) return true;
  return legs.some((l) => l.fraction.abs().gte(band));
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Plain short numbers for the status line: 15.6%, 70%, 1.6× (one decimal, no trailing zeros). */
const pct1 = (d: Decimal) => `${d.times(100).toDecimalPlaces(1).toString()}%`;
const times = (d: Decimal) => `${d.toDecimalPlaces(2).toString()}×`;
const plainPct = (v: string) => `${new Decimal(v).toString()}%`;

/**
 * The strategy's status in one plain line (brief, "UX first"): "Target leverage 1.60× (21-day
 * vol 15.60% vs 25% target): 70% QQQ / 30% TQQQ".
 */
export function volTargetStatusLine(
  def: VolTargetDefinition,
  decision: Pick<VolTargetDecision, 'vol' | 'weights'>,
  symbol: (instrumentId: string) => string,
): string {
  const a = def.allocation;
  const base = symbol(a.baseInstrumentId);
  const lev = symbol(a.leveragedInstrumentId);
  if (!decision.vol || !decision.weights)
    return `Target leverage not known yet: ${base} has too little history for a ${a.volWindow}-day volatility`;
  const w = decision.weights;
  const parts = [
    ...(w.base.gt(0) ? [`${pct1(w.base)} ${base}`] : []),
    ...(w.leveraged.gt(0) ? [`${pct1(w.leveraged)} ${lev}`] : []),
    ...(w.cash.gt(0) ? [`${pct1(w.cash)} cash`] : []),
  ];
  return `Target leverage ${times(w.leverage)} (${a.volWindow}-day vol ${pct1(decision.vol)} vs ${plainPct(a.targetVolPct)} target): ${parts.join(' / ')}`;
}

/** The parameters in plain words, for summaries (the app's pages, get_strategy). */
export function volTargetSummary(
  def: VolTargetDefinition,
  symbol: (instrumentId: string) => string,
): string[] {
  const a = def.allocation;
  const base = symbol(a.baseInstrumentId);
  const lev = symbol(a.leveragedInstrumentId);
  const band = Number(a.bandPct);
  return [
    `Vol-target allocation between ${base} (1×) and ${lev} (3×), the rest in cash at 0%.`,
    `Leverage = ${plainPct(a.targetVolPct)} target ÷ realized vol (${a.volWindow}d) of ${base}, floored at 0 and capped at ${twoDecimalsPlain(Number(a.maxLeverage))}×. Realized vol is the sample standard deviation of ${base}'s daily returns over the last ${a.volWindow} trading days, × √252.`,
    `Up to 1×: that share of equity in ${base}, the rest cash. Above 1×: (3 − L)/2 in ${base} and (L − 1)/2 in ${lev}.`,
    `${a.cadence === 'weekly' ? 'Decides at the close of the last trading day of each week' : 'Decides at every daily close'}; orders fill at the next open, sells first, then buys from the cash they leave.`,
    band > 0
      ? `Skips a rebalance when every weight is within ${twoDecimalsPlain(band)} points of its target.`
      : 'Rebalances at every decision (no band); legs under 0.5% of equity are not traded.',
  ];
}

// ---------------------------------------------------------------------------
// The run plumbing shared with the state machine
// ---------------------------------------------------------------------------

/** Every instrument the form reads or holds, for the strategy's instrument index. */
export function volTargetInstrumentUses(def: VolTargetDefinition): InstrumentUse[] {
  return [
    { instrumentId: def.allocation.baseInstrumentId, phase: 'entry', role: 'condition' },
    { instrumentId: def.allocation.baseInstrumentId, phase: 'entry', role: 'order' },
    { instrumentId: def.allocation.leveragedInstrumentId, phase: 'entry', role: 'order' },
  ];
}

/**
 * The rules-shaped carrier the shared run plumbing reads (feed watching, the price collar,
 * market hours), as `machineCarrier` is for the state machine: no conditions, no legs.
 */
export function volTargetCarrier(def: VolTargetDefinition): StrategyDefinition {
  const base = createDefinition(() => 'voltarget');
  return {
    ...base,
    execution: {
      ...base.execution,
      multiLegPolicy: 'after_prior_fill',
      legTimeoutSec: def.execution.legTimeoutSec,
      onLegFailure: def.execution.onLegFailure,
      marketHoursPolicy: def.execution.marketHoursPolicy,
      holidayCalendar: def.execution.holidayCalendar,
      staleDataSec: def.execution.staleDataSec,
    },
    risk: {
      ...(def.risk.priceCollarPct ? { priceCollarPct: def.risk.priceCollarPct } : {}),
      ...(def.risk.maxActiveOrders ? { maxActiveOrders: def.risk.maxActiveOrders } : {}),
    },
  };
}
