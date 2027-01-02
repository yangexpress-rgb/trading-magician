import { nyClock, nyDate, shownDecimal, PCT_DECIMALS, shownPct } from '@tm/domain';
import type { BacktestRunStatusDto, BacktestRunSummaryDto, BacktestTradeDto } from '@tm/contracts';
import {
  BACKTEST_INTERVAL_NAMES,
  coarserThan,
  RANGE_LIMIT_WORDS,
  type BacktestInputs,
  type BacktestInterval,
  type BacktestMetrics,
  type BacktestWarning,
  isRejectionWarning,
  type MembershipCoverage,
  type RunOutcome,
  type RunFailure,
  type DataQuality,
  type IntradayCounts,
  type IntradayIssueKind,
  type IntradayQuality,
  type StoredMarketComparison,
} from '@tm/backtest';
import type { StartBacktestRequest } from '@tm/contracts';
import type { BarInterval } from '@tm/domain';
import { INTERVAL_LABELS } from '@tm/domain/strategy-text';
import type { Tone } from '@tm/ui';

/** Words for back-test runs and results (Design v1.0 §7.3). */

export const RUN_STATUS: Record<BacktestRunStatusDto, { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'info' },
  completed: { label: 'Completed', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' },
  canceled: { label: 'Canceled', tone: 'neutral' },
};

export const isActive = (status: BacktestRunStatusDto) =>
  status === 'queued' || status === 'running';

const MARKET_ZONE = 'America/New_York';
const dateFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: MARKET_ZONE,
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});
const dateTimeFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: MARKET_ZONE,
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** A market timestamp as a date (daily bars) or date and time (hourly, 5-minute), in New York time. */
export function formatMarketTime(iso: string | null, interval: BacktestInterval): string {
  if (!iso) return '—';
  return (interval === '1d' ? dateFmt : dateTimeFmt).format(new Date(iso));
}

