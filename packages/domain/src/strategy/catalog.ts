/**
 * Vocabulary for strategy definitions: market fields, bar intervals and the
 * indicator catalog. The catalog is data, so adding an indicator does not
 * change the definition schema (Design v1.0 §6.4).
 */

export const MARKET_FIELDS = [
  'last',
  'bid',
  'ask',
  'mid',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'vwap',
] as const;
export type MarketField = (typeof MARKET_FIELDS)[number];

/** Quote fields come from the quotes feed; the rest from bars. */
export const QUOTE_FIELDS: readonly MarketField[] = ['last', 'bid', 'ask', 'mid'];

export const BAR_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'] as const;
export type BarInterval = (typeof BAR_INTERVALS)[number];

export const PRICE_ADJUSTMENTS = ['split_and_dividend', 'split_only', 'none'] as const;
export type PriceAdjustment = (typeof PRICE_ADJUSTMENTS)[number];

export const SESSIONS = ['regular', 'extended'] as const;
export type Session = (typeof SESSIONS)[number];

export interface IndicatorParamSpec {
  name: string;
  label: string;
  kind: 'int' | 'decimal' | 'enum';
  min?: number;
  max?: number;
  default: number | string;
  options?: readonly string[];
}

export interface IndicatorSpec {
  name: string;
  label: string;
  params: readonly IndicatorParamSpec[];
  /** Which input field the indicator reads; `null` means it uses OHLC bars itself. */
  defaultField: MarketField | null;
  /** Bars of history needed before the first value, given resolved params. */
  lookback: (params: Record<string, number | string>) => number;
  /**
   * "Bars ago" the builder starts a new expression with when this indicator is
   * picked (v1.2 item 7). Absent means 0. Saved expressions keep their own.
   */
  builderOffset?: number;
  /**
   * Builder help text: which bars the value covers, worded with the
   * expression's own period and "Bars ago" (resolved params).
   */
  help?: (params: Record<string, number | string>, offset: number) => string;
}

const period = (def: number, max = 1000): IndicatorParamSpec => ({
  name: 'period',
  label: 'Period',
  kind: 'int',
  min: 1,
  max,
  default: def,
});

/** Help for Highest/Lowest value, with the expression's own period and Bars ago (v1.2 item 7). */
function extremeHelp(
  which: 'highest' | 'lowest',
  params: Record<string, number | string>,
  offset: number,
): string {
  const n = Number(params.period) || 20;
  const label = which === 'highest' ? 'Highest value' : 'Lowest value';
  const [field, side, word, never] =
    which === 'highest'
      ? ['high', 'above', 'breakout', 'never below']
      : ['low', 'below', 'breakdown', 'never above'];
  const bars = n === 1 ? 'bar' : `${n} bars`;
  const intro = `The ${which} value over ${n === 1 ? 'the 1 bar' : `the ${n} bars`} ending ${offset} ${offset === 1 ? 'bar' : 'bars'} before the bar being checked.`;
  if (offset === 0)
    return (
      `${intro} The window includes the current bar, whose ${field} is ${never} its own close, ` +
      `so "close is ${side} ${label}(${n}) of ${field}" can never be true. Set Bars ago to 1 for a ${word}.`
    );
  const previous = offset === 1 ? `the previous ${bars}` : `the ${bars} ending ${offset} bars back`;
  return (
    `${intro} The current bar is left out, so "close is ${side} ${label}(${n}) of ${field}" ` +
    `means a close ${side} ${previous}' ${which} ${field}${offset === 1 ? `: a ${word}` : ''}.`
  );
}

/**
 * Daily bars an "all loaded history" series asks for (N383): 20 years, more
 * than any feed the app has holds (Alpaca's free IEX bars start in July
 * 2020), so loading that far back loads from the start of the data. The
 * back test and the paper runtime both plan from it, so they see the same
 * history (state-machine brief v1.3 §3, A6).
 */
export const ALL_HISTORY_BARS = 5040;

