import Decimal from 'decimal.js';
import { z } from 'zod';
import type { MachineDefinition } from './machine-schema';
import type { PlannedOrder, RiskProfile, StrategyDefinition } from './schema';

/**
 * A strategy's initial capital (initial capital brief v0.2, N533 to N537,
 * ADR 0148). It is part of the definition, so of every version: a run starts
 * on it (and captures it, ADR 0125), a back test runs at it, and the legs
 * sized as "% of initial capital" are that share of it.
 *
 * Absent means the default $10,000, so definitions saved before the field
 * existed parse and hash unchanged.
 */
export const DEFAULT_INITIAL_CAPITAL = '10000';
export const MIN_INITIAL_CAPITAL = '100';
export const MAX_INITIAL_CAPITAL = '100000000';

/** Why a typed amount can't be an initial capital, or null. The Start dialog and the editor say the same. */
export function initialCapitalProblem(raw: string): string | null {
  const v = raw.trim().replace(/,/g, '');
  if (v === '') return 'Enter an amount';
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return 'Enter an amount in dollars, such as 10000';
  if (Number(v) < Number(MIN_INITIAL_CAPITAL)) return 'Enter at least $100';
  if (Number(v) > Number(MAX_INITIAL_CAPITAL)) return 'Enter at most $100,000,000';
  return null;
}

