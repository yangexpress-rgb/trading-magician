import { z } from 'zod';
import { INDICATORS } from '../strategy/catalog';
import { CONTEXT_INSTRUMENT_ID } from '../strategy/evaluate';
import {
  conditionGroupSchema,
  type ConditionGroup,
  type ConditionNode,
  type Expr,
} from '../strategy/schema';

/**
 * Discovery type 4, "After an event I choose" (design v3 agreed 2026-12-28, step 1; N968,
 * ADR 0248). The owner builds an exact event with the strategy condition builder; the ML host
 * works it out with the app's own condition code on Pattern Lab's bars and counts it.
 */

/** Instruments an event may be looked for on, watched on or read, beside any index member (v3 §3.2). */
export const LAB_EVENT_NAMED = [
  'SPY',
  'QQQ',
  'VIX',
  'TQQQ',
  'SQQQ',
  'TLT',
  'SVXY',
  'XLE',
  'IWM',
] as const;
/** ETFs the lake prices for events only (beside TLT and XLE, which it priced already). */
export const LAB_EVENT_ETFS = ['TQQQ', 'SQQQ', 'SVXY', 'IWM'] as const;
/** SVXY's first day: its leverage changed in February 2018, so earlier bars are left out (v3 §3.2). */
export const LAB_SVXY_FROM = '2018-03-01';
/** Read for its daily values only, and watched for paths only: it can't be bought. */
export const LAB_EVENT_INDEX = 'VIX';
/**
 * Each stock, and every stock watched, on 5- and 1-minute bars (step 5, N976): left out for now.
 * The universe's minute bars (157 million 5-minute bars) don't fit the ML host's memory the way
 * the run holds them; a named instrument's do.
 */
export const LAB_EVENT_MINUTE_GROUP_REFUSED =
  'On 5-minute and 1-minute bars an event is looked for on one named instrument and watched on itself or another named instrument, for now: each stock and every stock need more memory than the ML host has';
/** Leveraged ETFs, with their note (v3 §3.2). */
export const LAB_EVENT_LEVERAGED: Readonly<Record<string, string>> = {
  TQQQ: 'TQQQ moves about three times QQQ each day, so its moves are not QQQ’s.',
  SQQQ: 'SQQQ moves about three times QQQ each day, the other way, so its moves are not QQQ’s.',
};

/** At least this many separate events in at least this many years, for a named instrument (v3 §5). */
export const LAB_EVENT_MIN_NAMED = { events: 30, years: 3 } as const;
/** For each stock, the engine's own minimum (MIN_EVENTS) in as many years. */
export const LAB_EVENT_MIN_EACH = { events: 200, years: 3 } as const;
/** "Every bar it is true" is refused on 5- and 1-minute bars above this share of bars (v3 §3.4). */
export const LAB_EVENT_EVERY_BAR_MAX_SHARE = 0.1;
/** Events one result lists, newest last; the count covers them all. */
export const LAB_EVENT_LIST_MAX = 2_000;

const symbol = z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/, 'Use a ticker such as QQQ');

/** Where the event is looked for: each stock of the universe by itself, or one named instrument. */
export const LabEventOn = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('each') }),
  z.object({ kind: z.literal('named'), symbol }),
]);
export type LabEventOn = z.infer<typeof LabEventOn>;

/** What is watched after it: the same stock or instrument, another named one, or every stock. */
export const LabEventWatch = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('same') }),
  z.object({ kind: z.literal('named'), symbol }),
  z.object({ kind: z.literal('every') }),
]);
export type LabEventWatch = z.infer<typeof LabEventWatch>;

