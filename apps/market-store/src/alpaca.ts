import {
  AlpacaAuthError,
  AlpacaClient,
  AlpacaRateLimitError,
  AlpacaRequestBudget,
  AlpacaRequestError,
  AlpacaUnavailableError,
  sourcedData,
  type AlpacaCredentials,
  type Fetch,
} from '@tm/alpaca';
import { addDays } from '@tm/domain';
import type { Adjustment, VendorBar } from './adjust';
import type { ActionKind } from './factors';
import type { Clock, TokenBucket } from './rate-limit';
import type {
  AuctionDay,
  Fetched,
  IntradayVendor,
  MarketDataVendor,
  OptionQuotesVendor,
  OptionsVendor,
  VendorAction,
  VendorListing,
  VendorOptionBar,
  VendorOptionContract,
  VendorOptionSnapshot,
} from './vendor';
import type { WindowGuard } from './windows';

/**
 * The Alpaca adapter (ADR 0223): the owner's Algo Trader Plus key, SIP feed.
 * Every request first clears the outlook-window guard and takes a token from
 * the store's cap; a 429 holds the whole store for Alpaca's retry time. The
 * key is held only in the client's headers and is never logged or printed
 * (AlpacaClient's toJSON and inspect hide it).
 */

export const ALPACA_VENDOR = 'alpaca';
export const ALPACA_FEED = 'sip';
/** The feed tag on option rows: Alpaca's option bars are OPRA trades. */
export const ALPACA_OPTIONS_FEED = 'opra';
/** Contracts per contracts page, and bars per bars page (Alpaca's largest). */
export const CONTRACT_PAGE = 10_000;
export const BAR_PAGE = 10_000;
/** Option symbols per option bars request (as the app's fetchOptionBars asks). */
export const OPTION_BAR_BATCH = 100;

/**
 * Symbols per stock bars or auctions request: one (N821). The app's back tests ask Alpaca
 * for one symbol at a time (getBars), and a multi-symbol request can answer differently:
 * when two symbols in it share history in Alpaca's symbol mapping (DOW with DD, CCE with
 * CCEP), Alpaca returns that history under one of them and the other comes back empty.
 * One symbol a request gives each symbol exactly the answer a back test gets.
 */
export const BAR_BATCH = 1;
/** Symbols per corporate-actions request, and the widest date range per request. */
export const ACTION_BATCH = 50;
export const ACTION_RANGE_DAYS = 90;
const MAX_PAGES = 2_000;
/** Snapshots per option snapshots page (Alpaca's largest). */
export const SNAPSHOT_PAGE = 1_000;

interface RawSnapshot {
  latestQuote?: {
    bp?: number;
    bs?: number;
    bx?: string;
    ap?: number;
    as?: number;
    ax?: string;
    t?: string;
  } | null;
  latestTrade?: { p?: number; s?: number; x?: string; t?: string } | null;
  impliedVolatility?: number | null;
  greeks?: { delta?: number; gamma?: number; theta?: number; vega?: number; rho?: number } | null;
}

const fin = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** An option snapshot as the store keeps it (pure): what is missing stays null. */
export function snapshotOf(symbol: string, s: RawSnapshot): VendorOptionSnapshot {
  const q = s.latestQuote;
  const t = s.latestTrade;
  return {
    symbol,
    quote:
      q && fin(q.bp) && fin(q.ap) && typeof q.t === 'string'
        ? {
            bp: q.bp,
            bs: fin(q.bs) ? q.bs : 0,
            ...(q.bx ? { bx: q.bx } : {}),
            ap: q.ap,
            as: fin(q.as) ? q.as : 0,
            ...(q.ax ? { ax: q.ax } : {}),
            t: q.t,
          }
        : null,
    trade:
      t && fin(t.p) && typeof t.t === 'string'
        ? { p: t.p, s: fin(t.s) ? t.s : 0, ...(t.x ? { x: t.x } : {}), t: t.t }
        : null,
    iv: fin(s.impliedVolatility) ? s.impliedVolatility : null,
    greeks: s.greeks ?? null,
  };
}

const ADJUST: Record<Adjustment, string> = { raw: 'raw', split: 'split', all: 'all' };

