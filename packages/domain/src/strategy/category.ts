import { MACHINE_FORM } from './machine-schema';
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
  def: StrategyDefinition | { form: typeof MACHINE_FORM },
): StrategyCategory {
  if ((def as { form?: unknown }).form === MACHINE_FORM) return 'stock_etf';
  const rules = def as StrategyDefinition;
  return hasOptionLegs(rules) || hasOptionRules(rules) ? 'options' : 'stock_etf';
}

export const isStrategyCategory = (v: unknown): v is StrategyCategory =>
  typeof v === 'string' && (STRATEGY_CATEGORIES as readonly string[]).includes(v);
