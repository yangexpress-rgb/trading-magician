import Decimal from 'decimal.js';
import { usableContracts, type ContractListEntry } from './resolver';
import { optionQuoteProblem, type OptionQuote } from './quotes';
import { contractInWords } from './trading';

/**
 * Liquidity-aware strikes (N478, ADR 0142). When the contract a picker rule
 * resolves to fails the §8.2 quote gate, the listed strikes next to it on the
 * same expiry and right are tried too, up to `STRIKE_BAND` on each side. The
 * first that passes, preferring whole-dollar strikes, then the nearest to the
 * rule's pick, then the higher open interest, is placed instead, and the swap
 * is recorded on the order. When none passes the order is refused as before:
 * an expiry with no tradeable strike near the target is sat out.
 */

/** How many listed strikes on each side of the rule's pick may stand in for it. */
export const STRIKE_BAND = 2;

/**
 * The listed contracts beside `picked`, nearest first: same expiry and right,
 * standard, listed by the decision date, at most `band` strikes on each side,
 * never under `strikeFloor` and never one in `exclude` (another leg's contract).
 */
export function nearbyStrikes(
  list: readonly ContractListEntry[],
  picked: ContractListEntry,
  opts: {
    decisionDate: string;
    band?: number;
    strikeFloor?: Decimal.Value | undefined;
    exclude?: ReadonlySet<string> | undefined;
  },
): ContractListEntry[] {
  const band = opts.band ?? STRIKE_BAND;
  const same = usableContracts(list, picked.right, opts.decisionDate)
    .filter((c) => c.expiry === picked.expiry)
    .sort((a, b) => new Decimal(a.strike).cmp(b.strike));
  const at = same.findIndex((c) => c.symbol === picked.symbol);
  if (at < 0) return [];
  const out: ContractListEntry[] = [];
  for (let step = 1; step <= band; step++) {
    for (const c of [same[at - step], same[at + step]]) {
      if (!c) continue;
      if (opts.strikeFloor !== undefined && new Decimal(c.strike).lt(opts.strikeFloor)) continue;
      if (opts.exclude?.has(c.symbol)) continue;
      out.push(c);
    }
  }
  return out;
}

const whole = (c: ContractListEntry) => new Decimal(c.strike).isInteger();

export interface StrikeSwap {
  targetStrike: string;
  chosenStrike: string;
  targetContract: string;
  why: string;
}

/**
 * The stand-in for a pick that failed the quote gate, or undefined when no
 * nearby strike passes. `quotes` holds what each candidate's quote was now.
 */
export function chooseLiquidStrike(input: {
  underlying: string;
  picked: ContractListEntry;
  candidates: readonly ContractListEntry[];
  quotes: ReadonlyMap<string, OptionQuote>;
  now: Date;
  maxSpreadPct?: Decimal.Value | undefined;
  /** Why the pick failed, in words, e.g. "its spread was 45.1% of the mid (limit 30%)". */
  failure: string;
}): { contract: ContractListEntry; swap: StrikeSwap } | undefined {
  const target = new Decimal(input.picked.strike);
  const passing = input.candidates.filter(
    (c) =>
      optionQuoteProblem({
        quote: input.quotes.get(c.symbol),
        now: input.now,
        marketOpen: true,
        maxSpreadPct: input.maxSpreadPct,
        contract: c.symbol,
      }) === null,
  );
  passing.sort((a, b) => {
    if (whole(a) !== whole(b)) return whole(a) ? -1 : 1;
    const d = new Decimal(a.strike)
      .minus(target)
      .abs()
      .cmp(new Decimal(b.strike).minus(target).abs());
    if (d !== 0) return d;
    const oi = (b.openInterest ?? -1) - (a.openInterest ?? -1);
    if (oi !== 0) return oi;
    return new Decimal(a.strike).cmp(b.strike);
  });
  const chosen = passing[0];
  if (!chosen) return undefined;
  const words = (c: ContractListEntry) =>
    contractInWords({
      underlying: input.underlying,
      strike: c.strike,
      right: c.right,
      expiry: c.expiry,
    });
  const traits = [
    whole(chosen) ? 'a whole-dollar strike' : undefined,
    chosen.openInterest !== undefined ? `open interest ${chosen.openInterest}` : undefined,
  ].filter(Boolean);
  return {
    contract: chosen,
    swap: {
      targetStrike: input.picked.strike,
      chosenStrike: chosen.strike,
      targetContract: input.picked.symbol,
      why:
        `The ${words(input.picked)} failed the quote check (${input.failure}); ` +
        `the ${chosen.strike} strike nearby passed${traits.length ? ` (${traits.join(', ')})` : ''}`,
    },
  };
}

/**
 * N510 (ADR 0145): whether the pick and every strike of its band had a
 * two-sided quote that was not tradeable: wider than the limit, or older than
 * the age limit (Yong, 2026-12-02: an illiquid strike's feed quote can sit
 * minutes old all day, so stale is as structural as wide). That is a structural
 * read. A band with any quote missing is a transient read.
 */
export function bandAllWide(input: {
  picked: ContractListEntry;
  candidates: readonly ContractListEntry[];
  quotes: ReadonlyMap<string, OptionQuote>;
  /** The pick's own quote, when it was asked apart from the band's. */
  own?: OptionQuote | undefined;
  now: Date;
  maxSpreadPct?: Decimal.Value | undefined;
}): boolean {
  const problemOf = (c: ContractListEntry, q: OptionQuote | undefined) =>
    optionQuoteProblem({
      quote: q,
      now: input.now,
      marketOpen: true,
      maxSpreadPct: input.maxSpreadPct,
      contract: c.symbol,
    })?.code;
  const untradeable = (c: ContractListEntry, q: OptionQuote | undefined) => {
    const code = problemOf(c, q);
    return code === 'option_spread_wide' || code === 'option_quote_stale';
  };
  if (!untradeable(input.picked, input.own ?? input.quotes.get(input.picked.symbol))) return false;
  return input.candidates.every((c) => untradeable(c, input.quotes.get(c.symbol)));
}