/** Alpaca's group name for each action kind, as its corporate-actions answer lists them. */
const GROUPS: Record<ActionKind, string> = {
  forward_split: 'forward_splits',
  reverse_split: 'reverse_splits',
  unit_split: 'unit_splits',
  stock_dividend: 'stock_dividends',
  cash_dividend: 'cash_dividends',
  spin_off: 'spin_offs',
  cash_merger: 'cash_mergers',
  stock_merger: 'stock_mergers',
  stock_and_cash_merger: 'stock_and_cash_mergers',
  redemption: 'redemptions',
  name_change: 'name_changes',
  worthless_removal: 'worthless_removals',
  rights_distribution: 'rights_distributions',
};
export const ACTION_KINDS = Object.keys(GROUPS) as ActionKind[];

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
/** A rate as text with the vendor's digits (a JSON number's shortest form, or its string). */
const rate = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return v.trim();
  return null;
};

/** One Alpaca corporate action in the store's shape; undefined when it names no symbol. */
export function toVendorAction(kind: ActionKind, r: Raw): VendorAction | undefined {
  const id = str(r.id);
  if (!id) return undefined;
  const base = {
    vendorActionId: id,
    kind,
    exDate: str(r.ex_date) ?? str(r.effective_date),
    recordDate: str(r.record_date),
    payableDate: str(r.payable_date),
    processDate: str(r.process_date),
    oldRate: null as string | null,
    newRate: null as string | null,
    cashRate: null as string | null,
    otherSymbol: null as string | null,
    payload: r,
  };
  const of = (symbol: string | null, rest: Partial<VendorAction>) =>
    symbol ? { ...base, ...rest, symbol } : undefined;
  switch (kind) {
    case 'forward_split':
    case 'reverse_split':
      return of(str(r.symbol), { oldRate: rate(r.old_rate), newRate: rate(r.new_rate) });
    case 'stock_dividend':
      return of(str(r.symbol), { newRate: rate(r.rate) });
    case 'cash_dividend':
      return of(str(r.symbol), { cashRate: rate(r.rate) });
    case 'unit_split':
      return of(str(r.old_symbol), {
        otherSymbol: str(r.new_symbol),
        oldRate: rate(r.old_rate),
        newRate: rate(r.new_rate),
      });
    case 'name_change':
      // A rename takes effect on its process date.
      return of(str(r.old_symbol), {
        otherSymbol: str(r.new_symbol),
        exDate: str(r.ex_date) ?? str(r.process_date),
      });
    case 'spin_off':
    case 'rights_distribution':
      return of(str(r.source_symbol), {
        otherSymbol: str(r.new_symbol),
        oldRate: rate(r.source_rate),
        newRate: rate(r.new_rate) ?? rate(r.rate),
      });
    case 'cash_merger':
    case 'stock_merger':
    case 'stock_and_cash_merger':
      return of(str(r.acquiree_symbol), {
        otherSymbol: str(r.acquirer_symbol),
        oldRate: rate(r.acquiree_rate),
        newRate: rate(r.acquirer_rate),
        cashRate: rate(r.cash_rate) ?? (kind === 'cash_merger' ? rate(r.rate) : null),
      });
    case 'redemption':
    case 'worthless_removal':
      return of(str(r.symbol), { cashRate: rate(r.rate) });
  }
}

export interface AlpacaVendorOptions {
  credentials: AlpacaCredentials;
  bucket: TokenBucket;
  guard: WindowGuard;
  clock: Clock;
  /** Tests: a fake Alpaca. */
  fetch?: Fetch;
  dataUrl?: string;
  tradingUrl?: string;
  log?: (line: string) => void;
}

/** Splits [from, to] into ranges of at most `days` days. */
export function dateRanges(from: string, to: string, days: number): [string, string][] {
  const out: [string, string][] = [];
  for (let start = from; start <= to; start = addDays(start, days)) {
    const end = addDays(start, days - 1);
    out.push([start, end < to ? end : to]);
  }
  return out;
}

export interface AlpacaVendor
  extends MarketDataVendor, IntradayVendor, OptionsVendor, OptionQuotesVendor {
  /** Alpaca's market-data API behind the same cap and guard, for the app's own history code (`compare`). */
  readonly appClient: Pick<AlpacaClient, 'data'>;
}

