import Decimal from 'decimal.js';
import { isTradingDay, nyDate, regularSession } from '../market/calendar';
import { OPTIONS_DEFAULTS } from '../options/trading';
import { DEFAULT_EXECUTION, DEFAULT_RISK, emptyGroup } from './defaults';
import { randomId, type IdFactory } from './ids';
import { isPeriodEnd, normalSchedule, SCHEDULE_BAR_MINUTES } from './schedule';
import {
  IMMEDIATE_TRIGGER,
  STRATEGY_SCHEMA_VERSION,
  type OptionLeg,
  type PlannedOrder,
  type Schedule,
  type StrategyDefinition,
} from './schema';
import type { ValidationAdd } from './validate';

/**
 * The Wheel (Wheel brief v0.5, ADR 0126; N402 to N406). One underlying, one
 * run, one book: while the run holds cash it sells cash-secured puts (the put
 * spec), an assigned put's shares stay in the book and it sells covered calls
 * on them (the call spec), and a call-away puts it back in cash. What to sell
 * is read from the book at every decision, never from a mode flag (§5):
 *
 *   lots_held      = floor(shares / 100)
 *   calls_to_open  = lots_held − short calls open
 *   put_capacity   = U − lots_held − short puts open
 *   puts_to_open   = min(put_capacity, floor(cash_available / (put strike × 100)))
 *
 * where cash_available nets the collateral of every open short put and the
 * cash working orders hold (O272). Nothing here touches a broker; the worker's
 * Wheel pass (`apps/worker/src/wheel-runtime.ts`) calls it.
 */

const ZERO = new Decimal(0);
const MULTIPLIER = OPTIONS_DEFAULTS.standardMultiplier;

/**
 * The S00072-ED put and S00074-ED call settings (brief §4), and the cost floor ON (§9.1).
 * New blocks skip an expiry with no open interest yet (N931).
 */
export const WHEEL_DEFAULTS = {
  units: 1,
  costFloor: true,
  put: {
    right: 'put',
    strikeRule: { type: 'delta', delta: 0.5 },
    expiryRule: { targetDte: 30, minDte: 28, skipNoOpenInterest: true },
  } satisfies OptionLeg,
  call: {
    right: 'call',
    strikeRule: { type: 'moneynessPct', pct: 2 },
    expiryRule: { targetDte: 30, minDte: 28, skipNoOpenInterest: true },
  } satisfies OptionLeg,
  /** G2: once a trading day, after the first 30-minute bar of the session. */
  schedule: { which: 'first', bar: '30m', days: 'daily' } satisfies Schedule,
} as const;

export const WHEEL_PUT_LEG_ID = 'wheel-put';
export const WHEEL_CALL_LEG_ID = 'wheel-call';

/** The put spec and the call spec: the Entry's sold put and sold call. */
export function wheelLegs(def: StrategyDefinition): {
  put?: PlannedOrder | undefined;
  call?: PlannedOrder | undefined;
} {
  const sold = (right: 'put' | 'call') =>
    def.entry.orders.find((o) => o.option?.right === right && o.side === 'sell_short');
  return { put: sold('put'), call: sold('call') };
}

/** The one underlying a Wheel trades. */
export const wheelUnderlying = (def: StrategyDefinition): string | undefined => {
  const { put, call } = wheelLegs(def);
  return (put ?? call ?? def.entry.orders[0])?.instrumentId;
};

/**
 * G7 (O273): a Wheel's order and strategy limits cover its units at the put
 * strike estimate (the underlying's price, since the default put is 50 delta).
 * With 10% headroom for the price to drift (O281, Yong 2026-11-29), rounded
 * up to the next $1,000.
 */
export const WHEEL_LIMIT_HEADROOM = 1.1;