/** A calendar date (`YYYY-MM-DD`) as written in the UI. */
export function formatDay(day: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${day}T00:00:00Z`));
}

export function formatMoney(value: string | number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(Number(value));
}

/** A signed amount, so gains and losses read without colour. */
export function formatSignedMoney(value: string | number, currency = 'USD'): string {
  const n = Number(value);
  const s = formatMoney(Math.abs(n), currency);
  return n > 0 ? `+${s}` : n < 0 ? `−${s}` : s;
}

export function formatPct(value: string | number | null, signed = false): string {
  if (value === null) return '—';
  const n = Number(value);
  const body = `${Math.abs(n).toLocaleString('en-US', PCT_DECIMALS)}%`;
  if (!signed) return n < 0 ? `−${body}` : body;
  return n > 0 ? `+${body}` : n < 0 ? `−${body}` : body;
}

export interface MetricTile {
  label: string;
  value: string;
  detail?: string;
  /** The number whose sign colours the value: green above zero, red below (N289). */
  sign?: string | number | null;
  /** A value of several signed figures ("realized / unrealized"), each coloured. */
  parts?: { text: string; sign: string | number | null }[];
}

/**
 * N731: a filled-cycle total with its parts, so it reconciles on sight with
 * the Cycles section: "67 closed, 1 open at the end".
 */
export function filledParts(closed: number, open: number): string {
  return open > 0
    ? `${closed.toLocaleString('en-US')} closed, ${open.toLocaleString('en-US')} open at the end`
    : `${closed.toLocaleString('en-US')} closed`;
}

/** The §7.3 headline numbers. */
export function metricTiles(m: BacktestMetrics, currency = 'USD'): MetricTile[] {
  const costs = Number(m.commission) + Number(m.slippage) + Number(m.borrow);
  return [
    {
      label: 'Net return',
      value: formatPct(m.netReturnPct, true),
      sign: m.netReturnPct,
      detail: `${formatMoney(m.initialCapital, currency)} → ${formatMoney(m.finalEquity, currency)}`,
    },
    ...stoppedBarsTile(m, currency),
    {
      label: 'Gross return',
      value: formatPct(m.grossReturnPct, true),
      sign: m.grossReturnPct,
      detail: 'Before costs',
    },
    // A drawdown is a loss, so it reads red once there is one.
    { label: 'Max drawdown', value: formatPct(m.maxDrawdownPct), sign: -Number(m.maxDrawdownPct) },
    {
      label: 'Win rate',
      value: formatPct(m.winRatePct),
      detail: `${m.closedCycles} closed ${m.closedCycles === 1 ? 'cycle' : 'cycles'}`,
    },
    {
      label: 'Profit factor',
      value: shownDecimal(m.profitFactor),
      detail: m.profitFactor === null ? 'No losing cycles' : 'Gains ÷ losses',
    },
    {
      label: 'Sharpe ratio',
      value: shownDecimal(m.sharpe),
      detail: m.sharpe === null ? 'Needs 20 trading days' : 'Annualised, daily returns',
    },
    {
      // N731: cycles with an entry fill = closed + open at the end, shown in parts
      // so the tile reconciles with the Cycles section's "N filled (…)".
      label: 'Cycles',
      value: m.cycles.toLocaleString('en-US'),
      detail: `${
        // Runs stored before closedCycles existed show only the total.
        typeof m.closedCycles === 'number'
          ? `Filled: ${filledParts(m.closedCycles, m.cycles - m.closedCycles)} · `
          : ''
      }${m.orders.toLocaleString('en-US')} ${m.orders === 1 ? 'order' : 'orders'}, ${m.fills.toLocaleString('en-US')} ${m.fills === 1 ? 'fill' : 'fills'}`,
    },
    {
      label: 'Costs',
      value: formatMoney(costs, currency),
      detail: `Commission ${formatMoney(m.commission, currency)}, slippage ${formatMoney(m.slippage, currency)}, borrow ${formatMoney(m.borrow, currency)}`,
    },
    { label: 'Average exposure', value: formatPct(m.averageExposurePct), detail: 'Of equity' },
    ...perTradeTiles(m, currency),
  ];
}

/**
 * ADR 0217: a run that closed a stock at its last price because its bars stop shows its result a
 * second time with those shares at zero, naming each stock and its last bar day.
 */
function stoppedBarsTile(m: BacktestMetrics, currency: string): MetricTile[] {
  const s = m.stoppedBars;
  if (!s) return [];
  const stocks = [...new Set(s.positions.map((p) => `${p.symbol} (${formatDay(p.lastDay)})`))];
  return [
    {
      label: 'Net return, stopped stocks at zero',
      value: formatPct(s.netReturnPctAtZero, true),
      sign: s.netReturnPctAtZero,
      detail: `${formatMoney(m.initialCapital, currency)} → ${formatMoney(s.finalEquityAtZero, currency)}. Net return has them at their last price: ${stocks.join(', ')}`,
    },
  ];
}

/** N783: the per-trade tiles' labels; state machines and options processes leave them out. */
export const PER_TRADE_LABELS = new Set(['Return per trade', 'Expectancy', 'Median hold']);

/**
 * N783 (spec Dec 18 P1-4): each closed trade judged on its own entry value, so runs at
 * different capital compare. Runs made before these figures existed show none.
 */
function perTradeTiles(m: BacktestMetrics, currency: string): MetricTile[] {
  const p = m.perTrade;
  if (!p) return [];
  const trades = `${p.trades.toLocaleString('en-US')} closed ${p.trades === 1 ? 'trade' : 'trades'}`;
  return [
    {
      label: 'Return per trade',
      value: formatPct(p.averageReturnPct, true),
      ...(p.averageReturnPct !== null ? { sign: p.averageReturnPct } : {}),
      detail: `Average, on each trade's entry value · ${trades}`,
    },
    {
      label: 'Expectancy',
      value: p.expectancy === null ? '—' : formatSignedMoney(p.expectancy, currency),
      ...(p.expectancy !== null ? { sign: p.expectancy } : {}),
      detail:
        p.expectancyPct === null
          ? 'Average net P/L per closed trade'
          : `Average net P/L per closed trade · ${formatPct(p.expectancyPct, true)} of the money put in`,
    },
    {
      label: 'Median hold',
      value:
        p.medianHoldDays === null
          ? '—'
          : `${shownDecimal(p.medianHoldDays)} ${p.medianHoldDays === '1' ? 'day' : 'days'}`,
      detail: 'Entry fill to exit fill, calendar days',
    },
  ];
}