export function createAlpacaVendor(options: AlpacaVendorOptions): AlpacaVendor {
  const local = options.fetch !== undefined;
  const client = new AlpacaClient({
    credentials: options.credentials,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.dataUrl ? { dataUrl: options.dataUrl } : {}),
    ...(options.tradingUrl ? { tradingUrl: options.tradingUrl } : {}),
    allowLocal: local,
    timeoutMs: 30_000,
    // `data` below puts the companies together, so that each of its requests passes the cap.
    byTicker: true,
    // The store's own cap (the bucket) paces requests; the client's budget only counts them.
    budget: new AlpacaRequestBudget({ perMinute: 100_000 }),
  });
  const log = options.log ?? (() => {});

  async function request<T>(
    path: string,
    query: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await options.guard.clear();
      await options.bucket.take();
      try {
        const out = await client.data<T>(path, query);
        options.bucket.ok();
        return out;
      } catch (e) {
        if (e instanceof AlpacaRateLimitError) {
          if (attempt >= 12) throw e;
          const hold = options.bucket.throttled(e.retryAfterMs);
          log(`Alpaca said 429: holding every request for ${Math.round(hold / 1000)} s.`);
          continue;
        }
        if (e instanceof AlpacaUnavailableError && !(e instanceof AlpacaAuthError)) {
          if (attempt >= 4) throw e;
          await options.clock.sleep(2_000 * 2 ** attempt);
          continue;
        }
        throw e;
      }
    }
  }

  /** Bars and auctions with every company under its own symbol (N880), as the app asks for them. */
  const data = sourcedData(request);

  /** A trading-host GET behind the same guard and cap (the contracts list lives there). */
  async function trading<T>(
    path: string,
    query: Record<string, string | number | boolean | undefined>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await options.guard.clear();
      await options.bucket.take();
      try {
        const out = await client.trading<T>('GET', path, { query });
        options.bucket.ok();
        return out;
      } catch (e) {
        if (e instanceof AlpacaRateLimitError) {
          if (attempt >= 12) throw e;
          const hold = options.bucket.throttled(e.retryAfterMs);
          log(`Alpaca said 429: holding every request for ${Math.round(hold / 1000)} s.`);
          continue;
        }
        if (e instanceof AlpacaUnavailableError && !(e instanceof AlpacaAuthError)) {
          if (attempt >= 4) throw e;
          await options.clock.sleep(2_000 * 2 ** attempt);
          continue;
        }
        throw e;
      }
    }
  }

  async function bars(
    symbols: readonly string[],
    from: string,
    to: string,
    adjustment: Adjustment,
    tickerOn?: string,
  ): Promise<Fetched<Map<string, VendorBar[]>>> {
    const out = new Map<string, VendorBar[]>();
    let requests = 0;
    for (let at = 0; at < symbols.length; at += BAR_BATCH) {
      const batch = symbols.slice(at, at + BAR_BATCH);
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await data<{
          bars?: Record<string, VendorBar[] | null> | null;
          next_page_token?: string | null;
        }>('/v2/stocks/bars', {
          symbols: batch.join(','),
          timeframe: '1Day',
          start: `${from}T00:00:00Z`,
          // The same end the app's back tests ask for (to + 2 days); days past `to` are dropped.
          end: new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 86_400_000).toISOString(),
          adjustment: ADJUST[adjustment],
          feed: ALPACA_FEED,
          ...(tickerOn ? { asof: tickerOn } : {}),
          limit: 10_000,
          sort: 'asc',
          page_token: token,
        });
        requests += 1;
        for (const [symbol, list] of Object.entries(r.bars ?? {}))
          out.set(symbol, [...(out.get(symbol) ?? []), ...(list ?? [])]);
        if (!r.next_page_token) break;
        token = r.next_page_token;
      }
    }
    return { data: out, requests };
  }

  return {
    vendor: ALPACA_VENDOR,
    feed: ALPACA_FEED,
    appClient: { data: (path, query) => data(path, query ?? {}) },
    dailyBars: bars,
    optionsFeed: ALPACA_OPTIONS_FEED,

    async intradayBars(symbols, timeframe, start, end, onPage, adjustment = 'raw', tickerOn) {
      let requests = 0;
      for (let at = 0; at < symbols.length; at += BAR_BATCH) {
        const batch = symbols.slice(at, at + BAR_BATCH);
        let token: string | undefined;
        for (let page = 0; page < MAX_PAGES * 50; page++) {
          const r = await data<{
            bars?: Record<string, VendorBar[] | null> | null;
            next_page_token?: string | null;
          }>('/v2/stocks/bars', {
            symbols: batch.join(','),
            timeframe,
            start,
            end,
            adjustment,
            feed: ALPACA_FEED,
            ...(tickerOn ? { asof: tickerOn } : {}),
            limit: BAR_PAGE,
            sort: 'asc',
            page_token: token,
          });
          requests += 1;
          const got = new Map<string, VendorBar[]>();
          for (const [symbol, list] of Object.entries(r.bars ?? {}))
            if (list?.length) got.set(symbol, list);
          await onPage(got);
          if (!r.next_page_token) break;
          token = r.next_page_token;
        }
      }
      return { requests };
    },

    async optionContracts(underlying, query, onPage) {
      let requests = 0;
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await trading<{
          option_contracts?: Raw[] | null;
          next_page_token?: string | null;
        }>('/v2/options/contracts', {
          underlying_symbols: underlying,
          status: query.status,
          expiration_date_gte: query.expirationGte,
          expiration_date_lte: query.expirationLte,
          limit: CONTRACT_PAGE,
          page_token: token,
        });
        requests += 1;
        const list: VendorOptionContract[] = [];
        for (const c of r.option_contracts ?? []) {
          const symbol = str(c.symbol);
          const expiry = str(c.expiration_date);
          const strike = rate(c.strike_price);
          const type = c.type === 'call' || c.type === 'put' ? c.type : null;
          if (!symbol || !expiry || !strike || !type || !(Number(strike) > 0)) continue;
          list.push({
            symbol,
            underlying: str(c.underlying_symbol) ?? underlying,
            rootSymbol: str(c.root_symbol),
            expiry,
            right: type,
            strike,
            status: str(c.status),
            payload: c,
          });
        }
        await onPage(list);
        if (!r.next_page_token) break;
        token = r.next_page_token;
      }
      return { requests };
    },

    async optionBars(symbols, timeframe, from, to, onPage) {
      let requests = 0;
      for (let at = 0; at < symbols.length; at += OPTION_BAR_BATCH) {
        const batch = symbols.slice(at, at + OPTION_BAR_BATCH);
        let token: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          // The same window the app's fetchOptionBars asks for.
          const r = await data<{
            bars?: Record<string, VendorOptionBar[] | null> | null;
            next_page_token?: string | null;
          }>('/v1beta1/options/bars', {
            symbols: batch.join(','),
            timeframe,
            start: `${from}T00:00:00Z`,
            end: `${to}T23:59:59Z`,
            limit: BAR_PAGE,
            sort: 'asc',
            page_token: token,
          });
          requests += 1;
          const got = new Map<string, VendorOptionBar[]>();
          for (const [symbol, list] of Object.entries(r.bars ?? {}))
            if (list?.length) got.set(symbol, list);
          await onPage(got);
          if (!r.next_page_token) break;
          token = r.next_page_token;
        }
      }
      return { requests };
    },

    async optionSnapshots(underlying, query) {
      let requests = 0;
      const snapshots: VendorOptionSnapshot[] = [];
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await request<{
          snapshots?: Record<string, RawSnapshot | null> | null;
          next_page_token?: string | null;
        }>(`/v1beta1/options/snapshots/${encodeURIComponent(underlying)}`, {
          feed: ALPACA_OPTIONS_FEED,
          strike_price_gte: query.strikeGte,
          strike_price_lte: query.strikeLte,
          expiration_date_gte: query.expiryGte,
          expiration_date_lte: query.expiryLte,
          limit: SNAPSHOT_PAGE,
          page_token: token,
        });
        requests += 1;
        for (const [symbol, s] of Object.entries(r.snapshots ?? {}))
          if (s) snapshots.push(snapshotOf(symbol, s));
        if (!r.next_page_token) break;
        token = r.next_page_token;
      }
      return { snapshots, requests };
    },

    async latestPrices(symbols) {
      const prices = new Map<string, { p: number; t: string }>();
      if (!symbols.length) return { prices, requests: 0 };
      const r = await request<{
        trades?: Record<string, { p?: number; t?: string } | null> | null;
      }>('/v2/stocks/trades/latest', { symbols: symbols.join(','), feed: ALPACA_FEED });
      const trades = r.trades ?? {};
      for (const [symbol, x] of Object.entries(trades))
        if (x && typeof x.p === 'number' && x.p > 0 && typeof x.t === 'string')
          prices.set(symbol, { p: x.p, t: x.t });
      return { prices, requests: 1 };
    },

    async auctions(symbols, from, to) {
      const out = new Map<string, AuctionDay[]>();
      let requests = 0;
      for (let at = 0; at < symbols.length; at += BAR_BATCH) {
        const batch = symbols.slice(at, at + BAR_BATCH);
        let token: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const r = await data<{
            auctions?: Record<string, AuctionDay[] | null> | null;
            next_page_token?: string | null;
          }>('/v2/stocks/auctions', {
            symbols: batch.join(','),
            start: from,
            end: to,
            feed: ALPACA_FEED,
            limit: 10_000,
            sort: 'asc',
            page_token: token,
          });
          requests += 1;
          for (const [symbol, days] of Object.entries(r.auctions ?? {}))
            out.set(symbol, [...(out.get(symbol) ?? []), ...(days ?? [])]);
          if (!r.next_page_token) break;
          token = r.next_page_token;
        }
      }
      return { data: out, requests };
    },

    async corporateActions(symbols, from, to) {
      const out = new Map<string, VendorAction>();
      let requests = 0;
      for (let at = 0; at < symbols.length; at += ACTION_BATCH) {
        const batch = symbols.slice(at, at + ACTION_BATCH);
        for (const [start, end] of dateRanges(from, to, ACTION_RANGE_DAYS)) {
          let token: string | undefined;
          for (let page = 0; page < MAX_PAGES; page++) {
            const r = await data<{
              corporate_actions?: Record<string, unknown> | null;
              next_page_token?: string | null;
            }>('/v1/corporate-actions', {
              symbols: batch.join(','),
              types: ACTION_KINDS.join(','),
              start,
              end,
              limit: 1_000,
              sort: 'asc',
              page_token: token,
            });
            requests += 1;
            for (const kind of ACTION_KINDS) {
              const list = r.corporate_actions?.[GROUPS[kind]];
              if (!Array.isArray(list)) continue;
              for (const raw of list) {
                if (!raw || typeof raw !== 'object') continue;
                const a = toVendorAction(kind, raw as Raw);
                if (a) out.set(a.vendorActionId, a);
              }
            }
            if (!r.next_page_token) break;
            token = r.next_page_token;
          }
        }
      }
      return { data: [...out.values()], requests };
    },

    async listings(symbols) {
      // Two requests for every US equity, active and inactive, on the trading host (its own
      // limit). A key that the paper host refuses (a live account's) just has no listings.
      const wanted = new Set(symbols);
      const out: VendorListing[] = [];
      let requests = 0;
      for (const status of ['active', 'inactive']) {
        await options.guard.clear();
        await options.bucket.take();
        let list: Raw[];
        try {
          list = await client.trading<Raw[]>('GET', '/v2/assets', {
            query: { status, asset_class: 'us_equity' },
          });
        } catch (e) {
          if (e instanceof AlpacaAuthError || e instanceof AlpacaRequestError) {
            log('Alpaca listings were not available with this key; listing dates stay empty.');
            return { data: [], requests: requests + 1 };
          }
          throw e;
        }
        requests += 1;
        for (const a of Array.isArray(list) ? list : []) {
          const symbol = str(a.symbol);
          if (!symbol || !wanted.has(symbol)) continue;
          out.push({
            symbol,
            status: str(a.status),
            exchange: str(a.exchange),
            name: str(a.name),
            payload: a,
          });
        }
      }
      return { data: out, requests };
    },

    async checkFeed() {
      // One request: the latest few days of SPY on the SIP feed. A key without SIP rights is
      // refused recent SIP data (403); a refused key is 401.
      try {
        const today = new Date(options.clock.now()).toISOString().slice(0, 10);
        await options.bucket.take();
        const r = await client.data<{ bars?: Record<string, unknown[] | null> | null }>(
          '/v2/stocks/bars',
          {
            symbols: 'SPY',
            timeframe: '1Day',
            start: `${addDays(today, -10)}T00:00:00Z`,
            feed: ALPACA_FEED,
            limit: 1,
          },
        );
        const n = r.bars?.SPY?.length ?? 0;
        return n > 0
          ? { ok: true, detail: 'SIP data comes back for this key.' }
          : { ok: false, detail: 'Alpaca answered but sent no SIP bars.' };
      } catch (e) {
        if (e instanceof AlpacaAuthError) return { ok: false, detail: 'Alpaca refused the key.' };
        if (e instanceof AlpacaRequestError && e.status === 403)
          return { ok: false, detail: 'This key is not entitled to SIP data.' };
        return { ok: false, detail: 'Alpaca could not be reached.' };
      }
    },
  };
}
