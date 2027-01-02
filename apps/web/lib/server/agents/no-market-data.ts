import {
  marketHeadline,
  type BacktestMetrics,
  type StoredMarketComparison,
  type WhatIfPart,
} from '@tm/backtest';
import type { BacktestRunSummaryDto, StrategyTryDto } from '@tm/contracts';

/**
 * N964 (ADR 0246, Yong 2026-12-30): what AI tools may read of results built from Alpaca's
 * market data. Every price in the app comes from Alpaca (stock bars and quotes, option bars,
 * the Mac Studio's store), and paper fills are priced at its quotes. So the agent tools, which
 * Ask AI and the MCP connection share, return no price and nothing a price can be read back
 * from: no bars, quotes, marks, fill, average or limit prices, indicator readings, equity
 * curves, dollar amounts or per-trade figures, and nothing of what the person holds. A back
 * test keeps whole-run percentages and counts only.
 *
 * These are allow-lists: a field added to a result later stays out until it is named here.
 */

/** One line an agent can pass on when asked for something left out. */
export const WITHHELD =
  'Prices, positions, orders, fills and amounts come from Alpaca market data, which is not shared with AI tools. The app shows them.';

/** A back test's whole-run figures: percentages and counts, no dollars. */
export function agentMetrics(m: BacktestMetrics | null | undefined) {
  if (!m) return null;
  return {
    netReturnPct: m.netReturnPct,
    grossReturnPct: m.grossReturnPct,
    maxDrawdownPct: m.maxDrawdownPct,
    winRatePct: m.winRatePct,
    averageExposurePct: m.averageExposurePct,
    cycles: m.cycles,
    closedCycles: m.closedCycles,
    orders: m.orders,
    fills: m.fills,
    perTrade: m.perTrade
      ? {
          trades: m.perTrade.trades,
          averageReturnPct: m.perTrade.averageReturnPct,
          medianHoldDays: m.perTrade.medianHoldDays,
        }
      : null,
  };
}

/**
 * The run against SPY as one difference in %, its t value grouped by entry month (a ratio, not
 * a price: N982) and the trades it counts; null when none.
 */
export function agentVsSpy(c: StoredMarketComparison | null | undefined) {
  const h = marketHeadline(c ?? null);
  return h ? { differencePct: h.differencePct, t: h.t, trades: h.trades } : null;
}

/** A back test run as agents read it: status, inputs, where it ran, whole-run figures. */
export function agentRun(r: BacktestRunSummaryDto) {
  return {
    id: r.id,
    strategyId: r.strategyId,
    versionId: r.versionId,
    versionNo: r.versionNo,
    definitionHash: r.definitionHash,
    status: r.status,
    inputs: r.inputs,
    dataSource: r.dataSource,
    dataEra: r.dataEra,
    dataVersionCount: r.dataVersionCount,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    queuePosition: r.queuePosition,
    progress: r.progress && {
      stage: r.progress.stage,
      done: r.progress.done,
      total: r.progress.total,
    },
    waitingFor: r.waitingFor,
    outcome: r.outcome && {
      outcome: r.outcome.outcome,
      flags: r.outcome.flags,
      reason: r.outcome.reason,
    },
    failure: r.failure,
    ranOn: r.ranOn,
    ranCommit: r.ranCommit,
    runnerCommit: r.runnerCommit,
    claimedUnder: r.claimedUnder,
    storeVersion: r.storeVersion,
    dataThrough: r.dataThrough,
    runNote: r.runNote,
    provenance: r.provenance,
    supersededBy: r.supersededBy,
    metrics: agentMetrics(r.metrics),
    vsSpy: agentVsSpy(r.vsMarket),
  };
}

type AgentFigures = {
  trades: number;
  averageReturnPct: number | null;
  vsSpyPct: number | null;
  vsSpyT: number | null;
  netReturnPct: number;
  maxDrawdownPct: number | null;
};
const agentFigures = (f: AgentFigures) => ({
  trades: f.trades,
  averageReturnPct: f.averageReturnPct,
  vsSpyPct: f.vsSpyPct,
  vsSpyT: f.vsSpyT,
  netReturnPct: f.netReturnPct,
  maxDrawdownPct: f.maxDrawdownPct,
});

/**
 * N1006 (ADR 0267): a "What if" try as agents read it: the change, the verdict in words, and
 * whole-span percentages and counts over the scored years (with and without 2020). Year by year
 * only trades and the difference against SPY, never a year's return or drawdown (no curve).
 */
export function agentTry(x: StrategyTryDto) {
  const s = x.score;
  const part = (p: WhatIfPart) => ({
    current: agentFigures(p.base),
    copy: agentFigures(p.candidate),
    copyLessCurrent: {
      months: p.difference.months,
      differencePct: p.difference.differencePct,
      t: p.difference.t,
      detectablePct: p.difference.detectablePct,
    },
  });
  return {
    id: x.id,
    kind: x.kind,
    purpose: x.purpose,
    counted: x.counted,
    change: x.change,
    status: x.status,
    years: x.years,
    outcome: x.outcome,
    current: x.baseNumber ?? x.baseStrategyId,
    copy: x.candidateNumber ?? x.candidateStrategyId,
    baseRunId: x.baseRunId,
    candidateRunId: x.candidateRunId,
    failure: x.failure,
    createdAt: x.createdAt,
    score: s
      ? {
          verdict: s.verdict,
          sentence: s.sentence,
          reasons: s.reasons,
          window: { from: s.from, to: s.to, scoredFrom: s.scoredFrom, scoredTo: s.scoredTo },
          scored: part(s.scored),
          without2020: part(s.without2020),
          edgePct: s.edgePct,
          floorOk: s.floorOk,
          years: s.years.map((y) => ({
            year: y.year,
            scored: y.scored,
            currentTrades: y.base.trades,
            currentVsSpyPct: y.base.vsSpyPct,
            copyTrades: y.candidate.trades,
            copyVsSpyPct: y.candidate.vsSpyPct,
          })),
        }
      : null,
  };
}