/** N785 (spec Dec 18 P2-6): the person's back tests at once against their limit. */
export function atOnceText(used: number, allowed: number, admin: boolean): string {
  return `${used.toLocaleString('en-US')} of ${allowed.toLocaleString('en-US')} back tests waiting or running (your limit${admin ? ' as an admin' : ''}). Runs wait their turn for a free worker.`;
}

/** N785 (spec Dec 18 P2-6): a failed run's cause and retry, in one line. */
export function failureText(f: RunFailure): string {
  return `Cause: ${f.causeText}. ${f.retryText}.`;
}

/**
 * N812: which runner ran a back test and the code commit it ran, in one line. Runs from before
 * N812 (or a claimed run not yet named) say so rather than guess. N820: when the Studio's
 * companion is not the engine's checkout, both commits: the engine's first (what parity
 * compares), then the runner's.
 */
export function ranOnText(
  run: Pick<BacktestRunSummaryDto, 'ranOn' | 'ranCommit'> &
    Partial<
      Pick<
        BacktestRunSummaryDto,
        'runnerCommit' | 'claimedUnder' | 'storeVersion' | 'dataThrough' | 'storeFetched'
      >
    >,
): string {
  if (!run.ranOn) return 'Ran on: not recorded';
  const short = (c: string | null | undefined) => (c ? c.slice(0, 8) : 'not known');
  const twoCommits = !!run.runnerCommit && run.runnerCommit !== run.ranCommit;
  const line = twoCommits
    ? `Ran on: ${run.ranOn}, engine ${short(run.ranCommit)} · runner ${short(run.runnerCommit)}`
    : `Ran on: ${run.ranOn}, commit ${short(run.ranCommit)}`;
  // N836: the setting said the Mac Studio, and the run went to Railway all the same.
  if (run.claimedUnder === 'studio' && !run.storeVersion && run.ranOn !== 'Mac Studio')
    return `${line} · sent there because the Mac Studio's store doesn't have the data this run reads`;
  // N817 (ADR 0223, decision 5): a Studio run names the market store it read.
  if (!run.storeVersion) return line;
  return `${line} · market store version ${run.storeVersion}, data through ${
    run.dataThrough ? formatDay(run.dataThrough) : 'not known'
  }${run.storeFetched ? ` · read for this run before it started: ${run.storeFetched}` : ''}`;
}

/**
 * N848: when the back tests began to read hourly bars that hold nothing traded before 9:30 (N847,
 * PR 816 on staging). Hourly runs made before it keep their results, and their page says this.
 */
export const HOURLY_BARS_FIXED_AT = new Date('2026-12-25T15:20:00Z');

export const EARLY_HOURLY_BARS_TEXT =
  "Run before Dec 25, 2026, when hourly bars were corrected: each day's first bar also held trades from 9:00 to 9:30, before the open, so some orders may have filled at a price from before the open. The result is kept as it was. Run it again to compare.";

/** The note on a finished hourly run from before the correction, else null. */
export function earlyHourlyBarsNote(
  run: Pick<BacktestRunSummaryDto, 'createdAt' | 'status'> & { inputs: { interval: string } },
): string | null {
  return run.status === 'completed' &&
    run.inputs.interval === '1h' &&
    new Date(run.createdAt).getTime() < HOURLY_BARS_FIXED_AT.getTime()
    ? EARLY_HOURLY_BARS_TEXT
    : null;
}

/**
 * N817: why a queued run waits while back tests run on the Mac Studio. The same words as
 * BACKTEST_WAITING_TEXT in @tm/db, which agents read.
 */
export const WAITING_TEXT: Record<NonNullable<BacktestRunSummaryDto['waitingFor']>, string> = {
  studio: 'Waiting for the Mac Studio',
  studio_offline: 'The Mac Studio is offline; this run waits until it is back',
};

