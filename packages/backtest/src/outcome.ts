import type { BacktestMetrics, BacktestResult } from './results';

/**
 * N766 (spec Dec 18 Q1): a run that never traded, or whose orders were
 * refused, says so instead of reading as a flat 0%.
 *
 * - `no_trades`: the run made no fills.
 * - `orders_rejected`: one or more orders were refused (risk limits, buying
 *   power, no price…). Both can be true.
 *
 * Derived from the stored result, so it reads the same for old runs; the
 * worker also stores it beside the headline metrics so run lists have it
 * without loading the full result.
 */
export type RunOutcomeFlag = 'no_trades' | 'orders_rejected';

export interface RunOutcome {
  /** The headline: `orders_rejected` wins over `no_trades`; `traded` when neither. */
  outcome: RunOutcomeFlag | 'traded';
  flags: RunOutcomeFlag[];
  /** Refusals by reason code, most frequent first. */
  rejected: { code: string; count: number }[];
  /** One short line for lists and the banner; null for a run that traded cleanly. */
  reason: string | null;
}

/**
 * Short words for each refusal code, to finish "orders rejected for …".
 * `stale_data` is not one: a back test never checks a price's age, and that
 * warning counts the bars on which a rule's series had no new value.
 */
export const REJECTION_WORDS: Record<string, string> = {
  buying_power: 'buying power',
  risk_exposure: 'the maximum strategy exposure',
  risk_order_size: 'the maximum order size',
  risk_active_orders: 'the maximum active orders',
  risk_account_exposure: "the account's maximum exposure",
  risk_pilot_order: 'the pilot cap per order',
  risk_pilot_exposure: 'the pilot cap on exposure',
  risk_daily_loss: 'the daily loss limit',
  risk_drawdown: 'the maximum drawdown',
  risk_open_positions: 'the maximum instruments held',
  risk_collar: 'the price collar',
  no_price: 'no price',
  options_uncovered_call: 'an uncovered call',
  option_contract: 'no matching contract',
  option_quote_missing: 'no contract price',
  option_quote_stale: 'an old quote',
  option_spread_wide: 'a wide spread',
  option_no_pick: 'no contract pick',
  option_net_floor: 'a net under the floor',
};

/** Warning codes that stand for refused orders, for results without an order list. */
const REJECTION_CODES = new Set(Object.keys(REJECTION_WORDS));

export const isRejectionWarning = (code: string) => REJECTION_CODES.has(code);

type OutcomeInput = Pick<BacktestResult, 'warnings'> & {
  orders?: BacktestResult['orders'];
  metrics: Pick<BacktestMetrics, 'fills'>;
};

export function runOutcome(result: OutcomeInput): RunOutcome {
  const counts = new Map<string, number>();
  if (result.orders) {
    for (const o of result.orders) {
      if (o.outcome !== 'rejected') continue;
      const code = o.reason ?? 'rejected';
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  // An order list without refusals is the truth; warnings are the fallback
  // for results that keep none (or a refusal the list didn't word).
  if (counts.size === 0) {
    for (const w of result.warnings) {
      if (REJECTION_CODES.has(w.code)) counts.set(w.code, (counts.get(w.code) ?? 0) + w.count);
    }
  }
  const rejected = [...counts]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  return outcomeOf(result.metrics.fills, rejected);
}

/**
 * An outcome as stored beside the headline metrics. Runs stored before
 * 2026-12-22 counted `stale_data` bars as refused orders; those are left out.
 */
export function storedOutcome(stored: RunOutcome, metrics: Pick<BacktestMetrics, 'fills'>) {
  const rejected = stored.rejected.filter((x) => x.code !== 'stale_data');
  return rejected.length === stored.rejected.length ? stored : outcomeOf(metrics.fills, rejected);
}

function outcomeOf(fills: number, rejected: RunOutcome['rejected']): RunOutcome {
  const flags: RunOutcomeFlag[] = [];
  if (fills === 0) flags.push('no_trades');
  if (rejected.length > 0) flags.push('orders_rejected');
  const outcome = flags.includes('orders_rejected')
    ? 'orders_rejected'
    : flags.includes('no_trades')
      ? 'no_trades'
      : 'traded';
  return { outcome, flags, rejected, reason: outcomeReason(flags, rejected) };
}

/** The outcome of a run whose stored summary predates N766: only the fills are known. */
export function summaryOutcome(metrics: Pick<BacktestMetrics, 'fills'>): RunOutcome {
  const flags: RunOutcomeFlag[] = metrics.fills === 0 ? ['no_trades'] : [];
  return {
    outcome: flags.length ? 'no_trades' : 'traded',
    flags,
    rejected: [],
    reason: outcomeReason(flags, []),
  };
}

function outcomeReason(
  flags: RunOutcomeFlag[],
  rejected: { code: string; count: number }[],
): string | null {
  const words = rejected.map((r) => REJECTION_WORDS[r.code] ?? r.code.replace(/_/g, ' '));
  const why =
    words.length === 0
      ? ''
      : words.length === 1
        ? words[0]
        : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  const refused = rejected.reduce((n, r) => n + r.count, 0);
  if (flags.includes('no_trades'))
    return why ? `0 trades — orders rejected for ${why}` : '0 trades — no order filled';
  if (flags.includes('orders_rejected'))
    return `${refused} ${refused === 1 ? 'order' : 'orders'} rejected for ${why}`;
  return null;
}
