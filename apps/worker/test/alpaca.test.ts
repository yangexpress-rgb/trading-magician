import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  createCredential,
  createFeed,
  eq,
  generateCredentialKeyPair,
  getInstrumentLookup,
  listTenantInstruments,
  loadRouting,
  provisionWorkspace,
  registerInstrument,
  requestInstrumentLookup,
  schema,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaProvider } from '../src/alpaca';
import { runInstrumentLookups } from '../src/instrument-lookups';
import { demoProvider, type ProviderRegistry } from '../src/providers';
import { createRoutedHistory } from '../src/routed-history';
import { createRoutedQuotes } from '../src/routed-quotes';
import { resolveStockSymbols } from '../src/universes';

/**
 * Alpaca through the worker (ADR 0017), against the fake: symbol lookups
 * register real instruments, and their prices and bars follow the routes.
 */

let t: TestDatabase;
let userA: string;
let userB: string;
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Tuesday 2026-10-06, 11:00 New York. */
const NOW = new Date('2026-10-06T15:00:00Z');
const fake = new FakeAlpaca({ now: () => NOW });
const providers: ProviderRegistry = {
  demo: demoProvider(
    (now) => createDemoLiveFeed({ now }),
    (now) => createDemoHistoryProvider({ now }),
  ),
  alpaca: alpacaProvider({
    fetch: fake.fetch,
    fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
  }),
};
const lookups = () =>
  runInstrumentLookups({
    db: t.worker.db,
    providers,
    privateKey: keys.privateKey,
    logger: quiet,
    now: () => NOW,
  });
const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const asWorker = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.worker.db, { userId }, fn);

async function createUser(email: string) {
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Alpaca', email })
    .returning({ id: schema.users.id });
  await provisionWorkspace(t.app.db, { userId: row!.id, displayName: 'Alpaca' });
  return row!.id;
}

async function connectAlpaca(userId: string, secretKey = fake.credentials.secretKey) {
  return as(userId, async (tx) => {
    const credential = await createCredential(tx, {
      userId,
      provider: 'alpaca',
      label: 'Alpaca paper',
      fields: { keyId: fake.credentials.keyId, secretKey },
      publicKey: keys.publicKey,
    });
    const feed = await createFeed(tx, {
      userId,
      name: 'Alpaca prices',
      provider: 'alpaca',
      credentialId: credential.id,
      assetClasses: ['stock', 'etf'],
    });
    // Adding the feed routes US stocks and ETFs to it.
    return feed;
  });
}