/** N783: where a run's capital came from, in words. */
export const CAPITAL_SOURCE_WORDS: Record<NonNullable<BacktestInputs['capitalSource']>, string> = {
  override: 'typed for this run only',
  strategy: "the strategy's initial capital",
  allocation: 'its allocation on its account',
  account: "its account's equity",
  default: 'the default; the strategy has no initial capital',
};

/** One line naming what a run tested: version, dates and resolution. */
export function describeRun(run: Pick<BacktestRunSummaryDto, 'versionNo' | 'inputs'>): string {
  const { inputs } = run;
  const only = inputs.symbols
    ? ` · ${inputs.symbols.length <= 3 ? inputs.symbols.join(', ') : `${inputs.symbols.length} instruments`}`
    : '';
  // N783: the capital the run used, and where it came from.
  const capital = inputs.capitalSource
    ? ` · ${formatMoney(inputs.initialCapital)} capital (${CAPITAL_SOURCE_WORDS[inputs.capitalSource]})`
    : '';
  return `Version ${run.versionNo} · ${formatDay(inputs.from)} to ${formatDay(inputs.to)} · ${
    BACKTEST_INTERVAL_NAMES[inputs.interval]
  } bars${only}${capital}`;
}

export interface ChartGeometry {
  path: string;
  min: number;
  max: number;
}

/**
 * An SVG polyline path for a series scaled into a box, with a little headroom.
 * Pure so it can be tested; the chart component only draws it.
 */
/**
 * N774 (spec Dec 18 Q4): what a queued or running run is doing — its place in
 * the queue, or its stage and how many bars it has simulated.
 */
/** N949: a Studio run that waits for its store's nightly update to end, and why. */
export function waitingUpdateText(symbols: readonly string[] | undefined): string {
  const names = symbols?.length ? symbols.join(', ') : 'a symbol it needs';
  return `Waiting for the Mac Studio's nightly data update to finish: its store does not hold ${names} yet. The run starts by itself when the update ends; cancel it if you would rather not wait, or run it again without ${symbols?.length === 1 ? 'that symbol' : 'those symbols'}.`;
}

export function activeRunText(
  run: Pick<BacktestRunSummaryDto, 'status' | 'queuePosition' | 'progress'> &
    Partial<Pick<BacktestRunSummaryDto, 'waitingFor'>>,
): string {
  if (run.status === 'queued') {
    // N817: while back tests run on the Mac Studio, the run waits for it, and says so.
    if (run.waitingFor) return WAITING_TEXT[run.waitingFor];
    const n = run.queuePosition;
    if (n === null || n === undefined) return 'Waiting for a worker…';
    return n <= 1
      ? 'Waiting for a worker — next in line'
      : `Waiting for a worker — ${n.toLocaleString('en-US')} in line, ${(n - 1).toLocaleString('en-US')} ahead`;
  }
  const p = run.progress;
  // N949: the owner chooses: let it wait, or cancel it (and run it again without the symbol).
  if (p?.stage === 'waiting_update') return waitingUpdateText(p.symbols);
  if (!p || p.stage === 'loading') return 'Running the back test — loading bars…';
  if (p.stage === 'saving') return 'Running the back test — saving the results…';
  if (p.total <= 0) return 'Running the back test — simulating…';
  const pct = Math.floor((p.done / p.total) * 100);
  return `Running the back test — ${p.done.toLocaleString('en-US')} of ${p.total.toLocaleString('en-US')} bars simulated (${shownPct(pct)}%)`;
}

