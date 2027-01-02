import { compareWithMarket, marketHeadline, type MarketBar } from './against-market';
import { seriesKey, type LoadedData, type SeriesSpec } from './data';
import { simulate, type SimulationInput } from './engine';
import type { BacktestResult } from './results';
import { entryRemovals, type TraceRemoval } from './trace-diagnosis';

/**
 * Strategy Tune slice 1c, diagnosis item 2 (N998, ADR 0259): a traced group run is run again
 * once for each Entry comparison taken out, in the same job, untraced. Only whole-run figures
 * are kept: return, worst drawdown, trades, mean trade and its trades less SPY. The strategy
 * and its stored versions are not changed; these runs are not back tests of their own.
 */
export function traceRemovals(simulation: SimulationInput): TraceRemoval[] {
  // The headline reads all trades, so the version's date (which splits them) doesn't matter.
  const versionAt = simulation.inputs.to;
  const spy = spyBars(simulation);
  const figures = (r: BacktestResult) => {
    const closed = r.trades.filter((t) => t.status === 'closed' && t.returnPct !== null);
    const avg =
      closed.length === 0
        ? null
        : Math.round((closed.reduce((a, t) => a + Number(t.returnPct), 0) / closed.length) * 1e4) /
          1e4;
    const m = r.metrics;
    const vs = spy
      ? marketHeadline(
          compareWithMarket({
            trades: r.trades,
            fills: r.fills,
            initialCapital: Number(simulation.inputs.initialCapital),
            slippageBps: Number(simulation.inputs.slippageBps),
            commissionPerShare: Number(simulation.inputs.commissionPerShare),
            commissionMin: Number(simulation.inputs.commissionMin),
            netReturnPct: Number(m.netReturnPct),
            maxDrawdownPct: Number(m.maxDrawdownPct),
            averageExposurePct: Number(m.averageExposurePct),
            from: simulation.inputs.from,
            to: simulation.inputs.to,
            versionAt,
            options: false,
            nasdaq: false,
            bars: new Map([['SPY', spy]]),
          }),
        )
      : null;
    return {
      netReturnPct: Number(m.netReturnPct),
      maxDrawdownPct: Number(m.maxDrawdownPct),
      trades: closed.length,
      averageTradePct: avg,
      vsSpy: vs,
    };
  };
  return entryRemovals(simulation.definition).map((r) => {
    if (!r.definition)
      return {
        check: r.check,
        netReturnPct: 0,
        maxDrawdownPct: 0,
        trades: 0,
        averageTradePct: null,
        vsSpy: null,
        skipped: r.skipped ?? 'Not run',
      };
    // Without the run's progress hook: these runs come after its progress reached the end.
    const base: SimulationInput = { ...simulation };
    delete base.onProgress;
    const run = simulate({
      ...base,
      definition: r.definition,
      inputs: { ...simulation.inputs, trace: false },
    });
    return { check: r.check, ...figures(run) };
  });
}

/** SPY's bars as the run loaded them on its own interval; undefined where it loaded none. */
function spyBars(simulation: SimulationInput): MarketBar[] | undefined {
  const id = [...simulation.instruments].find(([, r]) => r.symbol === 'SPY')?.[0];
  if (!id) return undefined;
  const bars = (simulation.data as LoadedData).series.get(
    seriesKey({
      instrumentId: id,
      interval: simulation.inputs.interval as SeriesSpec['interval'],
      adjustment: simulation.inputs.adjustment,
      session: 'regular',
    }),
  );
  if (!bars || bars.length === 0) return undefined;
  return bars.map((b) => ({
    start: b.start,
    end: b.end,
    open: b.open.toNumber(),
    close: b.close.toNumber(),
  }));
}
