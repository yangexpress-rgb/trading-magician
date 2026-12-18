import { shownDecimal } from '@tm/domain';
import type { PositionLine } from '@tm/db';
import type { ProcessExit, TradeOrder } from '@tm/domain';

/**
 * Options execution clarity (brief v0.1 §3 Layers 1–2, N649): what a process
 * run holds, set first. Every figure here is stored or a sum of stored ones:
 * the opening order's filled net, the legs' prices as Execution › Positions
 * reads them (the valuation's mark, else the broker's last report; Yong
 * 2026-12-07: same marks, no new marking basis) and the max loss. Nothing
 * values a contract that has no price on either path.
 */

export interface HeldLeg {
  words: string;
  side: 'Short' | 'Long';
  quantity: string;
  /** Per share, from the run's own fills. */
  entryPrice: string | null;
  /** The latest stored mark, with its time; null when none is stored. */
  price: string | null;
  priceAt: string | null;
  /** The price is the broker's from its last position report (N513), as Execution › Positions shows it. */
  brokerPriced: boolean;
  /** The price is an old mark: neither current nor the broker's (N650). */
  priceStale: boolean;
  /** Signed market value and gain, as Execution › Positions shows them; null without a price. */
  marketValue: string | null;
  openPl: string | null;
}

export interface HeldSet {
  key: string;
  /** "Put credit spread", "Cash-secured put", "100 EEM shares". */
  structure: string;
  underlying: string;
  /** "58/55". */
  strikes: string;
  expiry: string | null;
  dte: number | null;
  /** Sets held (contracts of each leg, or shares). */
  quantity: string;
  /** The opening order's filled net per share and in dollars. */
  entry: { amount: string; kind: 'credit' | 'debit'; dollars: string; at: string | null } | null;
  /** Sum of the legs' market values, when every leg has a price. */
  currentValue: string | null;
  openPl: string | null;
  /** The set's value per share as a net price: what closing it would pay (debit) or bring in (credit). */
  closeNet: { amount: string; kind: 'credit' | 'debit' } | null;
  /** The newest of the legs' price times, and whether any came from the broker's report. */
  pricedAt: string | null;
  brokerPriced: boolean;
  /** Stored at pricing (the combo's or sold order's record), with the net it was worked out on. */
  maxLossAtPricing: { dollars: string; net: string | null } | null;
  /**
   * Yong's decision A (2026-12-07): a credit set's max loss after its fill,
   * (stored width − filled net credit) × multiplier × sets. Null without a stored width.
   */
  maxLossAfterFill: string | null;
  /** A credit set's most it can make is its credit. */
  maxProfit: string | null;
  legs: HeldLeg[];
  /** No leg has a stored price. */
  unpriced: boolean;
}

/**
 * A set's value as a net price per share: a negative value (a short set, a
 * liability) costs a debit to close; a positive one brings in a credit.
 */
function closeNetOf(
  value: string,
  multiplier: number,
  sets: number,
): { amount: string; kind: 'credit' | 'debit' } | null {
  const per = multiplier * sets;
  if (!per) return null;
  const cents = Math.round(Number(value) * 100);
  return {
    amount: (Math.abs(cents) / per / 100).toFixed(2),
    kind: cents < 0 ? 'debit' : 'credit',
  };
}

