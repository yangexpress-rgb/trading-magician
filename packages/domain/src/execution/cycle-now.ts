import { twoDecimalsPlain } from '../decimals';
import Decimal from 'decimal.js';

/**
 * Where an open cycle stands now (N675, Yong's "Cycles list — live data for
 * options cycles" brief v0.1, 2026-12-09; ADR 0187). Read-only: it reads
 * prices that already exist and never prices anything itself.
 *
 * One source per cycle (Yong's pick, 2026-12-10), never mixed inside a cycle:
 * - `exit_check`: the cycle's newest stored options exit check (N668), when
 *   its exits are judged on one: the set's cost to close (or worth) at the
 *   touch and the % captured, the very figures the exit logic judged.
 * - `positions`: otherwise, each held leg's price as Execution › Positions has
 *   it (N513/N650 `positionPrice`): single sold or bought contracts, held legs
 *   of stopped runs, stock.
 *
 * NOW is in ENTRY PRICE units and sign (a closing cash flow: a sale positive,
 * a buy-back negative; per share for one instrument, net per set otherwise).
 * The price ladder (underlying, strike, breakeven) is in per-share underlying
 * units and is worked out from the held legs' filled entry prices.
 */

export type CycleNowSource = 'exit_check' | 'positions';

/** One instrument the cycle still holds, from its open lots. */
export interface NowLeg {
  instrumentId: string;
  side: 'long' | 'short';
  /** Held quantity (contracts or shares), positive. */
  quantity: Decimal.Value;
  /** Average filled open price of what is held, per share. */
  openPrice: Decimal.Value;
  multiplier: Decimal.Value;
  /** Opening fees of what is held (charged when it closes). */
  fees: Decimal.Value;
  /** The contract's terms; null for a share. */
  option: { right: 'call' | 'put'; strike: string; expiry: string } | null;
}

/** A held leg's price as Positions reads it. */
export interface NowPrice {
  price: Decimal.Value;
  at: Date;
  stale: boolean;
}

/** What the newest stored options exit check (N668) says, read back from its text. */
export interface StoredExitReading {
  at: Date;
  /** 'true' | 'false' | 'unknown' (not judged: a quote failed the gate). */
  result: string;
  kind: 'credit' | 'debit';
  /** The credit taken or debit paid per set, per share. */
  open: Decimal;
  /** Cost to close (credit) or worth (debit) at the touch, per set per share; null when none. */
  touch: Decimal | null;
  capturedPct: Decimal | null;
  /** "Not judged: …" when a quote failed the gate. */
  notJudged: string | null;
}

export interface UnderlyingNow {
  symbol: string;
  price: number | null;
  at: string | null;
  /** 'last': the regular session's last trade; 'close': the official daily-bar close. */
  basis: 'last' | 'close' | null;
}

export interface LadderStrike {
  /** "63.50", "670P". */
  label: string;
  strike: string;
  /** The underlying's signed % distance from the strike; null without an underlying price. */
  distancePct: string | null;
}

export interface CycleLadder {
  underlying: UnderlyingNow | null;
  strikes: LadderStrike[];
  /** The covered call's strike is where its gain stops, not a breakeven input. */
  strikeRole: 'strike' | 'cap';
  /** A one-sided breakeven has one end; a range both. */
  breakevenLow: string | null;
  breakevenHigh: string | null;
  /**
   * One-sided only: how far the underlying can move before breakeven (a sold
   * structure), or must move to reach it (a bought one); null for ranges.
   */
  cushionPct: string | null;
  cushionKind: 'cushion' | 'needs' | null;
}

export interface CycleNow {
  source: CycleNowSource;
  /** When the price was read (the oldest leg's, for Positions prices). */
  at: string | null;
  /** A price older than the stale limit, or a newer valuation got none (N650). */
  stale: boolean;
  /** NOW, signed, in ENTRY PRICE units; null shows "—". */
  price: string | null;
  /** What closing everything held now would bring in (+) or cost (−), all contracts. */
  value: string | null;
  /** Unrealised P/L of what is held, after its opening fees. */
  openPnl: string | null;
  /** Realised so far (closed parts of the cycle), after fees; null when nothing closed. */
  realised: string | null;
  /** Realised so far + open P/L: NET P/L while open. */
  net: string | null;
  /** RETURN while open, on `returnBasis`. */
  returnPct: string | null;
  returnBasis: 'credit_captured' | 'debit_paid' | 'position_gain' | null;
  /** Why NOW is "—", when it is: e.g. the exit check's "Not judged: …". */
  note: string | null;
  ladder: CycleLadder | null;
}

const ZERO = new Decimal(0);
const D = (v: Decimal.Value) => new Decimal(v);
const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);
const pct = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);

