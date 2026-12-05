import type { StrategyDefinition } from './schema';
import { hasOptionLegs } from './validate-options';

/**
 * The 1% new strategies were created with until N591 (2026-12-05). New
 * strategies now start with no trailing stop; a strategy saved before keeps
 * its untouched 1%, which this still turns off when it gains an options leg.
 */
const FORMER_CREATION_DEFAULT = '1';

/**
 * O231 (Yong's decision, 2026-11-27; brief §8.4): options strategies start with
 * the strategy trailing stop off. New strategies got a 1% default before they
 * had any legs (until N591), so the default flips when a strategy gains its first options
 * leg: if its trailing stop is still the untouched creation default, it becomes
 * off. A value the user set deliberately (`risk.trailingStopSet`) is never
 * overridden, and the low-value warning for options strategies stays.
 *
 * `before` is the saved definition (undefined for a new strategy). Returns
 * `next` unchanged unless the flip applies.
 */
export function optionsTrailingStopDefault(
  before: StrategyDefinition | undefined,
  next: StrategyDefinition,
): StrategyDefinition {
  if (!hasOptionLegs(next)) return next;
  if (before && hasOptionLegs(before)) return next;
  const risk = next.risk;
  if (risk.trailingStopSet === true) return next;
  if (risk.trailingStopPct !== FORMER_CREATION_DEFAULT) return next;
  const rest = { ...risk };
  delete rest.trailingStopPct;
  return { ...next, risk: rest };
}