export function wheelRiskLimits(units: number, strikeEstimate: Decimal.Value): string {
  const raw = new Decimal(strikeEstimate)
    .times(MULTIPLIER)
    .times(units)
    .times(WHEEL_LIMIT_HEADROOM);
  return raw.div(1000).ceil().times(1000).toFixed(0);
}

/**
 * A new Wheel draft: the brief's defaults, no daily loss limit and no strategy
 * trailing stop (G7, O273), and order and exposure limits for one unit at
 * `price` when it is known.
 */
export function newWheelDefinition(input: {
  underlyingId: string;
  accountId: string;
  units?: number | undefined;
  price?: Decimal.Value | undefined;
  ids?: IdFactory | undefined;
}): StrategyDefinition {
  const ids = input.ids ?? randomId;
  const units = input.units ?? WHEEL_DEFAULTS.units;
  const leg = (id: string, label: string, option: OptionLeg): PlannedOrder => ({
    id,
    legLabel: label,
    instrumentId: input.underlyingId,
    accountId: input.accountId,
    side: 'sell_short',
    quantity: { type: 'units', value: '1', rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
    option: structuredClone(option),
  });
  const limit = input.price !== undefined ? wheelRiskLimits(units, input.price) : undefined;
  const { dailyLossLimit: _noDailyLoss, trailingStopPct: _noTrail, ...risk } = DEFAULT_RISK;
  void _noDailyLoss;
  void _noTrail;
  return {
    schemaVersion: STRATEGY_SCHEMA_VERSION,
    trade: { kind: 'assets' },
    entry: {
      condition: emptyGroup(ids),
      trigger: { ...IMMEDIATE_TRIGGER },
      orders: [
        leg(WHEEL_PUT_LEG_ID, 'Sell put', WHEEL_DEFAULTS.put),
        leg(WHEEL_CALL_LEG_ID, 'Sell call', WHEEL_DEFAULTS.call),
      ],
      schedule: { ...WHEEL_DEFAULTS.schedule },
    },
    exit: { condition: emptyGroup(ids), trigger: { ...IMMEDIATE_TRIGGER }, orders: [] },
    execution: { ...structuredClone(DEFAULT_EXECUTION), legTimeoutSec: 120 },
    risk: {
      ...risk,
      ...(limit ? { maxOrderNotional: limit, maxStrategyExposure: limit } : {}),
    },
    process: {
      units,
      blocks: [
        {
          id: WHEEL_PUT_LEG_ID,
          on: {
            expired: { kind: 'repeat' },
            assigned: { kind: 'block', blockId: WHEEL_CALL_LEG_ID },
            closedEarly: { kind: 'repeat' },
          },
        },
        {
          id: WHEEL_CALL_LEG_ID,
          costFloor: WHEEL_DEFAULTS.costFloor,
          on: {
            expired: { kind: 'repeat' },
            assigned: { kind: 'block', blockId: WHEEL_PUT_LEG_ID },
            closedEarly: { kind: 'repeat' },
          },
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// §5 The planner
// ---------------------------------------------------------------------------

/** An open short put, for the cash it pledges. */
export interface PledgedPut {
  strike: Decimal.Value;
  contracts: Decimal.Value;
  multiplier?: Decimal.Value | undefined;
}

/**
 * G3 (O272): cash available = starting capital + the book's cash − strike × 100
 * × contracts of every open short put − the cash working orders hold. Premium
 * counts once it has filled, because only then is it in the book's cash.
 */
export function wheelCash(input: {
  startingCapital: Decimal.Value;
  bookCash: Decimal.Value;
  openShortPuts: readonly PledgedPut[];
  workingCash?: Decimal.Value | undefined;
}): Decimal {
  let cash = new Decimal(input.startingCapital).plus(input.bookCash);
  for (const p of input.openShortPuts)
    cash = cash.minus(
      new Decimal(p.strike).times(p.multiplier ?? MULTIPLIER).times(new Decimal(p.contracts).abs()),
    );
  return cash.minus(input.workingCash ?? 0);
}

export interface WheelPlanInput {
  units: number;
  /** Shares of the underlying the run's book holds. */
  sharesHeld: Decimal.Value;
  shortCallsOpen: number;
  shortPutsOpen: number;
  cashAvailable: Decimal.Value;
  /** The strike the put spec selects this decision; undefined when none could be picked. */
  putStrike?: Decimal.Value | undefined;
  multiplier?: number | undefined;
}

export interface WheelPlan {
  lotsHeld: number;
  calls: number;
  putCapacity: number;
  puts: number;
  /** True when cash, not capacity, kept puts below capacity (F5). */
  cashLimited: boolean;
  /** Plain-language lines for the run's Why record. */
  why: string[];
}

const money = (d: Decimal.Value) =>
  `$${new Decimal(d)
    .toDecimalPlaces(2)
    .toNumber()
    .toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** §5 steps 1 to 4, on the book as it stands. Never negative, never beyond U or cash. */
export function planWheel(input: WheelPlanInput): WheelPlan {
  const m = input.multiplier ?? MULTIPLIER;
  const shares = new Decimal(input.sharesHeld);
  const lotsHeld = Math.max(0, shares.div(m).floor().toNumber());
  const calls = Math.max(0, lotsHeld - input.shortCallsOpen);
  const putCapacity = Math.max(0, input.units - lotsHeld - input.shortPutsOpen);
  const cash = Decimal.max(new Decimal(input.cashAvailable), ZERO);
  const why: string[] = [];
  let puts = 0;
  let cashLimited = false;
  if (putCapacity > 0) {
    if (input.putStrike === undefined) {
      why.push('No put was sold: no put contract could be picked this time');
    } else {
      const each = new Decimal(input.putStrike).times(m);
      const fits = each.gt(0) ? cash.div(each).floor().toNumber() : 0;
      puts = Math.min(putCapacity, fits);
      if (puts < putCapacity) {
        cashLimited = true;
        why.push(
          puts === 0
            ? `No put was sold: cash available of ${money(cash)} doesn't cover a put at strike ${new Decimal(input.putStrike).toString()} (${money(each)} each)`
            : `Sold ${puts} put${puts === 1 ? '' : 's'} of the ${putCapacity} units free: cash available of ${money(cash)} covers ${puts} at strike ${new Decimal(input.putStrike).toString()} (${money(each)} each)`,
        );
      }
    }
  }
  return { lotsHeld, calls, putCapacity, puts, cashLimited, why };
}

/** §5.6: the run's facts in a line, e.g. "100 SPY held · 1 call open · $1,970.00 cash". */
export function wheelFactsLine(input: {
  symbol: string;
  sharesHeld: Decimal.Value;
  shortCallsOpen: number;
  shortPutsOpen: number;
  cashAvailable: Decimal.Value;
}): string {
  const parts: string[] = [];
  const shares = new Decimal(input.sharesHeld);
  if (!shares.isZero()) parts.push(`${shares.toString()} ${input.symbol} held`);
  if (input.shortCallsOpen > 0)
    parts.push(`${input.shortCallsOpen} call${input.shortCallsOpen === 1 ? '' : 's'} open`);
  if (input.shortPutsOpen > 0)
    parts.push(`${input.shortPutsOpen} put${input.shortPutsOpen === 1 ? '' : 's'} open`);
  parts.push(`${money(input.cashAvailable)} cash`);
  return parts.join(' · ');
}

/**
 * The cost floor (§4, §9.1, G8): the held shares' average cost, when the floor
 * is on and shares are held; undefined otherwise.
 */
export function wheelStrikeFloor(input: {
  costFloor: boolean;
  sharesHeld: Decimal.Value;
  shareCost: Decimal.Value;
}): Decimal | undefined {
  const shares = new Decimal(input.sharesHeld);
  if (!input.costFloor || shares.lte(0)) return undefined;
  return new Decimal(input.shareCost).div(shares);
}

// ---------------------------------------------------------------------------
// G2 When a Wheel decides
// ---------------------------------------------------------------------------

/**
 * The New York date a Wheel's decision is due on at `t`, or undefined. It
 * decides once a scheduled trading day, in the regular session, from the end
 * of the Entry check time's bar (default the first 30-minute bar) until it has
 * decided that day (`decidedOn`). A pass that can't decide (an order still
 * working, an assignment not yet confirmed) leaves it due for a later pass the
 * same day.
 */
export function wheelDecisionDue(
  schedule: Schedule | undefined,
  t: number,
  decidedOn: string | undefined,
  /** N480: a decision refused for quote quality waits for its retry bar. */
  retry?: { day: string; at: string } | undefined,
): string | undefined {
  const s = normalSchedule(schedule ?? WHEEL_DEFAULTS.schedule);
  const day = nyDate(new Date(t));
  if (day === decidedOn || !isTradingDay(day) || !isPeriodEnd(s.days, day)) return undefined;
  if (retry && retry.day === day && t < Date.parse(retry.at)) return undefined;
  const session = regularSession(day);
  if (!session) return undefined;
  const open = Date.parse(session.open);
  const close = Date.parse(session.close);
  if (t < open || t >= close) return undefined;
  const bar = Math.min(SCHEDULE_BAR_MINUTES[s.bar], 60) * 60_000;
  const from =
    s.which === 'second'
      ? open + 2 * bar
      : s.which === 'first'
        ? open + bar
        : s.which === 'last'
          ? close - bar
          : open;
  return t >= from ? day : undefined;
}

/**
 * N649 (options execution clarity §3 Layer 1): when the next daily decision
 * is due, read from the same schedule rule as `wheelDecisionDue`: today's
 * decision time if it is still ahead and today isn't decided, else the next
 * scheduled trading day's. A retry waiting today comes first. ISO instant, or
 * undefined when none falls in the next 60 days.
 */
export function nextWheelDecision(
  schedule: Schedule | undefined,
  t: number,
  decidedOn: string | undefined,
  retry?: { day: string; at: string } | undefined,
): string | undefined {
  const s = normalSchedule(schedule ?? WHEEL_DEFAULTS.schedule);
  const today = nyDate(new Date(t));
  if (retry && retry.day === today && Date.parse(retry.at) > t && decidedOn !== today)
    return new Date(Date.parse(retry.at)).toISOString();
  for (let i = 0; i < 60; i += 1) {
    const day = nyDate(new Date(t + i * 86_400_000));
    if (day === decidedOn || !isTradingDay(day) || !isPeriodEnd(s.days, day)) continue;
    const session = regularSession(day);
    if (!session) continue;
    const open = Date.parse(session.open);
    const close = Date.parse(session.close);
    const bar = Math.min(SCHEDULE_BAR_MINUTES[s.bar], 60) * 60_000;
    const from =
      s.which === 'second'
        ? open + 2 * bar
        : s.which === 'first'
          ? open + bar
          : s.which === 'last'
            ? close - bar
            : open;
    if (day === today && t >= close) continue;
    return new Date(Math.max(from, day === today ? t : from)).toISOString();
  }
  return undefined;
}

/** N480: quote-quality refusals are tried again every this many minutes... */
export const QUOTE_RETRY_EVERY_MIN = 30;
/** ...until this many minutes after the open (12:00 ET on a 9:30 open). */
export const QUOTE_RETRY_UNTIL_MIN = 150;

/**
 * N480: when a decision at `t` had orders refused for quote quality, the next
 * 30-minute bar boundary of the session to try again at (10:30, 11:00, 11:30,
 * 12:00 ET), or undefined when `t` is at or past the last one: the day is
 * then decided.
 */
export function quoteRetryAt(t: number): number | undefined {
  const session = regularSession(nyDate(new Date(t)));
  if (!session) return undefined;
  const open = Date.parse(session.open);
  const close = Date.parse(session.close);
  const every = QUOTE_RETRY_EVERY_MIN * 60_000;
  const next = open + (Math.floor((t - open) / every) + 1) * every;
  return next <= open + QUOTE_RETRY_UNTIL_MIN * 60_000 && next < close ? next : undefined;
}

/**
 * N506 (ADR 0145): a decision deferred because the app's own options request
 * budget had no room goes again this soon, while the session lasts.
 */
export const BUDGET_RETRY_SEC = 60;
/** ...at most this many times a day; after that the day is decided, its record kept. */
export const BUDGET_RETRY_MAX = 20;

/** N506: when a budget-deferred decision at `t` goes again, or undefined when the session is ending. */
export function budgetRetryAt(t: number): number | undefined {
  const session = regularSession(nyDate(new Date(t)));
  if (!session) return undefined;
  const next = t + BUDGET_RETRY_SEC * 1000;
  return next < Date.parse(session.close) ? next : undefined;
}

/**
 * N510 (ADR 0145): two band-wide reads at least this far apart make a day a
 * structural sit-out. Retries land on 30-minute bars; a pass can run a few
 * seconds either side of one.
 */
export const STRUCTURAL_READ_GAP_MIN = 25;
/** N510: the default of the rule "Options sat out as too wide to trade" (N613: a configured rule now). */
export const SIT_OUT_NOTIFY_AT = 3;

// ---------------------------------------------------------------------------
// N405 Rolls: out of the money only (C2, O270)
// ---------------------------------------------------------------------------

/** Whether a Wheel's short contract is out of the money at `price`. */
export const outOfTheMoney = (
  c: { right: 'call' | 'put'; strike: Decimal.Value },
  price: Decimal.Value,
): boolean =>
  c.right === 'put' ? new Decimal(price).gt(c.strike) : new Decimal(price).lt(c.strike);

/**
 * A Wheel rolls only when the person set a roll, only a contract with `days`
 * calendar days or fewer left, and only when it is out of the money: the wheel
 * wants assignment, so it never rolls to dodge it (§13).
 */
export function wheelRollDue(input: {
  days: number | undefined;
  contract: { right: 'call' | 'put'; strike: Decimal.Value; expiry: string };
  underlyingPrice: Decimal.Value | undefined;
  today: string;
}): boolean {
  if (input.days === undefined || input.underlyingPrice === undefined) return false;
  const left = Math.round(
    (Date.parse(`${input.contract.expiry}T12:00:00Z`) - Date.parse(`${input.today}T12:00:00Z`)) /
      86_400_000,
  );
  if (left > input.days || left < 0) return false;
  return outOfTheMoney(input.contract, input.underlyingPrice);
}

// ---------------------------------------------------------------------------
// N403 Validation
// ---------------------------------------------------------------------------

/**
 * Rules-form checks that don't apply to a Wheel: its call is covered by the
 * run's book at order time, not by a share leg in the same Entry (§4), its
 * two legs are not a combo, it has no Entry or Exit condition and no Exit
 * legs, and it starts without a daily loss limit (G7).
 */
export const WHEEL_SKIPPED_CODES: ReadonlySet<string> = new Set([
  // The two legs are not a combo, and the call is covered by the book (§3, §4).
  'options_cash_secured_put',
  'options_combo_expiry',
  'options_combo_legs',
  'options_combo_size',
  'options_naked_call',
  'options_covered_size',
  'options_uncovered_call',
  // Each sale goes on its own; no leg waits for the other.
  'non_atomic_multi_leg',
  // No Entry or Exit condition: the planner decides from the book.
  'empty_condition',
]);

/** Whether a rules-form issue is set aside for a Wheel. */
export function wheelSkips(issue: { code: string; path: readonly (string | number)[] }): boolean {
  // G7: no daily loss limit by default; no Exit legs (expiry, assignment, call-away end each sale).
  if (issue.code === 'missing_risk_limit') return issue.path[1] === 'dailyLossLimit';
  if (issue.code === 'no_orders') return issue.path[0] === 'exit';
  return WHEEL_SKIPPED_CODES.has(issue.code);
}

/**
 * The checks every options process keeps from the Wheel (N403, ADR 0127): no
 * Exit legs or strategy-wide exit rules (each block sets its own), one named
 * stock or ETF, no strategy trailing stop, no flatten at session end, and a
 * decision in the regular session. The blocks' own checks are `checkProcess`.
 */
export function checkWheel(def: StrategyDefinition, add: ValidationAdd): void {
  if (!def.process) return;
  if (def.exit.orders.length > 0)
    add(
      'error',
      'wheel_exit_legs',
      'A process has no Exit legs: its options expire, are assigned, or close by their block’s exits',
      ['exit', 'orders'],
    );
  (def.exit.rules ?? []).forEach((r, i) => {
    add(
      'error',
      'wheel_exit_rule',
      'Set exits on each block instead: a process has no strategy-wide exit rules',
      ['exit', 'rules', i],
      r.id,
    );
  });
  if ((def.groups?.length ?? 0) > 0 || def.trade.kind !== 'assets')
    add('error', 'wheel_trade', 'A process trades one named stock or ETF', ['trade']);
  if (def.risk.trailingStopPct !== undefined)
    add(
      'error',
      'wheel_trailing_stop',
      'A process can’t use the strategy trailing stop: it would sell the shares the calls are covering. Turn it off',
      ['risk', 'trailingStopPct'],
    );
  if (def.execution.flattenAtSessionEnd)
    add(
      'error',
      'wheel_session_end',
      'A process holds its options and shares overnight: turn off Flatten at session end',
      ['execution', 'flattenAtSessionEnd'],
    );
  const s = def.entry.schedule;
  if (s && 'bar' in s && (s.bar === '1d' || s.which === 'beforeOpen'))
    add(
      'error',
      'wheel_schedule',
      'A process decides in the regular session: choose an Entry check time on 1-minute to 1-hour bars',
      ['entry', 'schedule'],
    );
}

/**
 * §4's capital warning (A2): "one assignment needs about $X of cash; this run
 * starts with $Y", when U × the put strike estimate × 100 is more than the
 * starting capital. Undefined when the capital covers it.
 */
export function wheelCapitalWarning(input: {
  units: number;
  strikeEstimate: Decimal.Value;
  startingCapital: Decimal.Value;
  symbol: string;
}): string | undefined {
  const per = new Decimal(input.strikeEstimate).times(MULTIPLIER);
  const all = per.times(input.units);
  if (all.lte(input.startingCapital)) return undefined;
  const units =
    input.units === 1
      ? `One assignment of ${input.symbol} needs`
      : `${input.units} assignments of ${input.symbol} (one per unit) need`;
  return `${units} about ${money(all)} of cash; this run starts with ${money(input.startingCapital)}, so puts are sold only as far as the cash covers`;
}

/**
 * N928: when on `day` a schedule's decision falls, as `wheelDecisionDue` reads
 * it for paper runs (ms; undefined on a day with no session).
 */
export function wheelDecisionTime(schedule: Schedule | undefined, day: string): number | undefined {
  const s = normalSchedule(schedule ?? WHEEL_DEFAULTS.schedule);
  const session = regularSession(day);
  if (!session) return undefined;
  const open = Date.parse(session.open);
  const close = Date.parse(session.close);
  const bar = Math.min(SCHEDULE_BAR_MINUTES[s.bar], 60) * 60_000;
  return s.which === 'second'
    ? open + 2 * bar
    : s.which === 'first'
      ? open + bar
      : s.which === 'last'
        ? close - bar
        : open;
}