/**
 * The numbers in a stored options exit check (N668), read back from the line
 * `judgeOptionExits` writes:
 * "Block 1 (…) profit target 50%: credit $2.32 · cost to close at the touch
 * $2.14 · 7.8% captured (at the mids $2.03)". A reading with no profit-target
 * line gives no touch; one that was not judged says why.
 */
export function readStoredExitCheck(
  values: Record<string, string | null>,
  at: Date,
  result: string,
): StoredExitReading | null {
  if (values.kind !== 'option_exit') return null;
  const lines = Object.entries(values)
    .filter(([k, v]) => k.startsWith('line:') && typeof v === 'string')
    .sort(([a], [b]) => Number(a.slice(5)) - Number(b.slice(5)))
    .map(([, v]) => v as string);
  const notJudged = lines.find((l) => l.startsWith('Not judged:')) ?? null;
  const re =
    /profit target [\d.]+%: (credit|paid) \$(\d+(?:\.\d+)?) · (?:cost to close|worth) at the touch (?:\$(\d+(?:\.\d+)?)|none)(?: · (-?\d+(?:\.\d+)?)% captured)?/;
  for (const l of lines) {
    const m = re.exec(l);
    if (!m) continue;
    return {
      at,
      result,
      kind: m[1] === 'credit' ? 'credit' : 'debit',
      open: D(m[2] ?? '0'),
      touch: m[3] === undefined ? null : D(m[3]),
      capturedPct: m[4] === undefined ? null : D(m[4]),
      notJudged,
    };
  }
  return null;
}

/** The largest whole count every quantity divides into (as `setsOf` on the web). */
function setsOf(qtys: Decimal[]): Decimal {
  const ints = qtys.map((q) => q.toDecimalPlaces(0));
  if (ints.some((q, i) => q.lte(0) || !q.eq(qtys[i] ?? ZERO))) return new Decimal(1);
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  return new Decimal(ints.map((q) => q.toNumber()).reduce((g, q) => gcd(g, q)));
}

/**
 * A price as the cycle record's cash flow (cycle-records amendment, Yong
 * 2026-12-04): one instrument per share, signed by `inflow`; several, net per
 * set. Mirrors `entryPrice` on the web, so NOW and ENTRY PRICE share units.
 */
function signedPerSet(parts: { qty: Decimal; price: Decimal; inflow: boolean; key: string }[]) {
  if (parts.length === 0) return null;
  if (new Set(parts.map((p) => p.key)).size === 1) {
    const qty = parts.reduce((s, p) => s.plus(p.qty), ZERO);
    const avg = parts.reduce((s, p) => s.plus(p.qty.times(p.price)), ZERO).div(qty);
    return parts[0]?.inflow ? avg : avg.negated();
  }
  const sets = setsOf(parts.map((p) => p.qty));
  return parts.reduce(
    (s, p) => s.plus(p.price.times(p.qty.div(sets)).times(p.inflow ? 1 : -1)),
    ZERO,
  );
}

/** Per set, per share: the opening cash flow of the held option legs (credit +, debit −). */
function heldOptionNet(legs: readonly NowLeg[]): Decimal | null {
  const opts = legs.filter((l) => l.option);
  if (opts.length === 0) return null;
  const sets = setsOf(opts.map((l) => D(l.quantity)));
  return opts.reduce(
    (s, l) =>
      s.plus(
        D(l.openPrice)
          .times(D(l.quantity).div(sets))
          .times(l.side === 'short' ? 1 : -1),
      ),
    ZERO,
  );
}

/**
 * The price ladder of an options cycle (§2C): the strike(s) its breakeven is
 * worked out from and the breakeven, from the held legs' filled entry prices.
 * Null when the held legs are no structure it knows.
 */
