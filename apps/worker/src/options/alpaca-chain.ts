import { createHash } from 'node:crypto';
import type { AlpacaClient } from '@tm/alpaca';
import { nyDate, parseOccSymbol, type CboeChain, type CboeOptionRow } from '@tm/domain';
import type { ChainSource, FetchedChain } from './cboe-options';

/**
 * Alpaca's option chain as the source of the daily options snapshot and the
 * live chain (ADR 0134, O-024), replacing CBOE's delayed file, which has sat
 * behind a Cloudflare block since 2026-11-20. It uses the real-time OPRA
 * feed through the app's Alpaca key (Algo Trader Plus since 2026-12-05), so
 * every row is tagged `opra`. Rows stored before then came from the free
 * indicative feed (derived from OPRA and modified) and keep their
 * `alpaca_indicative` tag.
 *
 * Per underlying: the chain snapshots (quotes, last trade, daily bar), 1,000
 * contracts a page, and the listed contracts (open interest with its date),
 * 10,000 a page. Probed on staging 2026-11-30: SPY 12,776 contracts in 15
 * calls, NKE 976 in 2.
 *
 * - Volume is the contract's daily bar only when that bar is from the same
 *   session as the quotes. Alpaca keeps a contract's last traded day's bar,
 *   which can be months old, so a contract that didn't trade counts as 0.
 * - Open interest comes with its own date, which lags a session or two;
 *   the date is stored on the row.
 * - Only standard contracts (root equal to the underlying, 100 shares) are
 *   kept, as in CBOE's file; adjusted ones after corporate actions are not.
 */

export class OptionsChainMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OptionsChainMissingError';
  }
}

interface Bar {
  v?: number | null;
  t?: string | null;
}
interface Snapshot {
  latestQuote?: {
    bp?: number | null;
    ap?: number | null;
    bs?: number | null;
    as?: number | null;
    t?: string | null;
  } | null;
  latestTrade?: { p?: number | null; t?: string | null } | null;
  dailyBar?: Bar | null;
  greeks?: {
    delta?: number | null;
    gamma?: number | null;
    vega?: number | null;
    theta?: number | null;
    rho?: number | null;
  } | null;
  impliedVolatility?: number | null;
}
interface Contract {
  symbol: string;
  root_symbol?: string | null;
  expiration_date: string;
  type: string;
  strike_price: string;
  multiplier?: string | null;
  open_interest?: string | null;
  open_interest_date?: string | null;
}

/** Pages are capped so a runaway token can't loop: 60 × 1,000 contracts. */
const MAX_PAGES = 60;
/** Contracts listed out to this date, i.e. every listed expiry. */
const FAR_EXPIRY = '2035-12-31';

const fin = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function alpacaChainSource(client: AlpacaClient): ChainSource {
  return {
    source: 'alpaca',
    feed: 'opra',
    async chain(symbol): Promise<FetchedChain> {
      const underlying = symbol.toUpperCase();
      const snaps = new Map<string, Snapshot>();
      let token: string | undefined;
      let pages = 0;
      do {
        const r = await client.data<{
          snapshots?: Record<string, Snapshot> | null;
          next_page_token?: string | null;
        }>(`/v1beta1/options/snapshots/${encodeURIComponent(underlying)}`, {
          feed: 'opra',
          limit: 1000,
          page_token: token,
        });
        for (const [k, v] of Object.entries(r.snapshots ?? {})) if (v) snaps.set(k, v);
        token = r.next_page_token ?? undefined;
      } while (token && ++pages < MAX_PAGES);

      const contracts = new Map<string, Contract>();
      let ctoken: string | undefined;
      let cpages = 0;
      do {
        const r = await client.trading<{
          option_contracts?: Contract[] | null;
          next_page_token?: string | null;
        }>('GET', '/v2/options/contracts', {
          query: {
            underlying_symbols: underlying,
            status: 'active',
            expiration_date_lte: FAR_EXPIRY,
            limit: 10_000,
            page_token: ctoken,
          },
        });
        for (const c of r.option_contracts ?? []) contracts.set(c.symbol, c);
        ctoken = r.next_page_token ?? undefined;
      } while (ctoken && ++cpages < MAX_PAGES);

      return buildAlpacaChain(underlying, snaps, contracts);
    },
  };
}

