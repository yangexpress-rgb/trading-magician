import Decimal from 'decimal.js';
import type { OptionOrderDetail } from './intent';

/**
 * The options cycle record, the "trade story" (cycle-records brief v0.2
 * §§4.1–4.3): what an options cycle traded, in plain words, and what it was
 * worth at the moments that matter, from stored data only. Fills give the
 * credit or debit; the opening order's record gives max loss "at order time"
 * and, for orders priced since §4.3 shipped, the underlying's price and IV
 * percentile. Nothing is estimated: a value with no source is null and the
 * record says Not recorded.
 */

export type OptionRightWord = 'call' | 'put';

/** One option leg of a cycle as the ledger groups it, with its contract's terms. */
export interface StoryLeg {
  right: OptionRightWord;
  strike: string;
  /** YYYY-MM-DD. */
  expiry: string;
  side: 'long' | 'short';
  opened: string;
  closed: string;
  averageOpen: string;
  averageClose: string | null;
  multiplier: string;
}

export interface OptionStoryEvidence {
  /** The cycle's option legs; stock legs (a covered call's shares) are left out. */
  legs: readonly StoryLeg[];
  /** The New York date of the cycle's first entry fill. */
  openedOn: string;
  /** Opening orders (a combo counts once): more than one means several sales in one cycle. */
  opens: number;
  /** The first opening order's record, as the worker stored it at pricing time. */
  entryDetail: Partial<
    Pick<OptionOrderDetail, 'underlying' | 'sold' | 'combo' | 'underlyingPrice' | 'ivPercentile'>
  > | null;
  /** The last closing order's record, for the underlying's price at exit. */
  exitDetail: Pick<OptionOrderDetail, 'underlyingPrice'> | null;
}

export interface OptionStory {
  /** The underlying's symbol, from the opening order's record; null when not recorded. */
  underlying: string | null;
  /** "Cash-secured put", "Put credit spread", "Iron condor", "Long call"… */
  structure: string;
  /** Days from the first entry fill's date to the nearest expiry (calendar days); null over several sales. */
  dteAtEntry: number | null;
  /** Money in at entry (a credit) or out (a debit). */
  kind: 'credit' | 'debit';
  /** Entry cash flow from the fills, all contracts: positive a credit, negative a debit. */
  entryNet: string;
  /** Exit cash flow from the closing fills; null until something closed. */
  exitNet: string | null;
  /**
   * The most the position could lose. A credit trade's comes from the
   * opening order's record ("at order time", worked out on the limit); a
   * debit trade's is the debit paid. Null when not recorded.
   */
  maxLoss: string | null;
  maxLossBasis: 'order_time' | 'debit_paid' | null;
  /** A cash-secured put's cash set aside, from the opening order's record. */
  cashSetAside: string | null;
  underlyingAtEntry: { price: string; at: string; source: string } | null;
  underlyingAtExit: { price: string; at: string; source: string } | null;
  /** The underlying's move from entry to exit order, in percent; null unless both are recorded. */
  underlyingMovePct: string | null;
  ivPercentileAtEntry: { value: string; asOf: string } | null;
}

