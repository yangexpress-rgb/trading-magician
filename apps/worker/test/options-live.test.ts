import {
  addSeedUnderlyings,
  createFeed,
  latestSignalsBySymbol,
  registerInstrument,
  saveOptionSignal,
  getLiveChain,
  IntegrationError,
  provisionWorkspace,
  requestLiveChain,
  schema,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  bsmPrice,
  CboeOptionsFormatError,
  chainLiquidityWarning,
  expectedMoveCone,
  OPTIONS_DEFAULTS,
  pricedAtText,
  type CboeOptionRow,
  OPTION_SIGNAL_FIELDS,
  screenOptionColumns,
  type Bar,
  type OptionSignalValues,
} from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CboeOptionsRefusedError,
  CboeOptionsUnavailableError,
  cboeOptionsSource,
  type ChainSource,
} from '../src/options/cboe-options';
import { fakeCboeOptionsFetch } from '../src/options/cboe-options-fake';
import { answerLiveChains, buildLiveChain, type LiveChainOptions } from '../src/options/live-chain';
import type { MarketInputs } from '../src/options/market-inputs';

/**
 * The on-demand live chain (options data brief v2 §10 item 8, ADR 0048): the
 * app asks, the worker prices the chain with the app's own model and keeps
 * the view for 15 minutes; only computed values reach the view.
 */

let t: TestDatabase;
let userId: string;
const quiet = { info: () => undefined, warn: () => undefined };
const asUser = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

const NOW = new Date('2026-11-06T21:30:00Z');
const fake = cboeOptionsSource({
  fetch: fakeCboeOptionsFetch(
    () => NOW,
    () => 600,
  ),
});
/** CBOE answering one status to every request (no retry waits). */
const answering = (status: number) =>
  cboeOptionsSource({
    fetch: async () => new Response('<html>Attention Required! | Cloudflare</html>', { status }),
    sleep: async () => undefined,
  });
const chains: ChainSource = {
  source: 'cboe',
  feed: 'cboe',
  async chain(symbol) {
    if (symbol === 'ZZZZ') throw new CboeOptionsFormatError('CBOE has no options file for ZZZZ');
    if (symbol === 'NKE') return answering(403).chain(symbol);
    return fake.chain(symbol);
  },
};
const inputs: MarketInputs = {
  hasCloses: false,
  dailyBars: async (): Promise<Bar[]> => [],
  riskFreeRate: async () => 0.04,
};
const options = (): LiveChainOptions => ({
  db: t.worker.db,
  chains,
  inputs,
  logger: quiet,
  now: () => NOW,
});

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'l', email: 'options-live@example.test' })
    .returning({ id: schema.users.id });
  userId = user!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'L' });
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('what CBOE answered (O-024)', () => {
  it('reads 403 as a refusal and 404 as no file for the symbol', async () => {
    const refused = answering(403).chain('NKE');
    await expect(refused).rejects.toBeInstanceOf(CboeOptionsRefusedError);
    await expect(refused).rejects.toThrow('CBOE refused the request (403) for NKE');
    const missing = answering(404).chain('NKE');
    await expect(missing).rejects.toBeInstanceOf(CboeOptionsFormatError);
    await expect(missing).rejects.toThrow('CBOE has no options file for NKE');
  });

  it('keeps other failures as unavailable', async () => {
    await expect(answering(503).chain('NKE')).rejects.toBeInstanceOf(CboeOptionsUnavailableError);
    const unreachable = cboeOptionsSource({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
      sleep: async () => undefined,
    });
    await expect(unreachable.chain('NKE')).rejects.toThrow('CBOE could not be reached for NKE');
  });
});