export function linePath(
  values: readonly number[],
  width: number,
  height: number,
  /** Values that share the scale, such as a second line's. */
  beside: readonly number[] = [],
): ChartGeometry {
  if (values.length === 0) return { path: '', min: 0, max: 0 };
  let min = Math.min(...values, ...beside);
  let max = Math.max(...values, ...beside);
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const pad = (max - min) * 0.05;
  const lo = min - pad;
  const span = max + pad - lo;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const path = values
    .map((v, i) => {
      const x = values.length > 1 ? i * step : width / 2;
      const y = height - ((v - lo) / span) * height;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
  return {
    path,
    min: Math.min(...values, ...beside),
    max: Math.max(...values, ...beside),
  };
}

/**
 * SPY bought and held with the run's capital (N883) at each of the equity curve's times: the day's
 * value, or the last one before it. Null when the run has none.
 */
export function spyLine(
  vsMarket: StoredMarketComparison | null | undefined,
  times: readonly string[],
): number[] | null {
  const line = vsMarket && 'window' in vsMarket ? vsMarket.window.line : undefined;
  const first = line?.[0];
  if (!line || !first) return null;
  let i = 0;
  return times.map((time) => {
    const day = nyDate(time);
    while (i + 1 < line.length && (line[i + 1] as [string, number])[0] <= day) i += 1;
    return (line[i] as [string, number])[1];
  });
}

/** Thins a long series to at most `limit` points, keeping the first and last. */
export function thin<T>(points: readonly T[], limit = 600): T[] {
  if (points.length <= limit) return [...points];
  const step = (points.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, i) => points[Math.round(i * step)] as T);
}

const CAP_LABELS = {
  max_order_size: 'the maximum order size',
  max_exposure: 'the maximum exposure',
  buying_power: 'buying power',
} as const;

/**
 * How a risk-based Entry quantity was worked out (v1.2 item 9), so it can be
 * checked by hand: "Risk 1% of $100,000.00 = $1,000.00 ÷ stop distance 8.2468
 * (2 × ATR(20) 4.1234) = 121 shares".
 */
export function sizingText(sizing: NonNullable<BacktestTradeDto['sizing']>): string[] {
  const dollars = sizing.riskAmount !== undefined;
  const budget = dollars
    ? Number(sizing.riskAmount)
    : (Number(sizing.equity) * Number(sizing.riskPct)) / 100;
  const lines = [
    dollars
      ? `Risk ${formatMoney(sizing.riskAmount ?? '0')}`
      : `Risk ${shownPct(sizing.riskPct)}% of ${formatMoney(sizing.equity)} equity = ${formatMoney(budget)}`,
    `Stop distance ${sizing.stopDistance} = ${sizing.atrMultiple} × ATR(${sizing.atrPeriod}) ${sizing.atr}`,
    `${formatMoney(budget)} ÷ ${sizing.stopDistance} = ${sizing.riskQuantity} shares`,
  ];
  if (sizing.cappedBy && sizing.quantity !== sizing.riskQuantity) {
    lines.push(
      `Capped at ${sizing.quantity} by ${CAP_LABELS[sizing.cappedBy as keyof typeof CAP_LABELS] ?? sizing.cappedBy}`,
    );
  }
  return lines;
}

/** The fixed ATR stop of a trade (v1.2 item 9), e.g. "Stop 391.23 = entry 399.48 − 2 × ATR 4.12". */
export function atrStopText(stop: NonNullable<BacktestTradeDto['atrStop']>): string {
  const sign = stop.direction === 'short' ? '+' : '−';
  return `Stop ${stop.level} = entry ${stop.entryPrice} ${sign} ${stop.atrMultiple} × ATR ${stop.atr}`;
}

/** "Band 95.20–104.80 = entry 100.00 ± 1 × 4.80% (5-day expected move), either way". */
export function expectedMoveText(m: NonNullable<BacktestTradeDto['expectedMove']>): string {
  const pct = (Number(m.movePct) * 100).toFixed(2);
  const side = { either: 'either way', gain: 'gain only', loss: 'loss only' }[m.side];
  return `Band ${shownDecimal(m.lower)}–${shownDecimal(m.upper)} = entry ${shownDecimal(m.entryPrice)} ± ${shownDecimal(m.multiple)} × ${shownPct(pct)}% (${m.horizon}-day expected move), ${side}`;
}

export type TradeDirection = 'long' | 'short' | 'long_short';

export const DIRECTION_WORDS: Record<TradeDirection, string> = {
  long: 'Long',
  short: 'Short',
  long_short: 'Long and short',
};

/**
 * A trade's direction (v1.2 item 8), from the Entry legs it filled: all short
 * sales is short, a mix of buys and short sales (a pair) is long and short,
 * else long. Without filled Entry legs, as the back test recorded it.
 */
export function tradeDirection(t: {
  direction?: 'long' | 'short' | null | undefined;
  legs: readonly { phase: string; side: string }[];
}): TradeDirection {
  const entries = t.legs.filter((l) => l.phase === 'entry');
  const short = entries.filter((l) => l.side === 'sell_short').length;
  if (entries.length === 0) return t.direction ?? 'long';
  if (short === entries.length) return 'short';
  return short > 0 ? 'long_short' : 'long';
}

/** Longest range each run interval allows, in words (N708). */
export { RANGE_LIMIT_WORDS };

/**
 * Where a run's bars come from (N233, ADR 0082): the strategy's own checks and
 * conditions set them, so the form shows them instead of offering a choice.
 */
export function barsFromStrategy(
  interval: BacktestInterval,
  finest: BarInterval | undefined,
): string {
  const name = BACKTEST_INTERVAL_NAMES[interval];
  const coarser =
    finest && coarserThan(interval, finest)
      ? ` Some conditions read every ${INTERVAL_LABELS[finest]}; back tests stop at 5-minute bars.`
      : '';
  return `${name} bars, set by the strategy's Check Entry, Check Exit and conditions. A ${name.toLowerCase()} back test covers at most ${RANGE_LIMIT_WORDS[interval]}.${coarser}`;
}

/**
 * A group run's members on the result's face (O207, O208): whose list, as of
 * when, and how many of them the run could price.
 */
export function membershipText(m: MembershipCoverage): string {
  const asOf = m.asOf === null ? '' : ` as of ${m.asOf || 'its first refresh'}`;
  const how = m.asOf === null ? '' : m.pointInTime ? ' (point in time)' : ' (today’s list)';
  const left = m.members - m.priceable;
  return `${m.label === 'the list' ? 'Members' : `${m.label} members`}${asOf}${how}: ${m.members}, priceable: ${m.priceable}${
    left > 0 ? ` (${left} without price history left out)` : ''
  }`;
}

/** How current a group's member data is, for the back test and scan forms (O207). */
export function membersAsOfText(
  label: string,
  { asOf, pointInTime }: { asOf: string; pointInTime: boolean },
): string {
  const when = asOf || 'its first refresh';
  return pointInTime
    ? `${label} members as of ${when}: each day uses that day’s members (point in time); later index changes arrive with the next import.`
    : `${label} members as of ${when}: today’s list on every day, so earlier years leave out companies that have since left (survivorship bias).`;
}

// ---------------------------------------------------------------------------
// N766 (spec Dec 18 Q1): runs that never traded, or whose orders were refused

/** The Net return tile reads the outcome, not "0%", for a run that made no fills. */
export function withOutcome(tiles: MetricTile[], outcome: RunOutcome | null): MetricTile[] {
  if (!outcome?.flags.includes('no_trades')) return tiles;
  return tiles.map((t) =>
    t.label === 'Net return'
      ? {
          label: t.label,
          value: '0 trades',
          sign: -1,
          ...(outcome.reason ? { detail: outcome.reason } : {}),
        }
      : t,
  );
}

export interface RunWarningLine {
  code: string;
  message: string;
  count: number;
  kind: 'order' | 'data' | 'other';
}

/**
 * The run's warnings with order and fill problems first, then the rest, then
 * data notes (`data:` codes), which only describe the bars the run read.
 */
export function orderedWarnings(warnings: readonly BacktestWarning[]): RunWarningLine[] {
  const kind = (code: string): RunWarningLine['kind'] =>
    isRejectionWarning(code) ||
    ['leg_failed', 'flattened', 'not_funded'].includes(code) ||
    code.startsWith('options_uncovered')
      ? 'order'
      : code.startsWith('data:')
        ? 'data'
        : 'other';
  const rank = { order: 0, other: 1, data: 2 } as const;
  return warnings
    .map((w, i) => ({ ...w, kind: kind(w.code), i }))
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.i - b.i)
    .map(({ i: _i, ...w }) => w);
}