export function cycleLadder(
  legs: readonly NowLeg[],
  underlying: UnderlyingNow | null,
): CycleLadder | null {
  const opts = legs.filter((l) => l.option);
  if (opts.length === 0) return null;
  const net = heldOptionNet(legs);
  if (net === null) return null;
  const credit = net.gt(0);
  const amount = net.abs();
  const u = underlying?.price ?? null;
  const k = (l: NowLeg) => D(l.option?.strike ?? 0);
  const fmt = (d: Decimal) => d.toFixed(2);
  const strikeOf = (l: NowLeg, withRight: boolean): LadderStrike => ({
    label: withRight ? `${trimStrike(k(l))}${l.option?.right === 'put' ? 'P' : 'C'}` : fmt(k(l)),
    strike: fmt(k(l)),
    distancePct: u === null || k(l).isZero() ? null : pct(D(u).minus(k(l)).div(k(l)).times(100)),
  });
  const result = (
    strikes: LadderStrike[],
    low: Decimal | null,
    high: Decimal | null,
    role: 'strike' | 'cap' = 'strike',
  ): CycleLadder => {
    const oneSided = (low === null) !== (high === null);
    let cushion: Decimal | null = null;
    if (oneSided && u !== null && u > 0) {
      // Sold: room before the loss side (positive while safe); bought: the
      // signed move the underlying still needs to reach breakeven.
      const end = D(low ?? high ?? 0);
      cushion = credit ? (low ? D(u).minus(end).div(u) : end.minus(u).div(u)) : end.minus(u).div(u);
      cushion = cushion.times(100);
    }
    return {
      underlying,
      strikes,
      strikeRole: role,
      breakevenLow: low ? fmt(low) : null,
      breakevenHigh: high ? fmt(high) : null,
      cushionPct: cushion ? pct(cushion) : null,
      cushionKind: oneSided ? (credit ? 'cushion' : 'needs') : null,
    };
  };

  const calls = opts.filter((l) => l.option?.right === 'call');
  const puts = opts.filter((l) => l.option?.right === 'put');
  const shorts = opts.filter((l) => l.side === 'short');
  const longs = opts.filter((l) => l.side === 'long');

  if (opts.length === 1) {
    const [l] = opts;
    if (!l) return null;
    const put = l.option?.right === 'put';
    if (l.side === 'short') {
      if (!put) {
        // Covered call: the shares' cost less the credit; the strike is the cap.
        const shares = legs.find((x) => !x.option && x.side === 'long');
        if (shares)
          return result([strikeOf(l, false)], D(shares.openPrice).minus(amount), null, 'cap');
        return result([strikeOf(l, false)], null, k(l).plus(amount));
      }
      return result([strikeOf(l, false)], k(l).minus(amount), null);
    }
    return put
      ? result([strikeOf(l, false)], k(l).minus(amount), null)
      : result([strikeOf(l, false)], null, k(l).plus(amount));
  }

  if (opts.length === 2 && (calls.length === 2 || puts.length === 2)) {
    // A vertical: credit by its short strike, debit by its long strike.
    const s = shorts[0];
    const b = longs[0];
    if (!s || !b) return null;
    const put = puts.length === 2;
    if (credit)
      return put
        ? result([strikeOf(s, false)], k(s).minus(amount), null)
        : result([strikeOf(s, false)], null, k(s).plus(amount));
    return put
      ? result([strikeOf(b, false)], k(b).minus(amount), null)
      : result([strikeOf(b, false)], null, k(b).plus(amount));
  }

  if (opts.length === 2 && calls.length === 1 && puts.length === 1) {
    // Straddle or strangle, bought or sold: a range from the total.
    const c = calls[0];
    const p = puts[0];
    if (!c || !p || c.side !== p.side) return null;
    const strikes = k(c).eq(k(p)) ? [strikeOf(c, false)] : [strikeOf(p, true), strikeOf(c, true)];
    return result(strikes, k(p).minus(amount), k(c).plus(amount));
  }

  if (opts.length === 4 && calls.length === 2 && puts.length === 2 && credit) {
    // Iron condor / butterfly: short put strike − credit to short call strike + credit.
    const sp = puts.find((l) => l.side === 'short');
    const sc = calls.find((l) => l.side === 'short');
    if (!sp || !sc) return null;
    return result(
      [strikeOf(sp, true), strikeOf(sc, true)],
      k(sp).minus(amount),
      k(sc).plus(amount),
    );
  }
  return null;
}

/** "670", "63.50": a whole strike stays whole, otherwise two decimals (N777), for the "670P" form. */
function trimStrike(d: Decimal): string {
  return twoDecimalsPlain(d.toNumber());
}

/**
 * NOW, open P/L and RETURN of one open cycle from its one source (Yong's pick:
 * per cycle, one source; brief v0.2 §2A). `reading` is used when given and it
 * matches the held set's own credit or debit; otherwise every held leg needs a
 * Positions price, or NOW is "—". For a stopped run's held cycle (§3 rule 5)
 * Positions prices come first, and the last stored check, with its time, only
 * when a leg has none.
 */