export const LabEventSource = z.object({
  kind: z.literal('event'),
  /** The event: a condition tree as the strategy builder writes it. */
  event: conditionGroupSchema,
  /** The tickers of the instruments the event names, by the ids the builder used. */
  symbols: z.record(z.string().uuid(), symbol),
  on: LabEventOn,
  watch: LabEventWatch,
  /** `first`: the first bar it becomes true; `every`: every bar it is true. */
  count: z.enum(['first', 'every']),
  /**
   * Bars after an event in which no new one is counted: the window for a named instrument,
   * 0 for each stock (v3 §3.4). Set from the run's win, so it is recorded with the run.
   */
  cooldown: z.number().int().min(0).max(60),
  /** Intraday bars only (v3 §3.4): the window stays inside the event's own session. */
  sessionOnly: z.boolean().optional(),
  /** Signs section E keeps (step 3); absent until then. */
  keep: z.number().int().min(1).max(50).optional(),
  /** Also run at neighbouring settings, side by side (step 4, the ladder, N975). */
  ladder: z.boolean().optional(),
  /**
   * Which way the move is tested (discovery value v2 B2, N980): a rise, a fall, or either.
   * Absent on runs before N980, which read as a rise; "either" counts 2 tries.
   */
  side: z.enum(['rise', 'fall', 'either']).optional(),
});
export type LabEventSource = z.infer<typeof LabEventSource>;
export type LabEventSide = NonNullable<LabEventSource['side']>;

/** The side an event run tests, a rise when the run predates N980. */
export function labEventSide(source: Pick<LabEventSource, 'side'>): LabEventSide {
  return source.side ?? 'rise';
}

/** Tries one event run counts in the tally (before a ladder's rungs): "either" tests two sides. */
export function labEventSideTries(source: Pick<LabEventSource, 'side'>): number {
  return labEventSide(source) === 'either' ? 2 : 1;
}

export const LAB_EVENT_SIDE_WORDS: Record<LabEventSide, string> = {
  rise: 'a rise',
  fall: 'a fall',
  either: 'a rise or a fall (2 tries)',
};

/** The market fields an event may read: the ones Pattern Lab's bars hold. */
const BAR_FIELDS = new Set(['open', 'high', 'low', 'close', 'volume']);
/** App metrics an event may read: those worked out from the instrument's own daily bars. */
export const LAB_EVENT_METRICS: ReadonlySet<string> = new Set([
  'return',
  'return_days',
  'ma_distance',
  'volatility',
  'ma_slope',
  'relative_volume',
  'close_location',
  'lower_wick',
  'ath_drawdown',
  'rsi',
  'atr',
  'atr_pct',
  'double_ema_slope',
  'stochastic_trend',
  'days_since_high',
  // The calendar (N981): the NYSE calendar, read on the day's bar.
  'trading_day_of_month',
  // Earnings as events (N981): Pattern Lab's releases, each stock only.
  'earnings_reaction',
]);
const INDICATOR_NAMES = new Set(INDICATORS.map((i) => i.name));
const REFUSED_OPERATORS: Readonly<Record<string, string>> = {
  is_true: 'Yes/no metrics such as the earnings window come later; dates are not events yet',
};
/** A standing across the universe (N981): each stock among the day's members, on its own metric. */
const CROSS_OPERATORS = new Set(['top_quintile', 'bottom_quintile', 'top_tenth', 'bottom_tenth']);
export const LAB_EVENT_ON_INDEX_REFUSED =
  'The VIX is only watched, as in back tests: look for the event on SPY or QQQ, with the VIX in the condition';

export const LAB_EVENT_CROSS_REFUSED =
  'A standing across the universe is looked for on each S&P 500 stock, on the stock’s own metric';

/** Whether an event reads a standing across the universe (N981). */
export function labEventHasCross(event: ConditionGroup): boolean {
  let found = false;
  const walk = (n: ConditionNode): void => {
    if (n.kind === 'group') n.children.forEach(walk);
    else if (CROSS_OPERATORS.has(n.operator)) found = true;
  };
  walk(event);
  return found;
}

/** The bar interval an event of the run's period reads. Step 1 runs events on daily bars. */
export const LAB_EVENT_INTERVAL = { day: '1d', '1h': '1h', '5m': '5m', '1m': '1m' } as const;

