import type { PerformanceTradeDto, PerformanceTradeLegDto } from '@tm/contracts';
import { formatMoney, formatPct } from '@/lib/backtest-text';

/**
 * Words for one live cycle record (cycle-records brief v0.2 §3.1): what was
 * traded, how it was entered and left, and for how long. Shared by the
 * strategy page's Trades, Execution › Cycles and Performance › Trades, which
 * all read the same cycle-trades computation.
 */

/** The instruments a cycle traded, in leg order, each once: "COIN" or "SPY / QQQ". */
export function assetText(t: Pick<PerformanceTradeDto, 'legs'>): string {
  return [...new Set(t.legs.map((l) => l.symbol))].join(' / ') || '—';
}

/**
 * "Buy 44 COIN at $111.88" (a long leg) or "Sell 1 SPY… at $15.33" (sold to
 * open). Without the price where the record's Entry price column carries it.
 */
export function entryText(l: PerformanceTradeLegDto, withPrice = true): string {
  const base = `${l.side === 'long' ? 'Buy' : 'Sell'} ${l.opened} ${l.symbol}`;
  return withPrice ? `${base} at ${formatMoney(l.averageOpen)}` : base;
}

/** "Sell 44 at $97.14", "Buy back 1 at $14.35"; null while none of the leg has closed. */
export function exitText(l: PerformanceTradeLegDto, withPrice = true): string | null {
  if (!l.averageClose || Number(l.closed) === 0) return null;
  const base = `${l.side === 'long' ? 'Sell' : 'Buy back'} ${l.closed}`;
  return withPrice ? `${base} at ${formatMoney(l.averageClose)}` : base;
}

/** One instrument on one side: the Entry/Exit price columns carry its price, so the text leaves it out. */
export function singleInstrument(t: Pick<PerformanceTradeDto, 'legs'>): boolean {
  return new Set(t.legs.map((l) => `${l.instrumentId}|${l.side}`)).size <= 1;
}

/** What the entry fills came to, all legs, before fees. */
export function totalCost(t: Pick<PerformanceTradeDto, 'legs'>): number {
  return t.legs.reduce((sum, l) => sum + Number(l.cost), 0);
}

/** What the closing fills came to; null when nothing has closed. */
export function totalProceeds(t: Pick<PerformanceTradeDto, 'legs'>): number | null {
  const closed = t.legs.filter((l) => l.proceeds !== null);
  return closed.length === 0 ? null : closed.reduce((sum, l) => sum + Number(l.proceeds), 0);
}

/** "1 trading day", "12 trading days" (NYSE days, counting the day it opened: N221). */
export function daysHeldText(days: number): string {
  return `${days.toLocaleString('en-US')} trading day${days === 1 ? '' : 's'}`;
}

/**
 * The record's status: Running while any lot it opened is held. N649: "Open"
 * is kept for working orders only (options execution clarity brief v0.1 §4).
 */
export function recordStatus(t: Pick<PerformanceTradeDto, 'closedAt'>): 'Running' | 'Closed' {
  return t.closedAt === null ? 'Running' : 'Closed';
}

/**
 * N649 (§4): what an entry or exit price is. An options set's net is a credit
 * when money came in and a debit when it went out; a stock price needs no kind.
 */
export function priceKind(
  t: Pick<PerformanceTradeDto, 'option'>,
  price: number | null,
): 'credit' | 'debit' | null {
  if (!t.option || price === null || price === 0) return null;
  return price > 0 ? 'credit' : 'debit';
}

/** How it ended in words; an open cycle has no ending yet. */
export function reasonText(t: Pick<PerformanceTradeDto, 'closedAt' | 'ending'>): string {
  if (t.closedAt === null) return '—';
  return t.ending?.label ?? 'Not recorded';
}

/** Sets a multi-leg cycle traded: the largest whole count every leg's quantity divides into. */
export function setsOf(qtys: number[]): number {
  const ints = qtys.map((q) => Math.round(q));
  if (ints.some((q, i) => q <= 0 || Math.abs(q - (qtys[i] ?? 0)) > 1e-9)) return 1;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  return ints.reduce((g, q) => gcd(g, q));
}

/**
 * A price as cash flow (Yong, 2026-12-04): money in positive, money out
 * negative. One instrument: the average fill per share. Several legs: the net
 * per set, a credit positive and a debit negative.
 */
