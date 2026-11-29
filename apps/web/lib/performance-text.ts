import {
  PERFORMANCE_ASSET_CLASSES,
  performanceQuery,
  type PerformanceSummaryDto,
} from '@tm/contracts';
import {
  formatDay,
  formatMoney,
  formatPct,
  formatSignedMoney,
  type MetricTile,
} from './backtest-text';

/**
 * Words and figures for the Performance tab (Design v1.0 §10.2, §15.3;
 * ADR 0021). Every figure here comes from the API; nothing is recalculated.
 */

export interface PerformanceFilters {
  from?: string | undefined;
  to?: string | undefined;
  accountId?: string | undefined;
  strategyId?: string | undefined;
  versionId?: string | undefined;
  assetClass?: string | undefined;
  /** Strategy type (N413): options or stock_etf. */
  type?: string | undefined;
  mode: 'paper' | 'live';
}

/** URL parameter for each filter, so a view can be bookmarked or linked from a notification. */
export const PERFORMANCE_PARAMS = {
  from: 'from',
  to: 'to',
  accountId: 'account',
  strategyId: 'strategy',
  versionId: 'version',
  assetClass: 'class',
  type: 'type',
  mode: 'mode',
} as const satisfies Record<keyof PerformanceFilters, string>;

export function performanceSearch(f: PerformanceFilters): string {
  const params = new URLSearchParams();
  for (const [key, param] of Object.entries(PERFORMANCE_PARAMS) as [
    keyof PerformanceFilters,
    string,
  ][]) {
    const value = f[key];
    if (value && !(key === 'mode' && value === 'paper')) params.set(param, value);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/**
 * Filters read back from an address (the page on load, Back and Forward):
 * unknown or malformed values are dropped, not errors.
 */
export function filtersFromSearch(get: (param: string) => string | undefined): PerformanceFilters {
  const filters: PerformanceFilters = { mode: 'paper' };
  for (const [key, param] of Object.entries(PERFORMANCE_PARAMS) as [
    keyof PerformanceFilters,
    string,
  ][]) {
    const value = get(param);
    if (value === undefined || value === '') continue;
    if (performanceQuery.safeParse({ [key]: value }).success) {
      Object.assign(filters, { [key]: value });
    }
  }
  return filters;
}

/** Today's P/L and its % (N296), coloured each by its own sign. */
export function todayTile(s: PerformanceSummaryDto): MetricTile {
  const money = formatSignedMoney(s.today.pnl);
  const pct = formatPct(s.today.pct, true);
  return {
    label: 'Today',
    value: `${money} / ${pct}`,
    parts: [
      { text: money, sign: s.today.pnl },
      { text: pct, sign: s.today.pct },
    ],
    detail: `NYSE session of ${formatDay(s.today.sessionDate)}`,
  };
}

export const ASSET_CLASS_LABELS: Record<string, string> = {
  stock: 'Stocks',
  etf: 'ETFs',
  option: 'Options',
  future: 'Futures',
  forex: 'Forex',
  crypto: 'Crypto',
};

/** The §10.2 headline numbers. */
export function performanceTiles(s: PerformanceSummaryDto): MetricTile[] {
  const t = s.trades;
  const tiles: MetricTile[] = [
    todayTile(s),
    {
      label: 'Net P/L',
      value: formatSignedMoney(s.pnl.net),
      sign: s.pnl.net,
      detail: `Gross ${formatSignedMoney(s.pnl.gross)}, fees ${formatMoney(s.pnl.fees)}`,
    },
    {
      label: 'Realized / unrealized',
      value: `${formatSignedMoney(s.pnl.realized)} / ${formatSignedMoney(s.pnl.unrealized)}`,
      parts: [
        { text: formatSignedMoney(s.pnl.realized), sign: s.pnl.realized },
        { text: formatSignedMoney(s.pnl.unrealized), sign: s.pnl.unrealized },
      ],
    },
  ];
  if (s.filtered) {
    tiles.push({
      label: 'Return on peak capital',
      value: formatPct(s.returnOnPeakCapitalPct, true),
      sign: s.returnOnPeakCapitalPct,
      detail: `Peak capital ${formatMoney(s.peakCapital)}`,
    });
  } else {
    const app = s.equity.end;
    const broker = s.equity.brokerEnd;
    if (app || broker) {
      const differs = app && broker && Math.abs(Number(broker) - Number(app)) > 1;
      tiles.push({
        label: 'Equity',
        // Where the broker reports equity, its figure is the one that counts (§10.2).
        value: formatMoney(broker ?? app ?? 0),
        detail: !broker
          ? "From the app's ledger"
          : differs
            ? `Broker's figure; the app works out ${formatMoney(app ?? 0)}`
            : 'The broker and the app agree',
      });
    }
    tiles.push(
      {
        label: 'Return',
        value: formatPct(s.equity.returnPct, true),
        sign: s.equity.returnPct,
        detail:
          s.equity.start && s.equity.end
            ? `Time-weighted; equity ${formatMoney(s.equity.start)} to ${formatMoney(s.equity.end)}`
            : 'Time-weighted',
      },
      {
        label: 'Max drawdown',
        value: formatPct(s.equity.maxDrawdownPct),
        // A drawdown is a loss, so it reads red once there is one.
        sign: s.equity.maxDrawdownPct === null ? null : -Number(s.equity.maxDrawdownPct),
        ...(s.shortHistory ? { detail: 'Fewer than 20 sessions' } : {}),
      },
    );
  }
  tiles.push(
    {
      label: 'Win rate',
      value: formatPct(t.winRatePct),
      detail: `${t.wins} won, ${t.losses} lost of ${t.closed} closed`,
    },
    {
      label: 'Average gain / loss',
      value: `${t.averageWin ? formatSignedMoney(t.averageWin) : '—'} / ${t.averageLoss ? formatSignedMoney(t.averageLoss) : '—'}`,
      parts: [
        { text: t.averageWin ? formatSignedMoney(t.averageWin) : '—', sign: t.averageWin },
        { text: t.averageLoss ? formatSignedMoney(t.averageLoss) : '—', sign: t.averageLoss },
      ],
    },
    { label: 'Profit factor', value: t.profitFactor ?? '—' },
    {
      label: 'Trades',
      value: String(t.count),
      detail: `${t.closed} closed, ${t.open} open`,
    },
    {
      label: 'Exposure',
      value: formatMoney(s.exposure.gross),
      ...(s.exposure.pctOfEquity
        ? { detail: `${formatPct(s.exposure.pctOfEquity)} of equity` }
        : {}),
    },
    {
      label: 'Turnover',
      value: formatMoney(s.turnover.traded),
      ...(s.turnover.pctOfEquity
        ? { detail: `${formatPct(s.turnover.pctOfEquity)} of average equity` }
        : {}),
    },
  );
  if (!s.filtered) {
    tiles.push({
      label: 'Sharpe ratio',
      value: s.equity.sharpe ?? '—',
      ...(s.equity.sharpe ? {} : { detail: 'Needs 20 sessions' }),
    });
  }
  return tiles;
}

/** One line for a holding the app and the broker disagree on. */
export function describePositionDifference(p: {
  symbol: string;
  app: string;
  broker: string;
}): string {
  const app = Number(p.app);
  const broker = Number(p.broker);
  if (app === 0) return `${p.symbol}: the broker holds ${p.broker}, all outside the app`;
  if (broker === 0) return `${p.symbol}: the app counts ${p.app}, the broker holds none`;
  const gap = broker - app;
  return `${p.symbol}: the app counts ${p.app}, the broker holds ${p.broker} (${gap > 0 ? `${gap} outside the app` : `${-gap} fewer at the broker`})`;
}

/**
 * The Asset class filter offers the classes this person has traded, read from
 * the instrument store, plus the one chosen now (v1.2 item 10).
 */
export function assetChoices(traded: readonly string[] | undefined, chosen: string | undefined) {
  const known = new Set<string>(PERFORMANCE_ASSET_CLASSES);
  const all = new Set([...(traded ?? []), ...(chosen ? [chosen] : [])]);
  return [...all].filter((c) => known.has(c)).sort();
}

export interface PerformanceLayout {
  /** The numbers checked first, in one strip: Today, Net P/L, return, equity. */
  headline: MetricTile[];
  /** The rest, as short label and value lists (N302). */
  groups: { title: 'Returns' | 'Risk' | 'Trading'; tiles: MetricTile[] }[];
}

/** Trade-cycle figures that mean nothing for a state machine (state-machine brief v1.4 §2.6). */
const MACHINE_NOT_APPLICABLE = new Set(['Win rate', 'Average gain / loss', 'Profit factor']);

const HEADLINE = ['Today', 'Net P/L', 'Return', 'Return on peak capital', 'Equity'];
const GROUPS: [PerformanceLayout['groups'][number]['title'], string[]][] = [
  ['Returns', ['Realized / unrealized', 'Average gain / loss', 'Profit factor']],
  ['Risk', ['Max drawdown', 'Sharpe ratio', 'Exposure']],
  ['Trading', ['Trades', 'Win rate', 'Turnover']],
];

/**
 * The headline figures laid out compactly (N302): a strip of the four checked
 * first, Today leading, then Returns / Risk / Trading lists. Same tiles as
 * `performanceTiles`; a tile the view lacks is simply left out.
 */
export function performanceLayout(
  s: PerformanceSummaryDto,
  /** A state machine's own view (§2.6): cycle figures read as not applicable. */
  machine = false,
): PerformanceLayout {
  const tiles = performanceTiles(s).map((t) =>
    machine && MACHINE_NOT_APPLICABLE.has(t.label)
      ? { label: t.label, value: 'Not applicable', detail: 'State machine: see States' }
      : t,
  );
  const byLabel = new Map(tiles.map((t) => [t.label, t]));
  const pick = (labels: string[]) =>
    labels.flatMap((l) => {
      const t = byLabel.get(l);
      return t ? [t] : [];
    });
  const placed = new Set([...HEADLINE, ...GROUPS.flatMap(([, ls]) => ls)]);
  // Anything new that has no place yet still shows, under Trading.
  const rest = tiles.filter((t) => !placed.has(t.label));
  const groups = GROUPS.map(([title, labels]) => ({
    title,
    tiles: [...pick(labels), ...(title === 'Trading' ? rest : [])],
  }));
  return { headline: pick(HEADLINE), groups: groups.filter((g) => g.tiles.length > 0) };
}