function exprProblem(
  e: Expr,
  interval: string,
  symbols: Readonly<Record<string, string>>,
  on: LabEventOn,
): string | undefined {
  const instrument = (id: string): string | undefined => {
    if (id === CONTEXT_INSTRUMENT_ID) return undefined;
    const s = symbols[id];
    if (!s) return 'A value reads an instrument the form does not know; choose it again';
    return undefined;
  };
  switch (e.kind) {
    case 'constant':
      return undefined;
    case 'position':
      return 'Position values need a held position; an event reads prices and volume only';
    case 'calc':
      for (const a of e.args) {
        const p = exprProblem(a, interval, symbols, on);
        if (p) return p;
      }
      return undefined;
    case 'stat':
      return exprProblem(e.input, interval, symbols, on);
    case 'metric': {
      if (!LAB_EVENT_METRICS.has(e.metric))
        return 'That metric needs data Pattern Lab does not hold; use one worked out from prices and volume';
      if (interval !== '1d') return 'Metrics read daily bars, so they fit daily events only';
      if (
        e.metric === 'earnings_reaction' &&
        (on.kind !== 'each' || e.instrumentId !== CONTEXT_INSTRUMENT_ID)
      )
        return 'Earnings reactions are read on each S&P 500 stock, on the stock’s own releases';
      if (e.instrumentId === CONTEXT_INSTRUMENT_ID && on.kind === 'named') return undefined;
      return instrument(e.instrumentId) ?? vixProblem(e.instrumentId, '1d', symbols);
    }
    case 'market':
    case 'indicator': {
      if (e.kind === 'market' && !BAR_FIELDS.has(e.field))
        return 'Pattern Lab’s bars have open, high, low, close and volume only, no quotes or VWAP';
      if (e.kind === 'indicator') {
        if (!INDICATOR_NAMES.has(e.name)) return `${e.name} is not an indicator the app knows`;
        if (!BAR_FIELDS.has(e.field))
          return 'Pattern Lab’s bars have open, high, low, close and volume only, no quotes or VWAP';
      }
      if (e.adjustment !== 'split_and_dividend')
        return 'Pattern Lab’s bars are adjusted for splits and dividends; choose that adjustment';
      if (e.session !== 'regular') return 'Pattern Lab’s bars are regular hours only';
      const p = instrument(e.instrumentId);
      if (p) return p;
      const vix = vixProblem(e.instrumentId, e.interval, symbols);
      if (vix) return vix;
      if (symbols[e.instrumentId] !== LAB_EVENT_INDEX && e.interval !== interval)
        return `The event is worked out on the run’s own bars: choose ${interval} bars`;
      return undefined;
    }
  }
}

function vixProblem(
  id: string,
  interval: string,
  symbols: Readonly<Record<string, string>>,
): string | undefined {
  return symbols[id] === LAB_EVENT_INDEX && interval !== '1d'
    ? 'The VIX is read on its daily values only'
    : undefined;
}

/**
 * Why the form refuses an event, in plain words, or undefined when Pattern Lab can work it out
 * (v3 §3.1): measures that prices and volume answer, on the run's own bar, and the VIX daily.
 */
export function labEventProblem(
  source: Pick<LabEventSource, 'event' | 'symbols' | 'on'> & { watch?: LabEventWatch },
  period: keyof typeof LAB_EVENT_INTERVAL,
): string | undefined {
  const interval = LAB_EVENT_INTERVAL[period];
  if (
    (period === '5m' || period === '1m') &&
    (source.on.kind === 'each' || source.watch?.kind === 'every')
  )
    return LAB_EVENT_MINUTE_GROUP_REFUSED;
  // The VIX is only watched, as in back tests: it sets no clock, so an event looked for on it
  // alone would never be counted (run 41, N985).
  if (source.on.kind === 'named' && source.on.symbol === LAB_EVENT_INDEX)
    return LAB_EVENT_ON_INDEX_REFUSED;
  let comparisons = 0;
  const walk = (n: ConditionNode): string | undefined => {
    if (n.kind === 'group') {
      for (const c of n.children) {
        const p = walk(c);
        if (p) return p;
      }
      return undefined;
    }
    comparisons += 1;
    const refused = REFUSED_OPERATORS[n.operator];
    if (refused) return refused;
    if (
      CROSS_OPERATORS.has(n.operator) &&
      (source.on.kind !== 'each' ||
        n.left.kind !== 'metric' ||
        n.left.instrumentId !== CONTEXT_INSTRUMENT_ID)
    )
      return LAB_EVENT_CROSS_REFUSED;
    for (const e of [n.left, n.right, n.upper]) {
      if (!e) continue;
      const p = exprProblem(e, interval, source.symbols, source.on);
      if (p) return p;
    }
    return undefined;
  };
  const problem = walk(source.event);
  if (problem) return problem;
  if (comparisons === 0) return 'Add at least one condition to the event';
  if (source.on.kind === 'each' && source.watch && source.watch.kind !== 'same')
    return 'For each stock, what is watched after it is the same stock';
  if (source.on.kind === 'each' && !usesContext(source.event))
    return 'For each stock, the event needs a value of “Each stock”; otherwise it is the same on every stock';
  return undefined;
}