export const INDICATORS: readonly IndicatorSpec[] = [
  {
    name: 'SMA',
    label: 'Simple moving average',
    params: [period(30)],
    defaultField: 'close',
    lookback: (p) => Number(p.period),
  },
  {
    name: 'EMA',
    label: 'Exponential moving average',
    params: [period(30)],
    defaultField: 'close',
    // Seeded with an SMA over the first period, then warmed up for stability.
    lookback: (p) => Number(p.period) * 3,
  },
  {
    name: 'RSI',
    label: 'Relative strength index',
    params: [period(14, 500)],
    defaultField: 'close',
    lookback: (p) => Number(p.period) + 1,
  },
  {
    name: 'ATR',
    label: 'Average true range',
    params: [period(14, 500)],
    defaultField: null,
    lookback: (p) => Number(p.period) + 1,
  },
  {
    name: 'BBANDS',
    label: 'Bollinger band',
    params: [
      period(20, 500),
      {
        name: 'stdDev',
        label: 'Standard deviations',
        kind: 'decimal',
        min: 0.1,
        max: 10,
        default: 2,
      },
      {
        name: 'band',
        label: 'Band',
        kind: 'enum',
        options: ['upper', 'middle', 'lower'],
        default: 'upper',
      },
    ],
    defaultField: 'close',
    lookback: (p) => Number(p.period),
  },
  {
    name: 'HIGHEST',
    label: 'Highest value',
    params: [period(20)],
    defaultField: 'high',
    lookback: (p) => Number(p.period),
    builderOffset: 1,
    help: (p, offset) => extremeHelp('highest', p, offset),
  },
  {
    name: 'LOWEST',
    label: 'Lowest value',
    params: [period(20)],
    defaultField: 'low',
    lookback: (p) => Number(p.period),
    builderOffset: 1,
    help: (p, offset) => extremeHelp('lowest', p, offset),
  },
  {
    // Behind the "Days since 52-week low/high" metrics (N290); the builder offers the metrics.
    name: 'LOWEST_AGO',
    label: 'Bars since lowest',
    params: [period(252)],
    defaultField: 'low',
    lookback: (p) => Number(p.period),
  },
  {
    name: 'HIGHEST_AGO',
    label: 'Bars since highest',
    params: [period(252)],
    defaultField: 'high',
    lookback: (p) => Number(p.period),
  },
  {
    // Behind the "Drawdown from all-time high" metric over all loaded history (N383); the builder offers the metric.
    name: 'HIGHEST_EVER',
    label: 'Highest value ever loaded',
    params: [],
    defaultField: 'close',
    lookback: () => ALL_HISTORY_BARS,
  },
  {
    // Behind the "Double-EMA slope" metric (Zhikong brief v0.1, N628); the builder offers the metric.
    name: 'DEMA_SLOPE',
    label: 'Double-EMA slope (per mille)',
    params: [period(13, 250)],
    defaultField: 'close',
    // Two SMA-seeded EMAs, then warm-up so the seeding no longer shows (≈ (1 − 2/(n+1))^6n).
    lookback: (p) => Number(p.period) * 8 + 1,
  },
  {
    // Behind the "Stochastic trend line" metric (Zhikong brief v0.1, N629); the builder offers the metric.
    name: 'STOCH_TREND',
    label: 'Stochastic trend line',
    params: [
      { name: 'window', label: 'Window (bars)', kind: 'int', min: 2, max: 500, default: 55 },
      { name: 'k', label: 'K smoothing', kind: 'int', min: 1, max: 50, default: 5 },
      { name: 'd', label: 'D smoothing', kind: 'int', min: 1, max: 50, default: 3 },
      { name: 'smooth', label: 'J line EMA', kind: 'int', min: 1, max: 50, default: 3 },
    ],
    defaultField: null,
    // The window, then the K, D and EMA smoothings warmed up well past their seeds.
    lookback: (p) => Number(p.window) + 20 * (Number(p.k) + Number(p.d) + Number(p.smooth)),
  },
  {
    // Streak brief 2026-12-27 (N920): x bars in a row up or down, each by at least minPct.
    name: 'STREAK',
    label: 'Streak (bars in a row)',
    params: [
      {
        name: 'direction',
        label: 'Direction',
        kind: 'enum',
        options: ['down', 'up'],
        default: 'down',
      },
      {
        name: 'minPct',
        label: 'Minimum move per bar (%)',
        kind: 'decimal',
        min: 0,
        max: 100,
        default: 0,
      },
    ],
    // Reads closes itself (close to close), so it has no input field.
    defaultField: null,
    // STREAK_MAX_BARS (100) bars plus the close before the first of them.
    lookback: () => 101,
    help: (p) => {
      const dir = p.direction === 'up' ? 'up' : 'down';
      const min = Number(p.minPct) || 0;
      const move =
        min > 0
          ? `closed at least ${min}% ${dir === 'up' ? 'above' : 'below'} the previous close`
          : `closed ${dir === 'up' ? 'above' : 'below'} the previous close`;
      return (
        `How many bars in a row, ending with the bar being checked, ${move}, on the bars of this expression's interval. ` +
        "A flat close or a smaller move breaks the streak and reads 0; weekends and holidays don't break it, as it counts bars, not days. " +
        `Counts up to 100. Compare it with a number, e.g. "is at least 3" for ${dir === 'up' ? 'three up closes' : 'three down closes'} in a row.`
      );
    },
  },
  {
    name: 'ROC',
    label: 'Rate of change (%)',
    params: [period(10)],
    defaultField: 'close',
    lookback: (p) => Number(p.period) + 1,
  },
];