function signedPrice(
  legs: PerformanceTradeLegDto[],
  pick: (l: PerformanceTradeLegDto) => { qty: number; price: number | null; inflow: boolean },
): number | null {
  const parts = legs.map(pick).filter((p) => p.qty > 0 && p.price !== null);
  if (parts.length === 0) return null;
  const instruments = new Set(
    legs.filter((l) => pick(l).qty > 0).map((l) => `${l.instrumentId}|${l.side}`),
  );
  if (instruments.size === 1) {
    // One instrument (perhaps in several legs): its quantity-weighted average.
    const qty = parts.reduce((s, p) => s + p.qty, 0);
    const value = parts.reduce((s, p) => s + p.qty * (p.price ?? 0), 0);
    const avg = value / qty;
    return parts[0]?.inflow ? avg : -avg;
  }
  const sets = setsOf(parts.map((p) => p.qty));
  return parts.reduce((s, p) => s + (p.inflow ? 1 : -1) * (p.price ?? 0) * (p.qty / sets), 0);
}

/** Entry price as cash flow: a buy negative, a sell positive (per share, or net per set). */
export function entryPrice(t: Pick<PerformanceTradeDto, 'legs'>): number | null {
  return signedPrice(t.legs, (l) => ({
    qty: Number(l.opened),
    price: Number(l.averageOpen),
    inflow: l.side === 'short',
  }));
}

/** Exit price as cash flow: a sell positive, a buy back negative; null while nothing has closed. */
export function exitPrice(t: Pick<PerformanceTradeDto, 'legs'>): number | null {
  return signedPrice(t.legs, (l) => ({
    qty: Number(l.closed),
    price: l.averageClose === null ? null : Number(l.averageClose),
    inflow: l.side === 'long',
  }));
}

/** "+15.33", "−111.88": a signed price, two places, with a true minus sign. */
export function signedPriceText(p: number | null): string {
  if (p === null) return '—';
  const abs = Math.abs(p).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${p > 0 ? '+' : p < 0 ? '−' : ''}${abs}`;
}

/**
 * An options record's return on honest bases (cycle-records brief v0.2 §4.2).
 * `returnPct` is net ÷ premium, so a credit trade's reads "of the credit kept"
 * and a debit trade's "of debit paid"; a credit trade also shows net ÷ max loss
 * (at order time), and a cash-secured put net ÷ the cash set aside. Empty for
 * a stock cycle or while nothing has been realised.
 */
export function optionReturnLines(
  t: Pick<PerformanceTradeDto, 'option' | 'net' | 'returnPct'>,
): { basis: string; extra: string[] } | null {
  const o = t.option;
  if (!o || t.returnPct === null || t.net === null) return null;
  if (o.kind === 'debit') return { basis: 'of debit paid', extra: [] };
  const net = Number(t.net);
  const extra: string[] = [];
  if (o.maxLoss !== null && Number(o.maxLoss) > 0)
    extra.push(
      `${formatPct(((net / Number(o.maxLoss)) * 100).toFixed(2), true)} of max loss (${formatMoney(o.maxLoss)})`,
    );
  if (o.cashSetAside !== null && Number(o.cashSetAside) > 0)
    extra.push(
      `${formatPct(((net / Number(o.cashSetAside)) * 100).toFixed(2), true)} of cash set aside (${formatMoney(o.cashSetAside)})`,
    );
  return { basis: 'of the credit kept', extra };
}

/** "Cash-secured put · 30 DTE": an options cycle's structure line (§4.1). */
export function structureText(o: NonNullable<PerformanceTradeDto['option']>): string {
  return o.dteAtEntry === null ? o.structure : `${o.structure} · ${o.dteAtEntry} DTE`;
}

/**
 * The record's Entry and Exit cells (Yong, 2026-12-04): just the quantity,
 * since the signed price says buy or sell. One instrument: its shares or
 * contracts; several legs: the sets traded. Exit is null until something closed.
 */
export function entryQuantityText(t: Pick<PerformanceTradeDto, 'legs'>): string {
  return quantityText(t, (l) => Number(l.opened));
}

export function exitQuantityText(t: Pick<PerformanceTradeDto, 'legs'>): string | null {
  return t.legs.some((l) => Number(l.closed) > 0) ? quantityText(t, (l) => Number(l.closed)) : null;
}

function quantityText(
  t: Pick<PerformanceTradeDto, 'legs'>,
  qty: (l: PerformanceTradeLegDto) => number,
): string {
  const qs = t.legs.map(qty).filter((q) => q > 0);
  if (singleInstrument(t)) return qs.reduce((s, q) => s + q, 0).toLocaleString('en-US');
  const sets = setsOf(qs);
  return `${sets.toLocaleString('en-US')} ${sets === 1 ? 'set' : 'sets'}`;
}

/** How a Wheel campaign ended (cycle-records brief v0.2 §4.4). */
export const CAMPAIGN_END = {
  called_away: 'Shares called away',
  shares_sold: 'Shares sold',
  put_expired: 'Put expired, no shares held',
  put_bought_back: 'Put bought back, no shares held',
  closed: 'Closed, nothing held',
} as const;