/** Turns Alpaca's snapshots and contracts into the stored chain shape. */
export function buildAlpacaChain(
  underlying: string,
  snaps: ReadonlyMap<string, Snapshot>,
  contracts: ReadonlyMap<string, Contract>,
): FetchedChain {
  const quoteTimes = [...snaps.values()]
    .map((s) => s.latestQuote?.t)
    .filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)))
    .sort();
  const fileTimestamp = quoteTimes.at(-1);
  if (snaps.size === 0 || !fileTimestamp)
    throw new OptionsChainMissingError(`Alpaca has no option chain for ${underlying}`);
  const session = nyDate(fileTimestamp);

  // OCC roots drop the class dot: BRK.B's contracts are BRKB…
  const occRoot = underlying.replace(/\./g, '');
  const rows: CboeOptionRow[] = [];
  let skipped = 0;
  for (const occ of new Set([...snaps.keys(), ...contracts.keys()])) {
    const c = contracts.get(occ);
    const parsed = parseOccSymbol(occ);
    const root = (c?.root_symbol ?? parsed?.root)?.replace(/\./g, '');
    const multiplier = c?.multiplier ? Number(c.multiplier) : 100;
    if (root !== occRoot || multiplier !== 100) continue; // adjusted contract
    const expiry = c?.expiration_date ?? parsed?.expiry;
    const strike = c ? Number(c.strike_price) : parsed?.strike;
    const right = c
      ? c.type === 'put'
        ? 'put'
        : c.type === 'call'
          ? 'call'
          : undefined
      : parsed?.right;
    if (!expiry || !strike || !(strike > 0) || !right) {
      skipped++;
      continue;
    }
    const s = snaps.get(occ);
    const q = s?.latestQuote;
    let bid = fin(q?.bp);
    let ask = fin(q?.ap);
    // Alpaca sends 0 for a missing side; store it as missing, as CBOE's nulls.
    if (bid !== null && bid <= 0) bid = null;
    if (ask !== null && ask <= 0) ask = null;
    if (bid !== null && ask !== null && ask < bid) {
      skipped++;
      continue;
    }
    const bar = s?.dailyBar;
    const traded = bar?.t && nyDate(bar.t) === session ? fin(bar.v) : null;
    const oi = c?.open_interest == null ? null : Number(c.open_interest);
    const g = s?.greeks;
    rows.push({
      occSymbol: occ,
      expiry,
      strike,
      right,
      bid,
      bidSize: fin(q?.bs),
      ask,
      askSize: fin(q?.as),
      last: fin(s?.latestTrade?.p),
      volume: s ? Math.round(traded ?? 0) : null,
      openInterest: oi !== null && Number.isFinite(oi) ? Math.round(oi) : null,
      openInterestDate: oi !== null ? (c?.open_interest_date ?? null) : null,
      iv: fin(s?.impliedVolatility),
      delta: fin(g?.delta),
      gamma: fin(g?.gamma),
      vega: fin(g?.vega),
      theta: fin(g?.theta),
      rho: fin(g?.rho),
      theo: null,
    });
  }
  rows.sort((a, b) =>
    a.expiry === b.expiry
      ? a.strike === b.strike
        ? a.right.localeCompare(b.right)
        : a.strike - b.strike
      : a.expiry.localeCompare(b.expiry),
  );
  const digest = createHash('sha256')
    .update(
      rows.map((r) => `${r.occSymbol}|${r.bid}|${r.ask}|${r.volume}|${r.openInterest}`).join('\n'),
    )
    .digest('hex')
    .slice(0, 16);
  const chain: CboeChain = { fileTimestamp, rows, skipped };
  return { chain, dataVersion: `alpaca-${digest}` };
}