/**
 * N788 (spec Dec 18 P2-9): the Data quality lines of a run: series dropped
 * with why, missing sessions and days with no volume, or that none were found.
 */
export function dataQualityLines(q: DataQuality): string[] {
  const lines: string[] = [];
  const few = <T>(list: readonly T[], words: (t: T) => string) =>
    `${list.slice(0, 5).map(words).join('; ')}${list.length > 5 ? `; and ${list.length - 5} more` : ''}`;
  if (q.dropped.length > 0)
    lines.push(
      `Left out (${q.dropped.length}): ${few(q.dropped, (d) => `${d.symbol}, ${d.reason}`)}.`,
    );
  if (q.gaps.length > 0)
    lines.push(
      `Missing sessions in ${q.gaps.length} of ${q.seriesChecked} daily series: ${few(
        q.gaps,
        (g) =>
          `${g.symbol} ${g.missingSessions} ${g.missingSessions === 1 ? 'session' : 'sessions'} (first ${g.first})`,
      )}.`,
    );
  if (q.staleDays.length > 0)
    lines.push(
      `Days with no volume (a price carried, not traded): ${few(
        q.staleDays,
        (s) => `${s.symbol} ${s.days} ${s.days === 1 ? 'day' : 'days'}`,
      )}.`,
    );
  const intraday = (q.intraday ?? []).flatMap(intradayQualityLines);
  if (lines.length === 0 && (q.seriesChecked > 0 || intraday.length === 0))
    lines.push(
      q.seriesChecked > 0
        ? `No rows dropped, gaps or days without volume in ${q.seriesChecked} daily ${q.seriesChecked === 1 ? 'series' : 'series'}.`
        : 'No rows dropped. Gaps and stale days are checked on daily series; this run read none.',
    );
  return [...lines, ...intraday];
}

