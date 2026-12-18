/**
 * ML feature store v1 inside Pattern Lab (spec docs/ml/ml_features_spec_v1.md,
 * ADR 0210). Shared names for the ML host and the app.
 */

/** GICS sectors as the spec names them, with their Select Sector SPDR ETF (spec §5). */
export const ML_SECTOR_ETFS = {
  'Information Technology': 'XLK',
  Financials: 'XLF',
  Energy: 'XLE',
  'Health Care': 'XLV',
  'Consumer Discretionary': 'XLY',
  'Consumer Staples': 'XLP',
  Industrials: 'XLI',
  Materials: 'XLB',
  Utilities: 'XLU',
  'Real Estate': 'XLRE',
  'Communication Services': 'XLC',
} as const;
export type MlSector = keyof typeof ML_SECTOR_ETFS;

/**
 * The index outlook's cross-asset ETFs (spec v1.3 §5 family 4): long Treasuries,
 * high-yield and investment-grade credit, gold, the dollar and oil.
 */
export const ML_OUTLOOK_CROSS_ASSET = ['TLT', 'HYG', 'LQD', 'GLD', 'UUP', 'USO'] as const;

/** Tickers the lake prices for context only (no index membership): the sector ETFs and the outlook's cross-asset ETFs. */
export const ML_CONTEXT_SYMBOLS: readonly string[] = [
  ...Object.values(ML_SECTOR_ETFS),
  ...ML_OUTLOOK_CROSS_ASSET,
];
