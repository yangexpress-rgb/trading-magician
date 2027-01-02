import {
  compareWithMarket,
  marketSymbols,
  marketTrades,
  onNasdaq,
  type MarketBar,
  type StoredMarketComparison,
} from '@tm/backtest';
import {
  claimMarketComparison,
  failTriesOf,
  instrumentsBySymbol,
  loadMarketComparisonWork,
  researchTx,
  saveMarketComparison,
  scoreTriesOf,
  withTenant,
  type Database,
  type MarketComparisonWork,
  type ResearchStore,
} from '@tm/db';
import type { HistoricalDataProvider } from '@tm/domain';
import type { Logger } from 'pino';
import { setupRuns } from './setup-runs';

/**
 * Sets each completed back test against the market (N883, ADR 0224): SPY over the trades' own
 * days, whether those days were good ones, and SPY held over the whole window. It runs after the
 * run, here on Railway for runs of the Mac Studio too, so both runners' results stay as they
 * were and one code path makes the figures. The bars come through the member's own feed, on the
 * run's interval and adjustment.
 */

export interface MarketComparisonOptions {
  db: Database;
  research?: ResearchStore;
  provider: (userId: string) => HistoricalDataProvider;
  logger: Pick<Logger, 'info' | 'warn'>;
}

/** Computes one due run's comparison; false when none is due. */
export async function runMarketComparison(options: MarketComparisonOptions): Promise<boolean> {
  const claim = await claimMarketComparison(options.db);
  if (!claim) return false;
  const { runId, userId } = claim;
  const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(options.db, { userId }, fn);
  try {
    const started = Date.now();
    const research = options.research?.separate
      ? researchTx(options.research, { userId })
      : undefined;
    const work = await inTenant((tx) => loadMarketComparisonWork(tx, runId, research));
    if (!work) return true;
    const symbolIds = await inTenant((tx) => instrumentsBySymbol(tx, ['SPY', 'QQQ']));
    const comparison = await compareRun(work, options.provider(userId), symbolIds);
    await inTenant((tx) => saveMarketComparison(tx, runId, comparison));
    options.logger.info({ runId, ms: Date.now() - started }, 'back test set against the market');
    // N1006 (ADR 0267): a "What if" is scored once both of its runs are set against the market.
    const spyId = symbolIds.get('SPY');
    if (spyId) {
      const provider = options.provider(userId);
      try {
        const scored = await inTenant((tx) =>
          scoreTriesOf(
            tx,
            runId,
            async (from, to) => spyBars(provider, spyId, work.inputs, from, to),
            research,
          ),
        );
        if (scored.length > 0)
          options.logger.info({ runId, tries: scored }, 'what-if tries scored');
      } catch (error) {
        const e = error as { name?: string; message?: string };
        options.logger.warn(
          { runId, err: { name: e.name, message: e.message } },
          'what-if try not scored',
        );
        await inTenant((tx) =>
          failTriesOf(tx, runId, `The try could not be scored: ${e.message ?? 'unknown error'}`),
        ).catch(() => undefined);
      }
    }
  } catch (error) {
    // The claim lapses in ten minutes and the run is tried again; the page says "not computed".
    const e = error as { name?: string; message?: string };
    options.logger.warn(
      { runId, err: { name: e.name, message: e.message } },
      'back test not set against the market',
    );
  }
  return true;
}

/** SPY's bars over a window, on the run's own interval and adjustment. */
async function spyBars(
  provider: HistoricalDataProvider,
  instrumentId: string,
  inputs: MarketComparisonWork['inputs'],
  from: string,
  to: string,
): Promise<MarketBar[]> {
  const series = await provider.getBars({
    instrumentId,
    symbol: 'SPY',
    assetClass: 'etf',
    interval: inputs.interval,
    from,
    to,
    adjustment: inputs.adjustment,
    session: 'regular',
  });
  return series.bars.map((b) => ({
    start: b.start,
    end: b.end,
    open: b.open.toNumber(),
    close: b.close.toNumber(),
  }));
}

/** The comparison of one run, with its bars read from `provider`. */
export async function compareRun(
  work: MarketComparisonWork,
  provider: HistoricalDataProvider,
  symbolIds: ReadonlyMap<string, string>,
): Promise<StoredMarketComparison> {
  const { inputs, metrics } = work;
  const trades = work.options ? [] : marketTrades(work.trades, work.fills);
  const nasdaq =
    work.nasdaqMembers || onNasdaq(trades.flatMap((t) => (t.symbol ? [t.symbol] : [])));
  const { indexes, own } = marketSymbols({ trades, nasdaq });
  const ids = new Map([
    ...work.fills.map((f) => [f.symbol, f.instrumentId] as const),
    ...symbolIds,
  ]);
  const bars = new Map<string, MarketBar[]>();
  // N995: QQQ is always read too, for QQQ held over the window beside SPY (Mass Test sets).
  for (const symbol of new Set([...indexes, 'QQQ', ...own])) {
    const instrumentId = ids.get(symbol);
    if (!instrumentId) continue;
    const series = await provider.getBars({
      instrumentId,
      symbol,
      assetClass: 'etf',
      interval: inputs.interval,
      from: inputs.from,
      to: inputs.to,
      adjustment: inputs.adjustment,
      session: 'regular',
    });
    bars.set(
      symbol,
      series.bars.map((b) => ({
        start: b.start,
        end: b.end,
        open: b.open.toNumber(),
        close: b.close.toNumber(),
      })),
    );
  }
  return compareWithMarket({
    trades: work.trades,
    fills: work.fills,
    initialCapital: Number(inputs.initialCapital),
    slippageBps: Number(inputs.slippageBps),
    commissionPerShare: Number(inputs.commissionPerShare),
    commissionMin: Number(inputs.commissionMin),
    netReturnPct: Number(metrics.netReturnPct),
    maxDrawdownPct: Number(metrics.maxDrawdownPct),
    averageExposurePct: Number(metrics.averageExposurePct),
    from: inputs.from,
    to: inputs.to,
    versionAt: work.versionAt.toISOString(),
    options: work.options,
    nasdaq,
    bars,
  });
}

export interface MarketComparisonLoop {
  stop: () => Promise<void>;
}

/** Works through the due runs one at a time, looking again every `pollMs`. */
export function startMarketComparisonLoop(
  options: MarketComparisonOptions & { pollMs?: number },
): MarketComparisonLoop {
  let running = true;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      const worked = await setupRuns
        .time('railway.market-comparison', () => runMarketComparison(options))
        .catch((error: unknown) => {
          const e = error as { name?: string; message?: string };
          options.logger.warn(
            { err: { name: e.name, message: e.message } },
            'market comparison queue unavailable',
          );
          return false;
        });
      if (!worked && running)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.pollMs ?? 5_000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
    }
  })();
  return {
    stop: async () => {
      running = false;
      wake?.();
      await done;
    },
  };
}