describe('the live chain', () => {
  it('needs the options feed', async () => {
    await expect(asUser((tx) => requestLiveChain(tx, 'SPY'))).rejects.toBeInstanceOf(
      IntegrationError,
    );
    await asUser((tx) =>
      createFeed(tx, {
        userId,
        name: 'Alpaca indicative options (daily)',
        provider: 'cboe_options',
        assetClasses: ['stock', 'etf'],
      }),
    );
  });

  it("is computed by the worker and keeps the feed's quote but no source greek", async () => {
    const asked = await asUser((tx) => requestLiveChain(tx, 'spy'));
    expect(asked).toMatchObject({ symbol: 'SPY', status: 'pending', view: null });
    expect(await answerLiveChains(options())).toBe(1);
    const ready = await asUser((tx) => getLiveChain(tx, 'SPY'));
    expect(ready?.status).toBe('ready');
    const view = ready!.view!;
    expect(view.underlyingPrice).toBe(600);
    expect(view.priceSource).toBe('chain');
    expect(view.feed).toBe('cboe');
    expect(view.expiries.length).toBeGreaterThan(3);
    // The fake prices on a 20%+ smile, so the computed ATM IV is about 0.2.
    expect(view.values.iv30).toBeGreaterThan(0.15);
    expect(view.values.iv30).toBeLessThan(0.3);
    expect(view.values.expected_move_5d_pct).toBeCloseTo(view.values.iv30! * Math.sqrt(5 / 365), 9);
    const strike = view.expiries[0]!.strikes.find((s) => s.call?.iv != null)!;
    expect(strike.call!.delta).toBeGreaterThan(0);
    expect(JSON.stringify(view)).not.toMatch(/"last"|"theo"|"vega"|"theta"/);
    // Brief v0.2 step 0: the bid and ask reach the saved view, so its spreads are known.
    const quoted = view.expiries.flatMap((e) => e.strikes).find((s) => s.call?.bid != null)!;
    expect(quoted.call!.ask).toBeGreaterThan(quoted.call!.bid!);
    expect(quoted.call!.spreadPct).toBeGreaterThan(0);
    expect(expectedMoveCone(view).length).toBeGreaterThan(1);
  });

  it("names the source's feed: Alpaca's indicative chain is never shown as CBOE or OPRA (ADR 0134)", async () => {
    const view = await buildLiveChain(
      { ...options(), chains: { ...chains, source: 'alpaca', feed: 'alpaca_indicative' } },
      'SPY',
    );
    expect('error' in view).toBe(false);
    expect((view as { feed: string }).feed).toBe('alpaca_indicative');
  });

  it('reuses the view for 15 minutes, then refreshes it keeping the old one meanwhile', async () => {
    const again = await asUser((tx) => requestLiveChain(tx, 'SPY'));
    expect(again.status).toBe('ready');
    expect(await answerLiveChains(options())).toBe(0);
    await t.ownerSql`update option_live_chain set finished_at = now() - interval '16 minutes'`;
    const stale = await asUser((tx) => requestLiveChain(tx, 'SPY'));
    expect(stale.status).toBe('pending');
    expect(stale.view).not.toBeNull();
    expect(await answerLiveChains(options())).toBe(1);
  });

  it('says why a chain could not be had', async () => {
    await asUser((tx) => requestLiveChain(tx, 'ZZZZ'));
    await answerLiveChains(options());
    const failed = await asUser((tx) => getLiveChain(tx, 'ZZZZ'));
    expect(failed).toMatchObject({
      status: 'failed',
      message: 'CBOE has no options file for ZZZZ',
    });
  });

  it('says CBOE refused when it answers 403, not that the file is missing', async () => {
    await asUser((tx) => requestLiveChain(tx, 'NKE'));
    await answerLiveChains(options());
    const failed = await asUser((tx) => getLiveChain(tx, 'NKE'));
    expect(failed).toMatchObject({
      status: 'failed',
      message: 'CBOE refused the request (403) for NKE',
    });
  });

  it("keeps the app's login from writing the cache", async () => {
    await expect(
      asUser((tx) => tx.insert(schema.optionLiveChains).values({ symbol: 'QQQ' })),
    ).rejects.toThrow();
    await expect(asUser((tx) => requestLiveChain(tx, 'not a ticker!'))).rejects.toBeInstanceOf(
      IntegrationError,
    );
  });
});

describe("the chain is priced at the underlying's current delayed trade (N564, brief v0.2 D4)", () => {
  // NOW is 2026-11-06 16:30 New York; that Friday's regular session ran 14:30Z–21:00Z.
  const priced = (spot: LiveChainOptions['spot']) => buildLiveChain({ ...options(), spot }, 'SPY');

  it("uses a trade from the chain day's regular session, labelled with its feed and time", async () => {
    const view = await priced(async () => ({
      price: 612.34,
      time: '2026-11-06T20:59:00.000Z',
      feed: 'delayed_sip',
    }));
    if ('error' in view) throw new Error(view.error);
    expect(view.underlyingPrice).toBe(612.34);
    expect(view.priceSource).toBe('quote');
    expect(view.priceTime).toBe('2026-11-06T20:59:00.000Z');
    expect(view.priceFeed).toBe('delayed_sip');
    expect(pricedAtText(view)).toBe('$612.34 (delayed consolidated trade, 3:59 pm ET)');
  });

  it('labels an IEX trade as IEX', async () => {
    const view = await priced(async () => ({
      price: 611,
      time: '2026-11-06T18:00:00.000Z',
      feed: 'iex',
    }));
    if ('error' in view) throw new Error(view.error);
    expect(pricedAtText(view)).toBe('$611.00 (IEX trade, 1:00 pm ET)');
  });

  it('ignores an after-hours trade and a failed request, falling back to the chain price', async () => {
    for (const spot of [
      async () => ({ price: 640, time: '2026-11-06T21:20:00.000Z', feed: 'delayed_sip' as const }),
      async () => {
        throw new Error('Alpaca is down');
      },
      async () => undefined,
    ]) {
      const view = await priced(spot);
      if ('error' in view) throw new Error(view.error);
      expect(view.underlyingPrice).toBe(600);
      expect(view.priceSource).toBe('chain');
      expect(view.priceTime).toBeUndefined();
    }
  });
});