/** Calendar days from a New York date to an expiry date. */
export function daysTo(today: string, expiry: string): number {
  return Math.round(
    (Date.parse(`${expiry}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000,
  );
}

/** "Fri Jan 8, 2027". */
export function expiryText(expiry: string): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${expiry}T12:00:00Z`));
}

interface OpeningDetail {
  maxLoss: string | null;
  net: string | null;
  /** The set's width per share, as its net rule stored it at pricing. */
  width?: string | null | undefined;
}

/**
 * Held lines grouped by the order that opened them (no leg is ever a
 * top-level row), each group headed by its set's figures.
 */
export function heldSets(input: {
  lines: readonly PositionLine[];
  orders: readonly TradeOrder[];
  /** Contract symbol → the key of the order that opened it. */
  openedBy: ReadonlyMap<string, string>;
  /** Order key → its stored max loss at pricing and the net it was worked on. */
  pricing: ReadonlyMap<string, OpeningDetail>;
  today: string;
}): HeldSet[] {
  const groups = new Map<string, PositionLine[]>();
  for (const l of input.lines) {
    const key = l.option
      ? (input.openedBy.get(l.symbol) ?? `held:${l.symbol}`)
      : `shares:${l.symbol}`;
    const list = groups.get(key) ?? [];
    list.push(l);
    groups.set(key, list);
  }
  const orders = new Map(input.orders.map((o) => [o.key, o]));
  const out: HeldSet[] = [];
  for (const [key, lines] of groups) {
    const order = orders.get(key);
    const first = lines[0] as PositionLine;
    const legs: HeldLeg[] = lines
      .map((l) => ({
        words: l.words,
        side: (Number(l.quantity) < 0 ? 'Short' : 'Long') as HeldLeg['side'],
        quantity: String(Math.abs(Number(l.quantity))),
        entryPrice: l.averageCost,
        price: l.mark,
        priceAt: l.markAt,
        brokerPriced: l.brokerPriced,
        priceStale: l.markStale,
        marketValue: l.marketValue,
        openPl: l.unrealized,
      }))
      // Sold legs first, as the set reads ("58/55" for a put credit spread).
      .sort((a, b) => (a.side === b.side ? 0 : a.side === 'Short' ? -1 : 1));
    const marked = lines.every((l) => l.marketValue !== null);
    const sum = (f: (l: PositionLine) => string | null) =>
      // Cents, so the sum of stored two-place values is exact.
      (lines.reduce((s, l) => s + Math.round(Number(f(l) ?? 0) * 100), 0) / 100).toFixed(2);
    const strikes = lines
      .slice()
      .sort((a, b) => Number(a.quantity) - Number(b.quantity))
      .flatMap((l) => (l.option ? [l.option.strike] : []));
    const expiry = first.option?.expiry ?? null;
    const sets = lines.length > 1 ? (order?.sets ?? '1') : String(Math.abs(Number(first.quantity)));
    const entry =
      order?.filledNet && order.filledDollars
        ? {
            amount: order.filledNet.amount,
            kind: order.filledNet.kind,
            dollars: order.filledDollars,
            at: order.endedAt,
          }
        : null;
    const pricing = input.pricing.get(key);
    const multiplier = Number(first.multiplier) || 100;
    // Cents, so stored two-place figures stay exact.
    const afterFill =
      pricing?.width && entry?.kind === 'credit'
        ? (
            ((Math.round(Number(pricing.width) * 100) - Math.round(Number(entry.amount) * 100)) *
              multiplier *
              Number(sets)) /
            100
          ).toFixed(2)
        : null;
    out.push({
      key,
      structure: first.option
        ? lines.length > 1
          ? (order?.title ?? `${lines.length}-leg options set`)
          : `${Number(first.quantity) < 0 ? 'Sold' : 'Long'} ${first.option.right}`
        : `${Math.abs(Number(first.quantity))} ${first.symbol} shares`,
      underlying: first.option?.underlying ?? first.symbol,
      strikes: strikes.join('/'),
      expiry,
      dte: expiry ? daysTo(input.today, expiry) : null,
      quantity: sets,
      entry,
      currentValue: marked ? sum((l) => l.marketValue) : null,
      openPl: marked ? sum((l) => l.unrealized) : null,
      closeNet: marked
        ? closeNetOf(
            sum((l) => l.marketValue),
            multiplier,
            Number(sets),
          )
        : null,
      pricedAt: marked
        ? lines.reduce<string | null>(
            (at, l) => (l.markAt && (!at || l.markAt > at) ? l.markAt : at),
            null,
          )
        : null,
      brokerPriced: marked && lines.some((l) => l.brokerPriced),
      maxLossAtPricing: pricing?.maxLoss ? { dollars: pricing.maxLoss, net: pricing.net } : null,
      maxLossAfterFill: afterFill,
      maxProfit: entry?.kind === 'credit' ? Math.abs(Number(entry.dollars)).toFixed(2) : null,
      legs,
      unpriced: lines.every((l) => l.mark === null),
    });
  }
  return out;
}

/** A block exit in a few words for the summary's "Closes on". */
export function exitShortWords(e: ProcessExit): string {
  switch (e.kind) {
    case 'optionTarget':
      return `profit target ${shownDecimal(e.pct)}%`;
    case 'optionDte':
      return `time close ${e.days} ${e.days === 1 ? 'day' : 'days'} before expiry`;
    case 'optionRoll':
      return `roll ${e.days} ${e.days === 1 ? 'day' : 'days'} before expiry`;
    case 'optionStop':
      return `stop ${e.multiple}× credit`;
    case 'optionDelta':
      return `delta exit at ${e.delta}${e.scope === 'leg' ? ' (touched leg)' : ''}`;
    case 'optionPin':
      return `expiry-day close from ${e.time}${Number(e.bufferPct) > 0 ? ` (within ${shownDecimal(e.bufferPct)}%)` : ''}`;
  }
}

/** "Short 1 EEM 58/55 put credit spread, exp Fri Jan 8, 2027 (32 DTE)". */
export function setHeadline(s: HeldSet): string {
  if (!s.expiry) return s.structure;
  const lead =
    s.entry?.kind === 'debit' ? 'Long' : s.legs.every((l) => l.side === 'Long') ? 'Long' : 'Short';
  const name = s.structure.charAt(0).toLowerCase() + s.structure.slice(1);
  const what =
    s.legs.length > 1
      ? `${s.underlying} ${s.strikes} ${name}`
      : `${s.underlying} ${s.strikes} ${s.legs[0]?.words.includes('call') ? 'call' : 'put'}`;
  return `${lead} ${s.quantity} ${what}, exp ${expiryText(s.expiry)}${s.dte !== null ? ` (${s.dte} DTE)` : ''}`;
}