/** The stored form: dollars and cents, $100 to $100,000,000. */
export const initialCapitalSchema = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, 'Enter an amount in dollars, such as 10000')
  .superRefine((v, ctx) => {
    const problem = initialCapitalProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** The amount as stored: no grouping commas, no trailing zeros after the point. */
export function normaliseCapital(raw: string): string {
  return new Decimal(raw.trim().replace(/,/g, '')).toDecimalPlaces(2).toString();
}

/** The definition's initial capital, as a plain amount string. */
export function capitalOf(def: { initialCapital?: string | undefined }): string {
  return def.initialCapital ? normaliseCapital(def.initialCapital) : DEFAULT_INITIAL_CAPITAL;
}

export const sameCapital = (a: string, b: string): boolean => new Decimal(a).eq(new Decimal(b));

/**
 * The defaults of a rules strategy's Maximum order size and Maximum strategy
 * exposure are shares of its initial capital (D-f): 100% and 250%, which are
 * the long-standing $10,000 and $25,000 on the default $10,000.
 */
export const LIMIT_RATIOS = { maxOrderNotional: '1', maxStrategyExposure: '2.5' } as const;
export type CapitalLimitKey = keyof typeof LIMIT_RATIOS;
export const CAPITAL_LIMIT_KEYS = Object.keys(LIMIT_RATIOS) as CapitalLimitKey[];
/** The flag the editor sets when the person types the limit themselves: it is then pinned. */
export const LIMIT_SET_FLAGS = {
  maxOrderNotional: 'maxOrderNotionalSet',
  maxStrategyExposure: 'maxStrategyExposureSet',
} as const;

const money = (d: Decimal) => d.toDecimalPlaces(2).toString();

/** A limit's default at this capital. */
export function defaultLimit(key: CapitalLimitKey, capital: string): string {
  return money(new Decimal(capital).times(LIMIT_RATIOS[key]));
}

/**
 * Whether a limit is still at its default for this capital: the person has
 * not set it (no flag) and it is exactly its ratio of the capital. Anything
 * else is pinned at its dollar figure.
 */
export function limitAtDefault(risk: RiskProfile, key: CapitalLimitKey, capital: string): boolean {
  const value = risk[key];
  if (!value || risk[LIMIT_SET_FLAGS[key]]) return false;
  return new Decimal(value).eq(defaultLimit(key, capital));
}

/** What `pct` of the initial capital is, in dollars and cents. */
export function pctOfCapital(pct: string, capital: string): string {
  return money(new Decimal(capital).times(pct).div(100));
}

const isPctCapital = (o: Pick<PlannedOrder, 'quantity'>) => o.quantity.type === 'pct_capital';

type Phase = { orders: PlannedOrder[] };
type Bindable = {
  entry: Phase;
  exit: Phase;
  groups?: { entry: Phase; exit: Phase }[] | undefined;
};

function mapLegs<T extends Bindable>(def: T, f: (o: PlannedOrder) => PlannedOrder): T {
  const phase = <P extends Phase>(p: P): P => ({ ...p, orders: p.orders.map(f) });
  return {
    ...def,
    entry: phase(def.entry),
    exit: phase(def.exit),
    ...(def.groups
      ? { groups: def.groups.map((g) => ({ ...g, entry: phase(g.entry), exit: phase(g.exit) })) }
      : {}),
  };
}

/** Every leg of the definition, Entry groups included. */
export function allLegs(def: Bindable): PlannedOrder[] {
  return [
    ...def.entry.orders,
    ...def.exit.orders,
    ...(def.groups ?? []).flatMap((g) => [...g.entry.orders, ...g.exit.orders]),
  ];
}

/**
 * The definition a run or a back test trades (§3.2): each "% of initial
 * capital" leg becomes the dollar amount it stands for at this capital, so
 * it is sized exactly like a dollar leg from there on (the fill-price rule of
 * ADR 0138, the open re-decide of N459, the checks at the fill). The stored
 * rules are not changed. A run passes the capital it captured at Start, a
 * back test the capital it runs at.
 */
export function bindCapital<T extends Bindable>(def: T, capital: string): T {
  if (!allLegs(def).some(isPctCapital)) return def;
  return mapLegs(def, (o) =>
    isPctCapital(o)
      ? {
          ...o,
          quantity: {
            ...o.quantity,
            type: 'notional',
            value: pctOfCapital(o.quantity.value, capital),
          },
        }
      : o,
  );
}

/**
 * The definition with a new initial capital (§3.6). "% of initial capital"
 * legs keep their percentages, so their dollar figures follow. Maximum order
 * size and Maximum strategy exposure follow too while they are at their
 * defaults; a limit the person set stays at its dollar figure. An options
 * process keeps its limits (they come from units × strike, O281). Nothing
 * else changes: dollar, quantity, % of equity and risk legs are untouched.
 */
export function withCapital(def: StrategyDefinition, capital: string): StrategyDefinition {
  const next = normaliseCapital(capital);
  const before = capitalOf(def);
  const risk: RiskProfile = { ...def.risk };
  if (!def.process && !sameCapital(before, next)) {
    for (const key of CAPITAL_LIMIT_KEYS) {
      if (limitAtDefault(def.risk, key, before)) risk[key] = defaultLimit(key, next);
    }
  }
  return { ...def, initialCapital: next, risk };
}

/** A state machine's initial capital is only its book and its back test capital (§3.3). */
export function withMachineCapital(def: MachineDefinition, capital: string): MachineDefinition {
  return { ...def, initialCapital: normaliseCapital(capital) };
}

export interface CapitalChangePreview {
  from: string;
  to: string;
  /** "% of initial capital" legs and the dollars they come to before and after. */
  legs: { id: string; label: string; pct: string; from: string; to: string }[];
  /** Maximum order size and Maximum strategy exposure: rescaled, or pinned at the figure set. */
  limits: { key: CapitalLimitKey; from: string; to: string; pinned: boolean }[];
}

/** What a capital change does to a rules strategy, said before it is saved (§3.2, §3.6). */
export function capitalChangePreview(
  def: StrategyDefinition,
  capital: string,
): CapitalChangePreview {
  const from = capitalOf(def);
  const to = normaliseCapital(capital);
  const after = withCapital(def, to);
  return {
    from,
    to,
    legs: allLegs(def)
      .filter(isPctCapital)
      .map((o) => ({
        id: o.id,
        label: o.legLabel,
        pct: o.quantity.value,
        from: pctOfCapital(o.quantity.value, from),
        to: pctOfCapital(o.quantity.value, to),
      })),
    limits: CAPITAL_LIMIT_KEYS.filter((k) => def.risk[k] !== undefined).map((key) => ({
      key,
      from: def.risk[key] as string,
      to: after.risk[key] as string,
      pinned: def.process !== undefined || !limitAtDefault(def.risk, key, from),
    })),
  };
}

/**
 * N781 (spec Dec 18 P1-2, S00011): a daily loss limit larger than the initial
 * capital can never stop anything the capital could lose, so it is a warning
 * the person acknowledges at Start.
 */
export function lossLimitAboveCapital(
  dailyLossLimit: string | undefined,
  initialCapital: string | undefined,
  add: (severity: 'warning', code: string, message: string, path: (string | number)[]) => void,
): void {
  if (!dailyLossLimit) return;
  const capital = capitalOf({ initialCapital });
  if (!new Decimal(dailyLossLimit).gt(capital)) return;
  const usd = (v: string) =>
    `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  add(
    'warning',
    'loss_limit_above_capital',
    `The daily loss limit (${usd(dailyLossLimit)}) is larger than the initial capital (${usd(capital)}), so it would never stop a day's loss`,
    ['risk', 'dailyLossLimit'],
  );
}
