import {
  OPTIONS_DEFAULTS,
  quoteMid,
  regularSessionOpenAt,
  type BrokerAdapter,
  type OptionQuote,
  type Quote,
  type QuoteRequest,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { ChainStep } from '@tm/domain';
import type { RoutedQuotes } from '../routed-quotes';
import type { MissReason } from '../quote-hub';

/**
 * Options quotes (options brief v0.2 §8.2, ADR 0123): their own feed, from
 * the run's broker account, asked at most every 15 seconds and only for
 * contracts the run holds or is ordering. They use the options share of the
 * Alpaca key's budget, so an options throttle can never take an equity
 * quote's slot. Stock and ETF quotes go to the run's feeds exactly as before.
 */

interface Entry {
  quote: OptionQuote;
  fetchedAt: number;
}

/** A contract asked for lately, kept with the account whose key asked (N506). */
const WATCH_MS = 10 * 60_000;
/** Alpaca's latest-quotes request takes at most this many symbols. */
const BATCH = 100;

/**
 * Shared by every runtime pass, keyed by OCC symbol. N506 (ADR 0145): it also
 * remembers which contracts each account asked for in the last ten minutes,
 * so one request asks for all of that account's contracts that are due, and
 * the runs' 15-second marks share it instead of spending a request each.
 */
export class OptionQuoteCache {
  private readonly map = new Map<string, Entry>();
  private readonly watched = new Map<string, Map<string, number>>();
  get(symbol: string): Entry | undefined {
    return this.map.get(symbol);
  }
  set(symbol: string, quote: OptionQuote, at: number) {
    this.map.set(symbol, { quote, fetchedAt: at });
  }
  /** Notes that `account` asked for these contracts at `t`. */
  watch(account: string, symbols: readonly string[], t: number) {
    let m = this.watched.get(account);
    if (!m) {
      m = new Map();
      this.watched.set(account, m);
    }
    for (const s of symbols) m.set(s, t);
  }
  /** The account's other contracts asked for lately whose quote is `due` at `t`. */
  companions(account: string, t: number, due: (symbol: string) => boolean): string[] {
    const m = this.watched.get(account);
    if (!m) return [];
    const out: string[] = [];
    for (const [s, at] of m) {
      if (t - at > WATCH_MS) m.delete(s);
      else if (due(s)) out.push(s);
    }
    return out;
  }
}

/** Whether an error is the app's own options budget refusing a request (ADR 0123). */
export const isBudgetRefusal = (e: unknown) =>
  e instanceof Error &&
  (e.name === 'AlpacaOptionsBudgetError' || e.name === 'OptionsBudgetFullError');

/** An options quote as the runtime's quote: last is the mid (§7.1). */
export function asQuote(ref: QuoteRequest, q: OptionQuote, now: Date): Quote | undefined {
  const mid = quoteMid(q);
  if (!mid) return undefined;
  return {
    instrumentId: ref.instrumentId,
    symbol: ref.symbol,
    bid: new Decimal(q.bid),
    ask: new Decimal(q.ask),
    last: mid,
    size: new Decimal(1),
    at: q.at,
    receivedAt: now.toISOString(),
    source: 'alpaca-options',
    marketOpen: regularSessionOpenAt(now.getTime()),
  };
}

type PassQuotes = RoutedQuotes & { readonly step?: ChainStep | undefined };

export interface OptionQuoteSource extends RoutedQuotes {
  readonly step: ChainStep | undefined;
  /** Points the source at the run's broker account, once the pass has opened it. */
  attach(broker: BrokerAdapter, accountId: string): void;
  /** The contract's quote asked of the broker now, past the 15-second cadence (§8.2). */
  optionQuote(symbol: string): Promise<OptionQuote | undefined>;
  /**
   * Several contracts' quotes asked now in one request (N478: the strikes beside a pick).
   * With `ifDue`, only those not asked in the last 15 seconds are asked (N574).
   */
  optionQuotes?(
    symbols: readonly string[],
    options?: { ifDue?: boolean },
  ): Promise<Map<string, OptionQuote>>;
  /**
   * N506: what the app's own options budget refused this pass, as `quote:SYMBOL`
   * or `list:UNDERLYING`. A decision that met one is deferred, never ended.
   */
  readonly budget?: BudgetTrace | undefined;
}

/** N506: the options requests the budget refused during one pass. */
export class BudgetTrace {
  readonly refused = new Set<string>();
  note(what: string) {
    this.refused.add(what);
  }
  quoteRefused(symbol: string) {
    return this.refused.has(`quote:${symbol}`);
  }
  get any() {
    return this.refused.size > 0;
  }
}

/**
 * Wraps a pass's quotes: an option contract (`isOption` gives its OCC symbol)
 * is answered from the broker on the options budget; everything else goes to
 * `base` unchanged.
 */
export function withOptionQuotes(
  base: PassQuotes,
  options: {
    cache: OptionQuoteCache;
    now: Date;
    isOption: (instrumentId: string) => boolean;
    everyMs?: number;
  },
): OptionQuoteSource {
  const { cache, now } = options;
  const every = options.everyMs ?? OPTIONS_DEFAULTS.quoteEveryMs;
  let broker: BrokerAdapter | undefined;
  let account: string | undefined;
  const misses = new Map<string, MissReason>();
  const t = now.getTime();
  const budget = new BudgetTrace();

  const due = (symbol: string) => {
    const e = cache.get(symbol);
    return !e || t - e.fetchedAt >= every || t < e.fetchedAt;
  };
  const fetchSymbols = async (symbols: readonly string[]) => {
    if (!broker?.optionQuotes || !account || symbols.length === 0) return;
    cache.watch(account, symbols, t);
    // N506: the account's other contracts that are due ride along in the same request.
    const asked = new Set(symbols);
    const extra = cache
      .companions(account, t, due)
      .filter((s) => !asked.has(s))
      .slice(0, Math.max(0, BATCH - symbols.length));
    try {
      const got = await broker.optionQuotes(account, [...symbols, ...extra]);
      for (const [s, q] of got) cache.set(s, q, t);
    } catch (e) {
      // Budget full or broker unavailable (O221): the cached quote, if any, ages.
      for (const s of symbols) {
        misses.set(s, 'throttled');
        if (isBudgetRefusal(e)) budget.note(`quote:${s}`);
      }
    }
  };
  const answer = async (ref: QuoteRequest, fresh: boolean) => {
    if (fresh || due(ref.symbol)) await fetchSymbols([ref.symbol]);
    const e = cache.get(ref.symbol);
    return e ? asQuote(ref, e.quote, now) : undefined;
  };

  return {
    id: base.id,
    budget,
    get step() {
      return base.step;
    },
    attach(b, accountId) {
      broker = b;
      account = accountId;
    },
    async optionQuote(symbol) {
      await fetchSymbols([symbol]);
      return cache.get(symbol)?.quote;
    },
    async optionQuotes(symbols, opts) {
      await fetchSymbols(opts?.ifDue ? symbols.filter(due) : symbols);
      const out = new Map<string, OptionQuote>();
      for (const s of symbols) {
        const q = cache.get(s)?.quote;
        if (q) out.set(s, q);
      }
      return out;
    },
    async latestQuote(ref) {
      return options.isOption(ref.instrumentId) ? answer(ref, false) : base.latestQuote(ref);
    },
    async freshQuote(ref) {
      if (options.isOption(ref.instrumentId)) return answer(ref, true);
      return base.freshQuote ? base.freshQuote(ref) : base.latestQuote(ref);
    },
    async latestQuotes(refs) {
      const equity = refs.filter((r) => !options.isOption(r.instrumentId));
      const out = base.latestQuotes ? await base.latestQuotes(equity) : new Map<string, Quote>();
      const opts = refs.filter((r) => options.isOption(r.instrumentId));
      await fetchSymbols(opts.filter((r) => due(r.symbol)).map((r) => r.symbol));
      for (const r of opts) {
        const e = cache.get(r.symbol);
        const q = e ? asQuote(r, e.quote, now) : undefined;
        if (q) out.set(r.instrumentId, q);
      }
      return out;
    },
    async prefetch(refs) {
      // Contract symbols never go to a stock feed: one bad symbol can fail a whole batch.
      await base.prefetch(refs.filter((r) => !options.isOption(r.instrumentId)));
      const opts = refs.filter((r) => options.isOption(r.instrumentId) && due(r.symbol));
      await fetchSymbols(opts.map((r) => r.symbol));
    },
    missReason(instrumentId) {
      return base.missReason(instrumentId);
    },
  };
}