const INTRADAY_KIND_WORDS: Record<IntradayIssueKind, [string, string]> = {
  missing_bar: ['missing bar', 'missing bars'],
  missing_session: ['missing session', 'missing sessions'],
  incomplete: ['incomplete bar', 'incomplete bars'],
  duplicate: ['duplicate bar', 'duplicate bars'],
  stale: ['bar with no volume', 'bars with no volume'],
  unexpected: ['unexpected bar', 'unexpected bars'],
};
const INTRADAY_KINDS = Object.keys(INTRADAY_KIND_WORDS) as IntradayIssueKind[];
const INTRADAY_SIZE_WORDS: Partial<Record<BarInterval, string>> = {
  '1m': '1-minute',
  '5m': '5-minute',
  '15m': '15-minute',
  '30m': '30-minute',
  '1h': 'Hourly',
  '4h': '4-hour',
};

/** "12 missing bars, 1 duplicate bar": the kinds found, in a fixed order. */
function intradayCountWords(c: IntradayCounts): string {
  return INTRADAY_KINDS.filter((k) => c[k] > 0)
    .map((k) => `${c[k].toLocaleString('en-US')} ${INTRADAY_KIND_WORDS[k][c[k] === 1 ? 0 : 1]}`)
    .join(', ');
}

/** "2025-03-04 12:00 ET". */
const etTime = (at: string) => `${nyDate(at)} ${nyClock(at)} ET`;

/**
 * N999 (ADR 0260): the Data quality lines for one intraday bar size: what was checked and how
 * the bars are cut, the calendar's short sessions and clock changes, what was found by kind and
 * by stock, and the positions held across a finding.
 */