/** Calendar days from one YYYY-MM-DD date to another. */
function daysBetween(from: string, to: string): number {
  const ms = Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`);
  return Math.round(ms / 86_400_000);
}

const rightWord = (r: OptionRightWord) => (r === 'call' ? 'Call' : 'Put');

/**
 * The structure in plain words (§4.1): a sold single by its stored kind,
 * otherwise from the legs' rights, strikes, sides and expiries, with credit
 * or debit from the entry fills. Anything unusual is named by its leg count.
 */
export function optionStructure(
  legs: readonly Pick<StoryLeg, 'right' | 'strike' | 'expiry' | 'side' | 'opened'>[],
  opts: {
    credit: boolean;
    soldKind?: 'covered_call' | 'cash_secured_put' | undefined;
    opens?: number | undefined;
  },
): string {
  if ((opts.opens ?? 1) > 1) return `${opts.opens} option trades`;
  if (legs.length === 0) return 'Options';
  const [l] = legs;
  if (legs.length === 1 && l) {
    if (l.side === 'short') {
      if (opts.soldKind === 'cash_secured_put') return 'Cash-secured put';
      if (opts.soldKind === 'covered_call') return 'Covered call';
      return `Sold ${l.right}`;
    }
    return `Long ${l.right}`;
  }
  const expiries = new Set(legs.map((l) => l.expiry));
  const strikes = (ls: typeof legs) => ls.map((l) => new Decimal(l.strike));
  const calls = legs.filter((l) => l.right === 'call');
  const puts = legs.filter((l) => l.right === 'put');
  const sameQty = new Set(legs.map((l) => new Decimal(l.opened).toString())).size === 1;
  const longs = legs.filter((l) => l.side === 'long');
  const shorts = legs.filter((l) => l.side === 'short');

  if (legs.length === 2 && sameQty) {
    const [a, b] = legs as [(typeof legs)[number], (typeof legs)[number]];
    if (a.right === b.right && a.side !== b.side) {
      if (expiries.size > 1) return `${rightWord(a.right)} calendar spread`;
      return `${rightWord(a.right)} ${opts.credit ? 'credit' : 'debit'} spread`;
    }
    if (a.right !== b.right && a.side === b.side && expiries.size === 1) {
      const [k1, k2] = strikes(legs);
      const name = k1 && k2 && k1.eq(k2) ? 'straddle' : 'strangle';
      return `${a.side === 'short' ? 'Short' : 'Long'} ${name}`;
    }
  }
  if (
    legs.length === 4 &&
    sameQty &&
    expiries.size === 1 &&
    calls.length === 2 &&
    puts.length === 2 &&
    longs.length === 2 &&
    shorts.length === 2 &&
    calls.some((l) => l.side === 'short') &&
    puts.some((l) => l.side === 'short')
  ) {
    const strikeOf = (ls: typeof legs, side: StoryLeg['side']) =>
      new Decimal(ls.find((x) => x.side === side)?.strike ?? 0);
    const shortCall = strikeOf(calls, 'short');
    const shortPut = strikeOf(puts, 'short');
    const longCall = strikeOf(calls, 'long');
    const longPut = strikeOf(puts, 'long');
    if (longPut.lt(shortPut) && shortPut.lte(shortCall) && shortCall.lt(longCall))
      return shortPut.eq(shortCall) ? 'Iron butterfly' : 'Iron condor';
  }
  if (legs.length === 3 && expiries.size === 1 && (calls.length === 3 || puts.length === 3)) {
    const [lo, mid, hi] = [...legs].sort((x, y) => new Decimal(x.strike).cmp(y.strike));
    if (lo?.side === 'long' && mid?.side === 'short' && hi?.side === 'long')
      return `${rightWord(lo.right)} butterfly`;
  }
  return `${legs.length}-leg options set`;
}

/** The trade story of one options cycle, from its legs and its orders' stored records. */
export function optionStory(e: OptionStoryEvidence): OptionStory | null {
  if (e.legs.length === 0) return null;
  const flow = (l: StoryLeg, price: string, qty: string, inflow: boolean) =>
    new Decimal(price)
      .times(qty)
      .times(l.multiplier)
      .times(inflow ? 1 : -1);
  const entryNet = e.legs.reduce(
    (s, l) => s.plus(flow(l, l.averageOpen, l.opened, l.side === 'short')),
    new Decimal(0),
  );
  const closed = e.legs.filter((l) => l.averageClose !== null && !new Decimal(l.closed).isZero());
  const exitNet =
    closed.length === 0
      ? null
      : closed.reduce(
          (s, l) => s.plus(flow(l, l.averageClose ?? '0', l.closed, l.side === 'long')),
          new Decimal(0),
        );
  const credit = entryNet.gt(0);
  const single = e.opens <= 1;
  const sold = single ? e.entryDetail?.sold : undefined;
  const stored = sold?.maxLoss ?? (single ? e.entryDetail?.combo?.maxLoss : undefined);
  const maxLoss = credit
    ? stored !== undefined
      ? { value: new Decimal(stored), basis: 'order_time' as const }
      : null
    : single
      ? { value: entryNet.negated(), basis: 'debit_paid' as const }
      : null;
  const nearest = [...e.legs.map((l) => l.expiry)].sort()[0] ?? e.openedOn;
  const atEntry = e.entryDetail?.underlyingPrice ?? null;
  const atExit = exitNet === null ? null : (e.exitDetail?.underlyingPrice ?? null);
  const move =
    atEntry && atExit && new Decimal(atEntry.price).gt(0)
      ? new Decimal(atExit.price).div(atEntry.price).minus(1).times(100).toFixed(2)
      : null;
  return {
    underlying: e.entryDetail?.underlying ?? null,
    structure: optionStructure(e.legs, {
      credit,
      soldKind: sold?.kind,
      opens: e.opens,
    }),
    dteAtEntry: single ? Math.max(daysBetween(e.openedOn, nearest), 0) : null,
    kind: credit ? 'credit' : 'debit',
    entryNet: entryNet.toFixed(2),
    exitNet: exitNet?.toFixed(2) ?? null,
    maxLoss: maxLoss?.value.toFixed(2) ?? null,
    maxLossBasis: maxLoss?.basis ?? null,
    cashSetAside:
      sold?.kind === 'cash_secured_put' ? new Decimal(sold.buyingPower).toFixed(2) : null,
    underlyingAtEntry: atEntry,
    underlyingAtExit: atExit,
    underlyingMovePct: move,
    ivPercentileAtEntry: e.entryDetail?.ivPercentile ?? null,
  };
}