export function cycleNow(input: {
  legs: readonly NowLeg[];
  /** Realised net of the cycle's closed parts; null when nothing closed. */
  realisedNet: Decimal.Value | null;
  reading: StoredExitReading | null;
  prices: ReadonlyMap<string, NowPrice>;
  underlying: UnderlyingNow | null;
  /** The run is stopped: Positions first, the stored check only as a stamped fallback. */
  stopped?: boolean;
}): CycleNow {
  const { legs } = input;
  const realised = input.realisedNet === null ? null : D(input.realisedNet);
  const ladder = cycleLadder(legs, input.underlying);
  const fees = legs.reduce((s, l) => s.plus(l.fees), ZERO);
  const key = (l: NowLeg) => `${l.instrumentId}|${l.side}`;
  const opts = legs.filter((l) => l.option);
  const options = opts.length > 0;
  const allOptions = options && opts.length === legs.length;
  const entryNet = heldOptionNet(legs);
  const multiplier = D(opts[0]?.multiplier ?? 100);
  const blank = (source: CycleNowSource, at: Date | null, note: string | null): CycleNow => ({
    source,
    at: at?.toISOString() ?? null,
    stale: false,
    price: null,
    value: null,
    openPnl: null,
    realised: realised ? money(realised) : null,
    net: null,
    returnPct: null,
    returnBasis: null,
    note,
    ladder,
  });

  const priced = legs.map((l) => ({ l, p: input.prices.get(l.instrumentId) }));
  const allPriced = legs.length > 0 && priced.every((x) => x.p);

  // 1. The stored exit check, when it judges this very set (for a stopped run,
  //    only when Positions cannot price every held leg).
  const r = input.reading;
  if (
    r &&
    allOptions &&
    entryNet !== null &&
    !(input.stopped && allPriced) &&
    r.open.minus(entryNet.abs()).abs().lte(0.005) &&
    (r.kind === 'credit') === entryNet.gt(0)
  ) {
    if (r.touch === null || r.result === 'unknown')
      return blank('exit_check', r.at, r.notJudged ?? 'The exit check read no price at the touch');
    const sets = setsOf(opts.map((l) => D(l.quantity)));
    const nowPerSet = r.kind === 'credit' ? r.touch.negated() : r.touch;
    const value = nowPerSet.times(sets).times(multiplier);
    const openPnl = entryNet.plus(nowPerSet).times(sets).times(multiplier).minus(fees);
    const net = (realised ?? ZERO).plus(openPnl);
    const captured =
      r.capturedPct ??
      (entryNet.isZero()
        ? null
        : (r.kind === 'credit' ? r.open.minus(r.touch) : r.touch.minus(r.open))
            .div(r.open)
            .times(100)
            .toDecimalPlaces(2));
    return {
      source: 'exit_check',
      at: r.at.toISOString(),
      stale: false,
      price: nowPerSet.toFixed(2),
      value: money(value),
      openPnl: money(openPnl),
      realised: realised ? money(realised) : null,
      net: money(net),
      returnPct: captured ? captured.toFixed(2) : null,
      returnBasis: r.kind === 'credit' ? 'credit_captured' : 'debit_paid',
      note: null,
      ladder,
    };
  }

  // 2. Positions prices, every held leg.
  const oldest = priced.reduce<Date | null>(
    (m, x) => (x.p && (!m || x.p.at < m) ? x.p.at : m),
    null,
  );
  if (!allPriced) return blank('positions', oldest, 'No current price for every held leg');
  const parts = priced.map(({ l, p }) => ({
    qty: D(l.quantity),
    price: D(p?.price ?? 0),
    inflow: l.side === 'long',
    key: key(l),
  }));
  const nowPrice = signedPerSet(parts);
  // Closing everything: a long sells (+), a short buys back (−).
  const value = priced.reduce(
    (s, { l, p }) =>
      s.plus(
        D(p?.price ?? 0)
          .times(l.quantity)
          .times(l.multiplier)
          .times(l.side === 'long' ? 1 : -1),
      ),
    ZERO,
  );
  const opening = legs.reduce(
    (s, l) =>
      s.plus(
        D(l.openPrice)
          .times(l.quantity)
          .times(l.multiplier)
          .times(l.side === 'short' ? 1 : -1),
      ),
    ZERO,
  );
  const openPnl = opening.plus(value).minus(fees);
  const net = (realised ?? ZERO).plus(openPnl);
  const gross = opening.plus(value);
  let returnPct: Decimal | null = null;
  let basis: CycleNow['returnBasis'] = null;
  if (allOptions && entryNet !== null && !entryNet.isZero()) {
    // Credit: % of the credit captured so far; debit: P/L as % of the debit paid.
    returnPct = gross.div(opening.abs()).times(100);
    basis = entryNet.gt(0) ? 'credit_captured' : 'debit_paid';
  } else if (!opening.isZero()) {
    returnPct = gross.div(opening.abs()).times(100);
    basis = 'position_gain';
  }
  return {
    source: 'positions',
    at: oldest?.toISOString() ?? null,
    stale: priced.some((x) => x.p?.stale),
    price: nowPrice === null ? null : nowPrice.toFixed(2),
    value: money(value),
    openPnl: money(openPnl),
    realised: realised ? money(realised) : null,
    net: money(net),
    returnPct: returnPct ? returnPct.toFixed(basis === 'position_gain' ? 2 : 1) : null,
    returnBasis: basis,
    note: null,
    ladder,
  };
}
