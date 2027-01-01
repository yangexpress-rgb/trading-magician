import { lossLimitAboveCapital } from './capital';
import {
  checkBacktest,
  type Severity,
  type ValidationContext,
  type ValidationIssue,
  type ValidationResult,
} from './validate';
import type { VolTargetDefinition } from './vol-target';

/** Instruments a vol-target blend may hold: long-only stocks and ETFs. */
const HELD_CLASSES = new Set(['stock', 'etf']);

/**
 * Checks of a vol-target definition beyond its schema (N994): both instruments exist, are
 * stocks or ETFs with a price feed, and it is back tested before Start as the other forms are.
 */
export function validateVolTarget(
  def: VolTargetDefinition,
  ctx: ValidationContext,
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const add = (severity: Severity, code: string, message: string, path: (string | number)[]) =>
    issues.push({ severity, code, message, path });
  for (const key of ['baseInstrumentId', 'leveragedInstrumentId'] as const) {
    const path = ['allocation', key];
    const info = ctx.instruments.get(def.allocation[key]);
    if (!info) add('error', 'unknown_instrument', 'This instrument is not available', path);
    else if (!HELD_CLASSES.has(info.assetClass))
      add(
        'error',
        'target_not_tradable',
        `${info.symbol} can't be held: choose a stock or ETF`,
        path,
      );
    else if (!ctx.hasFeed(info.assetClass, 'bars'))
      add('error', 'no_feed', `No price feed covers ${info.symbol}`, path);
  }
  for (const key of ['maxOrderPctEquity', 'maxStrategyPctEquity'] as const) {
    const v = def.risk[key];
    if (v && Number(v) < 100)
      add(
        'warning',
        'limit_below_target',
        `This limit (${v}% of equity) is below a full blend (up to 100% of equity in one instrument), so some rebalances are refused`,
        ['risk', key],
      );
  }
  lossLimitAboveCapital(def.risk.dailyLossLimit, def.initialCapital, add);
  checkBacktest(ctx, add);
  return {
    errors: issues.filter((i) => i.severity === 'error'),
    warnings: issues.filter((i) => i.severity === 'warning'),
  };
}
