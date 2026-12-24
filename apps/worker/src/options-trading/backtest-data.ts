/**
 * Options back tests (options brief v0.2 §11, ADR 0123) now live in
 * @tm/backtest (N814), so the Railway worker and the Studio run them through
 * the same code; the worker's names are kept here.
 */
export {
  hasBacktestOptionLegs as hasOptionLegs,
  loadContractLists,
  MAX_PASSES,
  OPTION_BARS_FROM,
  optionsBacktestProblem,
  simulateProcessWithOptions,
  simulateWithOptions,
  skippingUnrequestable,
  type OptionsHistory,
} from '@tm/backtest';
