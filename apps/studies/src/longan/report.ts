import type { BacktestResult, BacktestTrade } from '@tm/backtest';
import { nyDate, type Bar } from '@tm/domain';
import type { DraftRun } from './engine';
import type { ShadowTrade } from './signals';

/**
 * What a run shows: the whole-run figures, the method's trades (a stock's copies taken on one day
 * are one trade), R per trade, and how the engine's trades agree with the stocks' own (shadow)
 * trades.
 */

export interface RealTrade {
  member: string;
  symbol: string;
  entryDay: string;
  exitDay: string | null;
  quantity: number;
  entryPrice: number;
  netPnl: number;
  /** Net P&L over the risk at entry: quantity × (entry − initial stop). Null without a shadow trade. */
  r: number | null;
  open: boolean;
}

export interface Agreement {
  /** Engine cycles that match a shadow trade's entry day and every exit day. */
  matched: number;
  /** Engine cycles with no shadow trade that day, or whose exits differ: listed. */
  differ: string[];
  /** Shadow trades in the window the engine did not take (no room, not in the pool that day). */
  notTaken: number;
  shadowTrades: number;
  /** Taken entries whose buy stop triggered more than 5% above the session's open (a 5% collar cancels these). */
  collarCancels: number;
}

export interface RunFigures {
  netReturnPct: number;
  maxDrawdownPct: number;
  closedCycles: number;
  trades: number;
  closedTrades: number;
  winRatePct: number | null;
  avgTradePnl: number | null;
  avgTradePct: number | null;
  avgR: number | null;
  totalR: number;
  zeroQuantity: number;
  warnings: Record<string, number>;
}

const dayOf = (t: string | null) => (t ? nyDate(t) : null);
const n = (x: string | null | undefined) => (x == null ? 0 : Number(x));

function entryLeg(t: BacktestTrade) {
  return t.legs.find((l) => l.phase === 'entry' && Number(l.quantity) > 0);
}

/** The method's trades: engine cycles grouped by stock and entry day. */
export function realTrades(run: DraftRun, symbolOf: (member: string) => string): RealTrade[] {
  const groups = new Map<string, BacktestTrade[]>();
  for (const t of run.result.trades) {
    if (t.status === 'aborted' || !t.entryTime) continue;
    const leg = entryLeg(t);
    if (!leg) continue;
    const member = run.copies.get(leg.instrumentId)?.member ?? leg.instrumentId;
    const key = `${member}|${dayOf(t.entryTime)}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const out: RealTrade[] = [];
  for (const [key, ts] of groups) {
    const [member, entryDay] = key.split('|') as [string, string];
    let qty = 0;
    let cost = 0;
    for (const t of ts) {
      const leg = entryLeg(t);
      const q = n(leg?.quantity);
      qty += q;
      cost += q * n(leg?.averagePrice);
    }
    const entryPrice = qty > 0 ? cost / qty : 0;
    const netPnl = ts.reduce((s, t) => s + n(t.netPnl), 0);
    const open = ts.some((t) => t.status === 'open');
    const exits = ts
      .map((t) => dayOf(t.exitTime))
      .filter((d): d is string => d !== null)
      .sort();
    const shadow = (run.shadow.get(member) ?? []).find(
      (x) => run.bars.get(member)?.[x.entryIndex]?.day === entryDay,
    );
    const risk = shadow ? qty * (entryPrice - shadow.initialStop) : 0;
    out.push({
      member,
      symbol: symbolOf(member),
      entryDay,
      exitDay: open ? null : (exits.at(-1) ?? null),
      quantity: qty,
      entryPrice,
      netPnl,
      r: shadow && risk > 0 && !open ? netPnl / risk : null,
      open,
    });
  }
  return out.sort(
    (a, b) => a.entryDay.localeCompare(b.entryDay) || a.symbol.localeCompare(b.symbol),
  );
}

/** The shadow exit one copy leaves on: b and c never on the first target; a and a lone copy on the first exit. */
function exitFor(trade: ShadowTrade, tag: string) {
  return tag === 'b' || tag === 'c'
    ? trade.exits.find((p) => p.reason !== 'target')
    : trade.exits[0];
}

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 6e-4);

export function agreement(run: DraftRun): Agreement {
  const out: Agreement = { matched: 0, differ: [], notTaken: 0, shadowTrades: 0, collarCancels: 0 };
  const taken = new Set<string>();
  const lastDay = dayOf(run.result.equity.at(-1)?.time ?? null) ?? '';
  for (const t of run.result.trades) {
    if (t.status === 'aborted' || !t.entryTime) continue;
    const leg = entryLeg(t);
    if (!leg) continue;
    const copy = run.copies.get(leg.instrumentId);
    if (!copy) continue;
    const bars = run.bars.get(copy.member) ?? [];
    const entryDay = dayOf(t.entryTime);
    const shadow = (run.shadow.get(copy.member) ?? []).find(
      (x) => bars[x.entryIndex]?.day === entryDay,
    );
    const name = `${leg.symbol} ${entryDay}`;
    if (!shadow) {
      out.differ.push(`${name}: no shadow trade enters that day`);
      continue;
    }
    taken.add(`${copy.member}|${shadow.entryIndex}`);
    // The engine's fill less its slippage: 5 bps against the order.
    const entry = n(leg.averagePrice) / 1.0005;
    if (!close(entry, shadow.entryPrice)) {
      out.differ.push(`${name}: entry price differs from the shadow trade's`);
      continue;
    }
    if (t.status === 'open') {
      const part = exitFor(shadow, copy.tag);
      if (part && (bars[part.index]?.day ?? '') <= lastDay)
        out.differ.push(`${name}: still open, the shadow left ${bars[part.index]?.day}`);
      else out.matched += 1;
      continue;
    }
    const part = exitFor(shadow, copy.tag);
    const exitLeg = t.legs.find((l) => l.phase === 'exit' && Number(l.quantity) > 0);
    const exitDay = dayOf(t.exitTime);
    if (!part || !exitLeg) {
      out.differ.push(`${name}: the shadow trade has not left, the engine left ${exitDay}`);
      continue;
    }
    // A limit (the first target) fills with no slippage; a stop pays 5 bps.
    const exit = n(exitLeg.averagePrice) / (part.reason === 'target' ? 1 : 1 - 0.0005);
    if (bars[part.index]?.day !== exitDay || !close(exit, part.price)) {
      out.differ.push(
        `${name}: exit ${exitDay} vs the shadow's ${bars[part.index]?.day} (${part.reason})${close(exit, part.price) ? '' : ', price differs'}`,
      );
      continue;
    }
    out.matched += 1;
  }
  for (const [member, trades] of run.shadow) {
    const bars = run.bars.get(member) ?? [];
    for (const t of trades) {
      out.shadowTrades += 1;
      if (!taken.has(`${member}|${t.entryIndex}`)) {
        out.notTaken += 1;
        continue;
      }
      const open = bars[t.entryIndex]?.open ?? 0;
      if (open > 0 && t.entryPrice / open - 1 > 0.05) out.collarCancels += 1;
    }
  }
  return out;
}