export function intradayQualityLines(q: IntradayQuality): string[] {
  const size = INTRADAY_SIZE_WORDS[q.interval] ?? q.interval;
  const lower = size === 'Hourly' ? 'hourly' : size;
  const lines = [
    `${size} bars, ${q.alignment}: ${q.seriesChecked.toLocaleString('en-US')} ${q.seriesChecked === 1 ? 'series' : 'series'}, ${q.sessionsChecked.toLocaleString('en-US')} ${q.sessionsChecked === 1 ? 'session' : 'sessions'}, ${q.expectedBars.toLocaleString('en-US')} bars expected by the exchange calendar.`,
  ];
  const calendar: string[] = [];
  if (q.earlyCloses.sessions > 0)
    calendar.push(
      `${q.earlyCloses.sessions} ${q.earlyCloses.sessions === 1 ? 'session' : 'sessions'} closed at 13:00 (${q.earlyCloses.days.slice(0, 5).join(', ')}${q.earlyCloses.sessions > 5 ? ', …' : ''}), fewer bars by the calendar, not gaps`,
    );
  if (q.dstChanges.length > 0)
    calendar.push(
      `daylight saving time changed before ${q.dstChanges.slice(0, 5).join(', ')}${q.dstChanges.length > 5 ? ', …' : ''}; bars follow New York time`,
    );
  if (calendar.length > 0)
    lines.push(`${calendar.join('; ')}.`.replace(/^./, (c) => c.toUpperCase()));
  const found = intradayCountWords(q.counts);
  if (!found) {
    lines.push(`No missing, incomplete, duplicate, stale or unexpected ${lower} bars.`);
    return lines;
  }
  lines.push(`Found ${found}.`);
  const stocks = q.bySymbol
    .slice(0, 5)
    .map((s) => `${s.symbol}: ${intradayCountWords(s)} (first ${etTime(s.first)})`);
  const moreStocks = q.bySymbol.length - stocks.length + q.moreSymbols;
  lines.push(`By stock: ${stocks.join('; ')}${moreStocks > 0 ? `; and ${moreStocks} more` : ''}.`);
  if (q.affectedTradeCount === 0) {
    lines.push('No position was held across a finding on its own stock.');
  } else {
    const trades = q.affectedTrades
      .slice(0, 5)
      .map(
        (t) =>
          `cycle ${t.cycle} ${t.symbol} (${t.issues} ${t.issues === 1 ? 'finding' : 'findings'}: ${t.kinds.map((k) => INTRADAY_KIND_WORDS[k][1]).join(', ')}; first ${etTime(t.first)})`,
      );
    const more = q.affectedTradeCount - trades.length;
    lines.push(
      `Positions held across a finding (${q.affectedTradeCount}): ${trades.join('; ')}${more > 0 ? `; and ${more} more` : ''}.`,
    );
  }
  const limits = intradayDetailLimits(q);
  if (limits) lines.push(limits);
  return lines;
}

/**
 * N999: the report keeps full counts but bounded detail (50 stocks, 100
 * positions, the first 100 findings, 20 early closes). Says so whenever a
 * list was cut, so a short list is never read as the whole.
 */
export function intradayDetailLimits(q: IntradayQuality): string | null {
  const n = (x: number) => x.toLocaleString('en-US');
  const findings = Object.values(q.counts).reduce((a, b) => a + b, 0);
  const stocks = q.bySymbol.length + q.moreSymbols;
  const cut: string[] = [];
  if (q.moreSymbols > 0) cut.push(`${n(q.bySymbol.length)} of ${n(stocks)} stocks with findings`);
  if (q.affectedTradeCount > q.affectedTrades.length)
    cut.push(
      `${n(q.affectedTrades.length)} of ${n(q.affectedTradeCount)} positions held across one`,
    );
  if (findings > q.examples.length)
    cut.push(`the first ${n(q.examples.length)} of ${n(findings)} findings`);
  if (q.earlyCloses.sessions > q.earlyCloses.days.length)
    cut.push(`${n(q.earlyCloses.days.length)} of ${n(q.earlyCloses.sessions)} 13:00 closes`);
  if (cut.length === 0) return null;
  return `Detail stored is cut short: the run keeps ${cut.join(', ')}. The counts above cover them all.`;
}

/**
 * N788: the same run again on today's data, one click from an IEX-era run:
 * its dates and costs, its picked members, and its capital only when it was
 * typed for that run (otherwise the server picks it again).
 */
export function rerunInputs(inputs: BacktestInputs): StartBacktestRequest {
  return {
    from: inputs.from,
    to: inputs.to,
    adjustment: inputs.adjustment,
    slippageBps: inputs.slippageBps,
    commissionPerShare: inputs.commissionPerShare,
    commissionMin: inputs.commissionMin,
    maxVolumePct: inputs.maxVolumePct,
    borrowRatePct: inputs.borrowRatePct,
    ...(inputs.symbols ? { symbols: inputs.symbols } : {}),
    ...(inputs.capitalSource === 'override' ? { initialCapital: inputs.initialCapital } : {}),
  };
}