function usesContext(n: ConditionNode): boolean {
  const inExpr = (e: Expr | undefined): boolean => {
    if (!e) return false;
    if (e.kind === 'calc') return e.args.some(inExpr);
    if (e.kind === 'stat') return inExpr(e.input);
    if (e.kind === 'constant') return false;
    return e.instrumentId === CONTEXT_INSTRUMENT_ID;
  };
  return n.kind === 'group'
    ? n.children.some(usesContext)
    : inExpr(n.left) || inExpr(n.right) || inExpr(n.upper);
}

/** The instrument ids an event names (the context left out), each once. */
export function labEventInstrumentIds(event: ConditionGroup): string[] {
  const out = new Set<string>();
  const inExpr = (e: Expr | undefined) => {
    if (!e || e.kind === 'constant') return;
    if (e.kind === 'calc') return e.args.forEach(inExpr);
    if (e.kind === 'stat') return inExpr(e.input);
    if (e.instrumentId !== CONTEXT_INSTRUMENT_ID) out.add(e.instrumentId);
  };
  const walk = (n: ConditionNode) => {
    if (n.kind === 'group') n.children.forEach(walk);
    else [n.left, n.right, n.upper].forEach(inExpr);
  };
  walk(event);
  return [...out];
}

/**
 * The event with every instrument id replaced (`map`), the context bound to `context` when
 * given: how the ML host points the builder's ids at its own series.
 */
export function labEventWithIds(
  event: ConditionGroup,
  map: (id: string) => string,
  context?: string,
): ConditionGroup {
  const swap = (id: string) => (id === CONTEXT_INSTRUMENT_ID ? (context ?? id) : map(id));
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = k === 'instrumentId' ? swap(String(x)) : walk(x);
    return o;
  };
  return walk(event) as ConditionGroup;
}

/** "QQQ", "each S&P 500 stock". */
export function labEventOnWords(on: LabEventOn): string {
  return on.kind === 'each' ? 'each S&P 500 stock' : on.symbol;
}

/** "watched on QQQ", "watched on the same stock", "watched on every stock". */
export function labEventWatchWords(on: LabEventOn, watch: LabEventWatch): string {
  if (watch.kind === 'every') return 'watched on every S&P 500 stock';
  if (watch.kind === 'named') return `watched on ${watch.symbol}`;
  return on.kind === 'each' ? 'watched on the same stock' : `watched on ${on.symbol}`;
}

/** The minimum a run needs before anything is judged (v3 §5). */
export function labEventMinimum(on: LabEventOn): { events: number; years: number } {
  return on.kind === 'named' ? LAB_EVENT_MIN_NAMED : LAB_EVENT_MIN_EACH;
}

/**
 * Runs whose verdict and labels are under review (Yong 2026-12-31, N989). The each-stock scorer's
 * shuffled control keeps each stock and year, so for events built from a stock's own past returns
 * it is not centred at zero. Stored results are not rewritten; the page and the read tools say so.
 */
export const LAB_RUN_REVIEW_NOTE =
  'Under review since Jan 1, 2027: the shuffled control behind this verdict and label is not centred at zero for events built from a stock’s own past returns, so neither counts until the owner agrees a corrected control. The stored result is not rewritten.';
export const LAB_RUNS_UNDER_REVIEW: ReadonlySet<number> = new Set([
  45, 46, 47, 48, 49, 50, 51, 52, 53,
]);

/** The review note a run carries, if any (N989). */
export function labRunReviewNote(runNo: number): string | null {
  return LAB_RUNS_UNDER_REVIEW.has(runNo) ? LAB_RUN_REVIEW_NOTE : null;
}
