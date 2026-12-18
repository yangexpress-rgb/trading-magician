/**
 * The stock data a back test was run on (N634). Until Alpaca Algo
 * Trader Plus (N609, ADR 0160, PR #453) the worker read IEX bars: one exchange's
 * prints, about 2-3% of consolidated volume. The SIP worker went live on staging
 * at 2026-12-05 14:46:17 UTC (the worker deploy that replaced the IEX one). A
 * run's record kept no feed of its own until N788 (its data versions read
 * `alpaca-iex-…` in both eras, the quote provider's id), so for those runs the
 * era is read from when the run was created. Runs from N788 on carry
 * `alpaca-sip-…` versions and a `dataSource` key (see `provenance.ts`).
 */
export const SIP_SWITCH_AT = new Date('2026-12-05T14:46:17Z');

export type BacktestDataEra = 'iex' | 'sip';

export function backtestDataEra(createdAt: Date | string): BacktestDataEra {
  return new Date(createdAt).getTime() < SIP_SWITCH_AT.getTime() ? 'iex' : 'sip';
}

/** The marker shown beside a pre-switch run's results. */
export const IEX_ERA_LABEL = 'IEX-era data';

export const IEX_ERA_TEXT =
  'Run before the switch to consolidated (SIP) stock data on Dec 5, 2026: prices and volumes came from the IEX exchange alone. Run it again to compare.';