describe('the N511 wide-spread Start warning reads the saved chain (brief v0.2 step 0)', () => {
  // One expiry 30 days out, strikes 570–630, priced at 20% IV around 600, quoted with a spread
  // of `spread` × the mid: 35% (wide, still a usable quote) or 5% (tight).
  const EXPIRY = '2026-12-06';
  const quotedChain = (spread: number): ChainSource => ({
    source: 'alpaca',
    feed: 'alpaca_indicative',
    async chain() {
      const T = 30 / 365;
      const rows: CboeOptionRow[] = [];
      for (let K = 570; K <= 630; K += 5) {
        for (const right of ['call', 'put'] as const) {
          const mid = bsmPrice(right, { S: 600, K, T, r: 0.04, q: 0, sigma: 0.2 });
          rows.push({
            occSymbol: `SPY${right}${K}`,
            expiry: EXPIRY,
            strike: K,
            right,
            bid: Math.round(mid * (1 - spread / 2) * 100) / 100,
            bidSize: 10,
            ask: Math.round(mid * (1 + spread / 2) * 100) / 100,
            askSize: 10,
            last: null,
            volume: 100,
            openInterest: 1000,
            iv: null,
            delta: null,
            gamma: null,
            vega: null,
            theta: null,
            rho: null,
            theo: null,
          });
        }
      }
      return {
        chain: { fileTimestamp: NOW.toISOString(), rows, skipped: 0, underlyingPrice: 600 },
        dataVersion: `fixture-${spread}`,
      };
    },
  });
  const warningFor = async (spread: number) => {
    const view = await buildLiveChain({ ...options(), chains: quotedChain(spread) }, 'SPY');
    if ('error' in view) throw new Error(view.error);
    return chainLiquidityWarning({
      view,
      right: 'put',
      targetDte: 30,
      minDte: 7,
      delta: 0.3,
      maxSpreadPct: Number(OPTIONS_DEFAULTS.maxSpreadPct),
    });
  };

  it('fires on a genuinely wide chain', async () => {
    const warning = await warningFor(0.35);
    expect(warning).toMatch(/wider than the spread limit/);
    expect(warning).toMatch(/limit 30%/);
  });

  it('stays silent on a tight one', async () => {
    expect(await warningFor(0.05)).toBeUndefined();
  });
});

describe('the screener’s options columns (brief §10 item 9)', () => {
  it('read each recorded underlying’s latest daily signal, in screener units', async () => {
    const qqq = await t.worker.db.transaction((tx) =>
      registerInstrument(tx, {
        assetClass: 'etf',
        symbol: 'QQQ',
        venue: 'NASDAQ',
        displayName: 'Invesco QQQ Trust',
        provider: 'alpaca',
        providerId: 'qqq-live-test',
      }),
    );
    await addSeedUnderlyings(t.worker.db, [qqq]);
    const nulls = Object.fromEntries(
      OPTION_SIGNAL_FIELDS.map((f) => [f, null]),
    ) as OptionSignalValues;
    for (const [day, iv] of [
      ['2026-11-05', 0.18],
      ['2026-11-06', 0.21],
    ] as const) {
      await saveOptionSignal(t.worker.db, {
        underlyingId: qqq,
        asOfDate: day,
        values: {
          ...nulls,
          iv30: iv,
          iv_rank_252d: 42.5,
          expected_move_5d_pct: 0.0246,
          skew_30d: 0.031,
        },
        ivHistoryDays: 200,
        expiries: [],
        underlyingClose: 500,
        riskFreeRate: 0.04,
        dividendYield: 0,
        source: 'recorded',
        feed: 'cboe',
        computedAt: new Date(),
      });
    }
    const latest = await asUser((tx) => latestSignalsBySymbol(tx, '2026-10-20'));
    expect(latest.get('QQQ')?.date).toBe('2026-11-06');
    expect(screenOptionColumns(latest.get('QQQ')!.values)).toEqual({
      iv30Pct: 21,
      ivRank: 42.5,
      expectedMove1wPct: 2.46,
      ivRvRatio: null,
      skewPts: 3.1,
      termStructure: null,
      putCallOi: null,
    });
  });
});
