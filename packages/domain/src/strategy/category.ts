import { MACHINE_FORM } from './machine-schema';
import { VOL_TARGET_FORM } from './vol-target';
import { stockGroup } from '../market/stock-groups';
import type { StrategyDefinition } from './schema';
import { hasOptionLegs, hasOptionRules } from './validate-options';

/**
 * A strategy's type (Wheel brief v0.5 §12, N412, ADR 0126): Options or
 * Stock-ETF, derived from the definition and never picked by hand, so the
 * label cannot lie. It is computed whenever a draft or a version is written
 * and stored with it; versions never change, so a version's type never drifts.
 *
 * - Options: the definition references an option anywhere: an Entry or Exit
 *   leg on a call or a put (entry groups included), or an options-only exit
 *   rule (a roll, a premium target, a days-to-expiry exit). A buy-write and a
 *   Wheel are Options: they involve options.
 * - Stock-ETF: everything else, shares and ETFs only, including state
 *   machines, whose states hold stocks, ETFs and cash. A draft with nothing
 *   in it yet is Stock-ETF.
 */
export const STRATEGY_CATEGORIES = ['options', 'stock_etf'] as const;
export type StrategyCategory = (typeof STRATEGY_CATEGORIES)[number];

export const STRATEGY_CATEGORY_LABELS: Record<StrategyCategory, string> = {
  options: 'Options',
  stock_etf: 'Stock-ETF',
};

/** The type of either stored form of a definition (rules or state machine). */
export function strategyCategory(
  def: StrategyDefinition | { form: typeof MACHINE_FORM | typeof VOL_TARGET_FORM },
): StrategyCategory {
  const form = (def as { form?: unknown }).form;
  if (form === MACHINE_FORM || form === VOL_TARGET_FORM) return 'stock_etf';
  const rules = def as StrategyDefinition;
  return hasOptionLegs(rules) || hasOptionRules(rules) ? 'options' : 'stock_etf';
}

export const isStrategyCategory = (v: unknown): v is StrategyCategory =>
  typeof v === 'string' && (STRATEGY_CATEGORIES as readonly string[]).includes(v);

/**
 * What a group strategy trades, in words for lists (N790, spec Dec 18 P3-11):
 * "S&P 500 members" for a built-in group, "Own list of 12 stocks" for the
 * person's own list. Null for strategies that trade named assets (their
 * instruments say it) and for state machines. A group strategy also keeps an
 * anchor instrument (often SPY), so lists showed that symbol, which read as if
 * the strategy traded SPY.
 */
export function strategyUniverse(
  def: StrategyDefinition | { form: typeof MACHINE_FORM | typeof VOL_TARGET_FORM },
): string | null {
  const form = (def as { form?: unknown }).form;
  if (form === MACHINE_FORM || form === VOL_TARGET_FORM) return null;
  const trade = (def as StrategyDefinition).trade;
  if (!trade || trade.kind !== 'group') return null;
  const u = trade.universe;
  if (u.type === 'builtin') return `${stockGroup(u.id).label} members`;
  const n = u.instrumentIds.length;
  return `Own list of ${n} ${n === 1 ? 'stock' : 'stocks'}`;
}
