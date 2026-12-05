import { describe, expect, it } from 'vitest';
import type { AlpacaClient } from '@tm/alpaca';
import {
  alpacaChainSource,
  buildAlpacaChain,
  OptionsChainMissingError,
} from '../src/options/alpaca-chain';
import { permanentCboeError } from '../src/options/cboe-options';

// ADR 0134: Alpaca's option chain as the options snapshot source; OPRA feed since N609 (ADR 0160).
const QUOTE_T = '2026-11-30T21:00:00Z'; // 4:00 PM ET, session 2026-11-30

const snap = (over: Record<string, unknown> = {}) => ({
  latestQuote: { bp: 1.2, ap: 1.3, bs: 10, as: 12, t: QUOTE_T },
  latestTrade: { p: 1.25, t: '2026-11-30T20:59:00Z' },
  dailyBar: { v: 42, t: '2026-11-30T05:00:00Z' },
  greeks: { delta: 0.5, gamma: 0.02, vega: 0.1, theta: -0.03, rho: 0.01 },
  impliedVolatility: 0.22,
  ...over,
});
const contract = (symbol: string, over: Record<string, unknown> = {}) => ({
  symbol,
  root_symbol: 'NKE',
  expiration_date: '2026-12-18',
  type: /\d{6}P\d{8}$/.test(symbol) ? 'put' : 'call',
  strike_price: String(Number(symbol.slice(-8)) / 1000),
  multiplier: '100',
  open_interest: '150',
  open_interest_date: '2026-11-25',
  ...over,
});

const CALL = 'NKE261218C00070000';
const PUT = 'NKE261218P00070000';

describe('buildAlpacaChain', () => {
  it('maps quotes, same-session volume and dated open interest', () => {
    const { chain, dataVersion } = buildAlpacaChain(
      'NKE',
      new Map([[CALL, snap()]]),
      new Map([[CALL, contract(CALL)]]),
    );
    expect(chain.fileTimestamp).toBe(QUOTE_T);
    expect(chain.rows).toHaveLength(1);
    expect(chain.rows[0]).toMatchObject({
      occSymbol: CALL,
      expiry: '2026-12-18',
      strike: 70,
      right: 'call',
      bid: 1.2,
      ask: 1.3,
      volume: 42,
      openInterest: 150,
      openInterestDate: '2026-11-25',
      iv: 0.22,
    });
    expect(dataVersion).toMatch(/^alpaca-[0-9a-f]{16}$/);
  });

  it("counts an old daily bar as no volume today (Alpaca keeps the last traded day's bar)", () => {
    const { chain } = buildAlpacaChain(
      'NKE',
      new Map([[CALL, snap({ dailyBar: { v: 900, t: '2026-10-02T04:00:00Z' } })]]),
      new Map([[CALL, contract(CALL)]]),
    );
    expect(chain.rows[0]!.volume).toBe(0);
  });

  it('keeps a listed contract with no snapshot: open interest, no quotes, unknown volume', () => {
    const { chain } = buildAlpacaChain(
      'NKE',
      new Map([[CALL, snap()]]),
      new Map([
        [CALL, contract(CALL)],
        [PUT, contract(PUT, { open_interest: null, open_interest_date: null })],
      ]),
    );
    const put = chain.rows.find((r) => r.occSymbol === PUT)!;
    expect(put).toMatchObject({ right: 'put', bid: null, ask: null, volume: null });
    expect(put.openInterest).toBeNull();
    expect(put.openInterestDate).toBeNull();
  });

  it('stores a zero bid as missing and skips a crossed quote', () => {
    const { chain } = buildAlpacaChain(
      'NKE',
      new Map([
        [CALL, snap({ latestQuote: { bp: 0, ap: 0.05, t: QUOTE_T } })],
        [PUT, snap({ latestQuote: { bp: 2, ap: 1, t: QUOTE_T } })],
      ]),
      new Map([
        [CALL, contract(CALL)],
        [PUT, contract(PUT)],
      ]),
    );
    expect(chain.rows).toHaveLength(1);
    expect(chain.rows[0]).toMatchObject({ occSymbol: CALL, bid: null, ask: 0.05 });
    expect(chain.skipped).toBe(1);
  });

  it('drops adjusted contracts (other root or multiplier)', () => {
    const adj = 'NKE1261218C00070000';
    const { chain } = buildAlpacaChain(
      'NKE',
      new Map([
        [CALL, snap()],
        [adj, snap()],
      ]),
      new Map([
        [CALL, contract(CALL)],
        [adj, contract(adj, { root_symbol: 'NKE1', multiplier: '50' })],
      ]),
    );
    expect(chain.rows.map((r) => r.occSymbol)).toEqual([CALL]);
  });

  it("keeps a class share's contracts, whose OCC root drops the dot (BRK.B as BRKB)", () => {
    const occ = 'BRKB261218C00500000';
    const { chain } = buildAlpacaChain(
      'BRK.B',
      new Map([[occ, snap()]]),
      new Map([[occ, contract(occ, { root_symbol: 'BRKB' })]]),
    );
    expect(chain.rows.map((r) => r.occSymbol)).toEqual([occ]);
  });

  it('throws a permanent missing-chain error when Alpaca has no snapshots', () => {
    let err: unknown;
    try {
      buildAlpacaChain('ZZZZ', new Map(), new Map());
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OptionsChainMissingError);
    expect((err as Error).message).toBe('Alpaca has no option chain for ZZZZ');
    expect(permanentCboeError(err)).toBe(true);
  });
});

describe('alpacaChainSource', () => {
  it('pages snapshots and contracts on the OPRA feed, tagged opra', async () => {
    const dataCalls: Record<string, unknown>[] = [];
    const tradingCalls: Record<string, unknown>[] = [];
    const client = {
      async data(_path: string, query: Record<string, unknown>) {
        dataCalls.push(query);
        return query.page_token
          ? { snapshots: { [PUT]: snap() }, next_page_token: null }
          : { snapshots: { [CALL]: snap() }, next_page_token: 'p2' };
      },
      async trading(_m: string, _p: string, opts: { query: Record<string, unknown> }) {
        tradingCalls.push(opts.query);
        return { option_contracts: [contract(CALL), contract(PUT)], next_page_token: null };
      },
    } as unknown as AlpacaClient;
    const source = alpacaChainSource(client);
    expect(source).toMatchObject({ source: 'alpaca', feed: 'opra' });
    const { chain } = await source.chain('nke');
    expect(dataCalls).toHaveLength(2);
    expect(dataCalls[0]).toMatchObject({ feed: 'opra', limit: 1000 });
    expect(tradingCalls[0]).toMatchObject({ underlying_symbols: 'NKE', status: 'active' });
    expect(chain.rows.map((r) => r.occSymbol)).toEqual([CALL, PUT]);
  });
});