export function figures(result: BacktestResult, trades: readonly RealTrade[]): RunFigures {
  const closed = trades.filter((t) => !t.open);
  const wins = closed.filter((t) => t.netPnl > 0).length;
  const rs = closed.map((t) => t.r).filter((r): r is number => r !== null);
  const pct = closed.map((t) => t.netPnl / (t.quantity * t.entryPrice));
  const warnings: Record<string, number> = {};
  for (const w of result.warnings) warnings[w.code] = w.count ?? 1;
  return {
    netReturnPct: Number(result.metrics.netReturnPct),
    maxDrawdownPct: Number(result.metrics.maxDrawdownPct),
    closedCycles: result.metrics.closedCycles,
    trades: trades.length,
    closedTrades: closed.length,
    winRatePct: closed.length ? (100 * wins) / closed.length : null,
    avgTradePnl: closed.length ? closed.reduce((s, t) => s + t.netPnl, 0) / closed.length : null,
    avgTradePct: pct.length ? (100 * pct.reduce((s, x) => s + x, 0)) / pct.length : null,
    avgR: rs.length ? rs.reduce((s, x) => s + x, 0) / rs.length : null,
    totalR: rs.reduce((s, x) => s + x, 0),
    zeroQuantity: warnings.zero_quantity ?? 0,
    warnings,
  };
}

/** SPY held over a window: from the last close before `from` to the last close on or before `to`. */
export function spyWindow(spy: readonly Bar[], from: string, to: string) {
  const before = spy.filter((b) => nyDate(b.start) < from).at(-1);
  const inside = spy.filter((b) => nyDate(b.start) >= from && nyDate(b.start) <= to);
  if (!before || inside.length === 0) throw new Error(`SPY has no bars around ${from}`);
  const closes = [before, ...inside].map((b) => b.close.toNumber());
  let peak = closes[0] as number;
  let dd = 0;
  for (const c of closes) {
    peak = Math.max(peak, c);
    dd = Math.max(dd, (peak - c) / peak);
  }
  return {
    returnPct: 100 * ((closes.at(-1) as number) / (closes[0] as number) - 1),
    maxDrawdownPct: 100 * dd,
  };
}

export const chain = (pcts: readonly number[]) =>
  100 * (pcts.reduce((p, x) => p * (1 + x / 100), 1) - 1);

/** T2 (tolerances.json): equity 1% relative, drawdown 1 point, trades 2% or 1. */
export function withinT2(
  got: { netReturnPct: number; maxDrawdownPct: number; trades: number },
  want: { netReturnPct: number; maxDrawdownPct: number; trades: number },
) {
  const eqGot = 1 + got.netReturnPct / 100;
  const eqWant = 1 + want.netReturnPct / 100;
  const equity = Math.abs(eqGot - eqWant) / eqWant <= 0.01;
  const drawdown = Math.abs(got.maxDrawdownPct - want.maxDrawdownPct) <= 1;
  const tradesOff = Math.abs(got.trades - want.trades);
  const trades = tradesOff <= Math.max(1, Math.round(0.02 * want.trades));
  return { equity, drawdown, trades, pass: equity && drawdown && trades };
}