const BY_NAME = new Map(INDICATORS.map((i) => [i.name, i]));

/**
 * Indicators with a home elsewhere (ADR 0049): RSI is the registry metric
 * `rsi`, Bollinger bands the statistics BB_UPPER, BB_MIDDLE and BB_LOWER.
 * They stay in the catalog so that a strategy saved with one (and not
 * migrated, for an unusual field or session) still runs, but the builder
 * never offers them, so each computation is offered once.
 */
export const INDICATORS_WITH_A_METRIC: ReadonlySet<string> = new Set([
  'RSI',
  'BBANDS',
  // The 52-week metrics' building blocks (N290).
  'LOWEST_AGO',
  'HIGHEST_AGO',
  // The all-time-high drawdown's building block (N383).
  'HIGHEST_EVER',
  // The Zhikong measures' building blocks (N628, N629).
  'DEMA_SLOPE',
  'STOCH_TREND',
]);

/** The indicators the builder offers: those with no metric or statistic equivalent. */
export const BUILDER_INDICATORS: readonly IndicatorSpec[] = INDICATORS.filter(
  (i) => !INDICATORS_WITH_A_METRIC.has(i.name),
);

export function getIndicator(name: string): IndicatorSpec | undefined {
  return BY_NAME.get(name);
}

/** Fills missing params with defaults. Unknown params are kept so validation can report them. */
export function resolveIndicatorParams(
  spec: IndicatorSpec,
  params: Record<string, number | string>,
): Record<string, number | string> {
  const resolved: Record<string, number | string> = { ...params };
  for (const p of spec.params) resolved[p.name] ??= p.default;
  return resolved;
}

/** Returns a message for each problem with the given params, or an empty list. */
export function checkIndicatorParams(
  spec: IndicatorSpec,
  params: Record<string, number | string>,
): string[] {
  const problems: string[] = [];
  const known = new Set(spec.params.map((p) => p.name));
  for (const key of Object.keys(params)) {
    if (!known.has(key)) problems.push(`${spec.name} has no parameter "${key}"`);
  }
  for (const p of spec.params) {
    const value = params[p.name];
    if (value === undefined) {
      problems.push(`${p.label} is required for ${spec.name}`);
      continue;
    }
    if (p.kind === 'enum') {
      if (typeof value !== 'string' || !p.options?.includes(value)) {
        problems.push(`${p.label} must be one of ${p.options?.join(', ')}`);
      }
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      problems.push(`${p.label} must be a number`);
      continue;
    }
    if (p.kind === 'int' && !Number.isInteger(value))
      problems.push(`${p.label} must be a whole number`);
    if (p.min !== undefined && value < p.min) problems.push(`${p.label} must be at least ${p.min}`);
    if (p.max !== undefined && value > p.max) problems.push(`${p.label} must be at most ${p.max}`);
  }
  return problems;
}