async function lookUp(userId: string, symbol: string) {
  const started = await as(userId, (tx) => requestInstrumentLookup(tx, { userId, symbol }));
  await lookups();
  return as(userId, (tx) => getInstrumentLookup(tx, started.id));
}

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('alpaca-a@example.test');
  userB = await createUser('alpaca-b@example.test');
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('instrument lookups', () => {
  it('asks for a US data feed first', async () => {
    const result = await lookUp(userB, 'ztsta');
    expect(result).toMatchObject({ symbol: 'ZTSTA', status: 'failed', instrument: null });
    expect(result.message).toMatch(/Add a data feed for US stocks/);
  });

  it('finds a US stock through the Alpaca feed and keeps it private to the tenant', async () => {
    await connectAlpaca(userA);
    const found = await lookUp(userA, 'ZTSTA');
    expect(found).toMatchObject({
      status: 'found',
      instrument: { symbol: 'ZTSTA', assetClass: 'stock', venue: 'NASDAQ' },
    });
    const [row] = await t.owner.db
      .select()
      .from(schema.instruments)
      .where(eq(schema.instruments.id, found.instrument!.id));
    expect(row).toMatchObject({
      isDemo: false,
      currency: 'USD',
      providerIds: { alpaca: expect.any(String) },
    });

    expect((await as(userA, (tx) => listTenantInstruments(tx))).map((i) => i.symbol)).toContain(
      'ZTSTA',
    );
    expect((await as(userB, (tx) => listTenantInstruments(tx))).map((i) => i.symbol)).not.toContain(
      'ZTSTA',
    );

    // Looking it up again reuses the same instrument.
    const again = await lookUp(userA, 'ZTSTA');
    expect(again.instrument?.id).toBe(found.instrument!.id);
    expect((await lookUp(userA, 'ZTSTX')).instrument).toMatchObject({ assetClass: 'etf' });
  });

  it('says when nothing trades under a symbol, and refuses nonsense', async () => {
    const missing = await lookUp(userA, 'NOSUCH');
    expect(missing).toMatchObject({ status: 'not_found' });
    expect(missing.message).toBe('No US stock or ETF matches “NOSUCH”.');
    await expect(
      as(userA, (tx) => requestInstrumentLookup(tx, { userId: userA, symbol: '../etc' })),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('searches company names when nothing trades as what was typed', async () => {
    const byName = await lookUp(userA, 'beta');
    expect(byName).toMatchObject({
      status: 'not_found',
      instrument: null,
      candidates: [{ symbol: 'ZTSTB', displayName: 'Test Beta Corp. Common Stock', venue: 'NYSE' }],
    });
    expect(byName.message).toMatch(/Did you mean/);
    // Words in any case, company suffixes ignored, and names with spaces are fine.
    const words = await lookUp(userA, 'test broad market');
    expect(words.candidates.map((c) => c.symbol)).toEqual(['ZTSTX']);
    // A symbol prefix lists every match, best first; none is registered until picked.
    const prefix = await lookUp(userA, 'ZTST');
    expect(prefix.candidates.map((c) => c.symbol)).toEqual(['ZTSTA', 'ZTSTB', 'ZTSTX']);
  });

  it('reports a refused key without showing it', async () => {
    const user = await createUser('alpaca-c@example.test');
    await connectAlpaca(user, 'a-wrong-secret-value-0000000000');
    const failed = await lookUp(user, 'ZTSTB');
    expect(failed.status).toBe('failed');
    expect(failed.message).toMatch(/refused its API key/);
    expect(JSON.stringify(failed)).not.toContain('a-wrong-secret');
  });

  it('lets only the worker register instruments, never on the demo venue', async () => {
    const instrument = {
      assetClass: 'stock' as const,
      symbol: 'ZZZZ',
      venue: 'NASDAQ',
      displayName: 'Nope',
      provider: 'alpaca',
      providerId: 'x',
    };
    await expect(as(userA, (tx) => registerInstrument(tx, instrument))).rejects.toThrow();
    await expect(
      asWorker(userA, (tx) => registerInstrument(tx, { ...instrument, venue: 'DEMO' })),
    ).rejects.toThrow();
  });
});

describe('routing a real instrument', () => {
  it('prices and bars a looked-up instrument through the Alpaca feed', async () => {
    const found = await lookUp(userA, 'ZTSTB');
    const instrument = found.instrument!;
    const quote = await asWorker(userA, async (tx) =>
      createRoutedQuotes({
        tx,
        userId: userA,
        now: NOW,
        routing: await loadRouting(tx),
        providers,
        privateKey: keys.privateKey,
        logger: quiet,
      }).latestQuote({ instrumentId: instrument.id, symbol: instrument.symbol }),
    );
    expect(quote).toMatchObject({ source: 'alpaca-iex', marketOpen: true, symbol: 'ZTSTB' });

    const history = createRoutedHistory({
      inTenant: (fn) => withTenant(t.worker.db, { userId: userA }, fn),
      userId: userA,
      now: () => NOW,
      providers,
      privateKey: keys.privateKey,
    });
    const { bars, dataVersion, warnings } = await history.getBars({
      instrumentId: instrument.id,
      symbol: instrument.symbol,
      assetClass: 'stock',
      interval: '1d',
      from: '2026-09-01',
      to: '2026-09-30',
      adjustment: 'split_and_dividend',
      session: 'regular',
    });
    expect(bars).toHaveLength(21);
    expect(dataVersion).toMatch(/^alpaca-sip-/);
    expect(warnings.join(' ')).not.toMatch(/IEX/); // SIP feed (N609)
  });

  it('puts a member company together from its tickers, or reads it by ticker for the companion (N882)', async () => {
    const [row] = await t.owner.db
      .insert(schema.instruments)
      .values({
        assetClass: 'stock',
        kind: 'tradable',
        symbol: 'BBWI',
        tickSize: '0.01',
        venue: 'NYSE',
        displayName: 'Bath & Body Works',
        currency: 'USD',
      })
      .returning({ id: schema.instruments.id });
    const asked = async (byTicker: boolean) => {
      const from = fake.requests.length;
      await createRoutedHistory({
        inTenant: (fn) => withTenant(t.worker.db, { userId: userA }, fn),
        userId: userA,
        now: () => NOW,
        providers,
        privateKey: keys.privateKey,
        byTicker,
      })
        .getBars({
          instrumentId: row!.id,
          symbol: 'BBWI',
          assetClass: 'stock',
          interval: '1d',
          from: '2021-07-01',
          to: '2021-09-30',
          adjustment: 'split_and_dividend',
          session: 'regular',
        })
        .catch(() => undefined);
      const urls = fake.requests.slice(from).map((r) => JSON.stringify(r));
      return { lb: urls.some((u) => /[=/]LB\b/.test(u)), n: urls.length };
    };
    expect(await asked(false)).toMatchObject({ lb: true });
    const plain = await asked(true);
    expect(plain.n).toBeGreaterThan(0);
    expect(plain.lb).toBe(false);
  });

  it('prices many instruments in one request, and bars them in one (ADR 0087)', async () => {
    const a = (await lookUp(userA, 'ZTSTA')).instrument!;
    const b = (await lookUp(userA, 'ZTSTB')).instrument!;
    const refs = [a, b].map((i) => ({ instrumentId: i.id, symbol: i.symbol }));
    const before = fake.requests.length;
    const [qa, qb] = await asWorker(userA, async (tx) => {
      const quotes = createRoutedQuotes({
        tx,
        userId: userA,
        now: NOW,
        routing: await loadRouting(tx),
        providers,
        privateKey: keys.privateKey,
        logger: quiet,
      });
      await quotes.prefetch(refs);
      return [await quotes.latestQuote(refs[0]!), await quotes.latestQuote(refs[1]!)];
    });
    const sent = fake.requests.slice(before).map((r) => new URL(r.url).pathname);
    expect(sent).toEqual(['/v2/stocks/snapshots']);
    expect(qa).toMatchObject({ symbol: 'ZTSTA', source: 'alpaca-iex' });
    expect(qb).toMatchObject({ symbol: 'ZTSTB', source: 'alpaca-iex' });

    const history = createRoutedHistory({
      inTenant: (fn) => withTenant(t.worker.db, { userId: userA }, fn),
      userId: userA,
      now: () => NOW,
      providers,
      privateKey: keys.privateKey,
    });
    const req = (i: typeof a) => ({
      instrumentId: i.id,
      symbol: i.symbol,
      assetClass: 'stock',
      interval: '1d' as const,
      from: '2026-09-01',
      to: '2026-09-30',
      adjustment: 'split_and_dividend' as const,
      session: 'regular' as const,
    });
    const mid = fake.requests.length;
    const [ba, bb] = await history.getBarsMany!([req(a), req(b)]);
    expect(fake.requests.slice(mid).filter((r) => r.url.includes('/v2/stocks/bars'))).toHaveLength(
      1,
    );
    expect(ba).toEqual(await history.getBars(req(a)));
    expect(bb).toEqual(await history.getBars(req(b)));
  });

  it('still bars demo instruments from the demo feed', async () => {
    const [demoA] = await t.owner.db
      .select()
      .from(schema.instruments)
      .where(eq(schema.instruments.symbol, 'DEMO-A'));
    const history = createRoutedHistory({
      inTenant: (fn) => withTenant(t.worker.db, { userId: userA }, fn),
      userId: userA,
      now: () => NOW,
      providers,
      privateKey: keys.privateKey,
    });
    const { dataVersion } = await history.getBars({
      instrumentId: demoA!.id,
      symbol: 'DEMO-A',
      assetClass: 'stock',
      interval: '1d',
      from: '2026-09-01',
      to: '2026-09-30',
      adjustment: 'none',
      session: 'regular',
    });
    expect(dataVersion).not.toMatch(/alpaca/);
  });
});

describe('delisted former index members (N770)', () => {
  it('registers a delisted stock only when the membership history asks for it', async () => {
    fake.addInactiveAsset('ATVI', 'Activision Blizzard, Inc. Common Stock', 'NASDAQ');
    const resolve = (former: boolean) =>
      resolveStockSymbols(
        {
          db: t.worker.db,
          userId: userA,
          providers,
          privateKey: keys.privateKey,
          now: () => NOW,
          former,
        },
        ['ZTSTA', 'ATVI', 'NOSUCH'],
      );
    // A Selection universe or a person's lookup never finds it.
    const today = await resolve(false);
    expect([...today.keys()].sort()).toEqual(['ZTSTA']);
    expect((await lookUp(userA, 'ATVI')).status).toBe('not_found');
    // The stored membership history does, so back tests read its old bars.
    const history = await resolve(true);
    expect([...history.keys()].sort()).toEqual(['ATVI', 'ZTSTA']);
    const [row] = await t.owner.db
      .select()
      .from(schema.instruments)
      .where(eq(schema.instruments.id, history.get('ATVI')!));
    expect(row).toMatchObject({ symbol: 'ATVI', venue: 'NASDAQ', assetClass: 'stock' });
  });

  it('registers one Alpaca keeps bars for but no asset record (N773)', async () => {
    fake.addBarsOnly('SGEN');
    const found = await resolveStockSymbols(
      {
        db: t.worker.db,
        userId: userA,
        providers,
        privateKey: keys.privateKey,
        now: () => NOW,
        former: true,
      },
      ['SGEN', 'NOBARS'],
    );
    // A symbol with neither a record nor bars stays unpriced.
    expect([...found.keys()]).toEqual(['SGEN']);
    const [row] = await t.owner.db
      .select()
      .from(schema.instruments)
      .where(eq(schema.instruments.id, found.get('SGEN')!));
    expect(row).toMatchObject({ symbol: 'SGEN', venue: 'US', displayName: 'SGEN' });
  });

  it('registers a company whose ticker is another company’s now by its own name (N880)', async () => {
    fake.addBarsOnly('DD');
    const found = await resolveStockSymbols(
      {
        db: t.worker.db,
        userId: userA,
        providers,
        privateKey: keys.privateKey,
        now: () => NOW,
        former: true,
      },
      ['DD.2017'],
    );
    const [row] = await t.owner.db
      .select()
      .from(schema.instruments)
      .where(eq(schema.instruments.id, found.get('DD.2017')!));
    expect(row).toMatchObject({
      symbol: 'DD.2017',
      displayName: 'E. I. du Pont de Nemours (to August 2017)',
    });
  });
});
