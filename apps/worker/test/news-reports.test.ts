import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  createCredential,
  createFeed,
  generateCredentialKeyPair,
  getNewsReport,
  instrumentForSymbol,
  provisionWorkspace,
  registerInstrument,
  requestNewsReport,
  schema,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaProvider } from '../src/alpaca';
import { runNewsReports } from '../src/news-reports';
import type { ProviderRegistry } from '../src/providers';

/** News for the ticker pop-up (N659, ADR 0180): queued per ticker, answered from Alpaca news. */

let t: TestDatabase;
let user: string;
let noFeed: string;
const keys = generateCredentialKeyPair();
const NOW = new Date('2026-12-08T15:00:00Z');
const fake = new FakeAlpaca({ now: () => NOW });
const providers: ProviderRegistry = {
  alpaca: alpacaProvider({
    fetch: fake.fetch,
    fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
  }),
};
const quiet = { info: () => undefined, warn: () => undefined };
const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const run = () =>
  runNewsReports({
    db: t.worker.db,
    providers,
    privateKey: keys.privateKey,
    logger: quiet,
    now: () => NOW,
  });

async function createUser(email: string, withAlpaca: boolean) {
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'News', email })
    .returning({ id: schema.users.id });
  const userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'News' });
  await as(userId, async (tx) => {
    await tx.execute(
      "delete from data_route; delete from data_feed_connection where provider = 'demo'",
    );
    if (!withAlpaca) return;
    const credential = await createCredential(tx, {
      userId,
      provider: 'alpaca',
      label: 'Alpaca paper',
      fields: fake.credentials,
      publicKey: keys.publicKey,
    });
    await createFeed(tx, {
      userId,
      name: 'Alpaca',
      provider: 'alpaca',
      credentialId: credential.id,
      assetClasses: ['stock', 'etf'],
    });
  });
  return userId;
}

beforeAll(async () => {
  t = await createTestDatabase();
  user = await createUser('news-a@example.test', true);
  noFeed = await createUser('news-b@example.test', false);
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('ticker news', () => {
  it('fetches the latest headlines from the Alpaca feed, newest first', async () => {
    const started = await as(user, (tx) => requestNewsReport(tx, { userId: user, symbol: 'aapl' }));
    expect(started.status).toBe('pending');
    expect(started.symbol).toBe('AAPL');
    await run();
    const done = await as(user, (tx) => getNewsReport(tx, started.id));
    expect(done.status).toBe('ready');
    expect(done.source).toBe('Alpaca');
    expect(done.articles?.map((a) => a.headline)).toEqual([
      'AAPL shares move on test news',
      'What analysts say about AAPL',
    ]);
    expect(done.articles?.[0]?.summary).toBe('A made-up summary about AAPL for tests.');
    expect(fake.requests.some((r) => r.url.includes('/v1beta1/news?symbols=AAPL'))).toBe(true);
  });

  it('hands back recent news instead of asking again', async () => {
    const first = await as(user, (tx) => requestNewsReport(tx, { userId: user, symbol: 'AAPL' }));
    expect(first.status).toBe('ready');
    const fresh = await as(user, (tx) =>
      requestNewsReport(tx, { userId: user, symbol: 'AAPL', fresh: true }),
    );
    expect(fresh.id).not.toBe(first.id);
  });

  it('says where news comes from when there is no Alpaca feed', async () => {
    const started = await as(noFeed, (tx) =>
      requestNewsReport(tx, { userId: noFeed, symbol: 'MSFT' }),
    );
    await run();
    const done = await as(noFeed, (tx) => getNewsReport(tx, started.id));
    expect(done.status).toBe('failed');
    expect(done.message).toMatch(/Alpaca data feed/);
  });

  it("keeps each person's news to themselves", async () => {
    const mine = await as(user, (tx) => requestNewsReport(tx, { userId: user, symbol: 'NVDA' }));
    await expect(as(noFeed, (tx) => getNewsReport(tx, mine.id))).rejects.toThrow(/No such news/);
  });

  it('refuses text that is not a ticker', async () => {
    await expect(
      as(user, (tx) => requestNewsReport(tx, { userId: user, symbol: 'not a ticker' })),
    ).rejects.toThrow(/not a US ticker/);
  });

  it('finds no instrument for a ticker nobody looked up', async () => {
    expect(await as(user, (tx) => instrumentForSymbol(tx, 'ZZZZ'))).toBeUndefined();
    expect(await as(user, (tx) => instrumentForSymbol(tx, 'bad ticker!'))).toBeUndefined();
  });
});

describe('the ticker pop-up instrument (N659)', () => {
  it('is the same for every member, whoever looked it up first', async () => {
    const instId = await withTenant(t.worker.db, { userId: noFeed }, (tx) =>
      registerInstrument(tx, {
        assetClass: 'stock',
        symbol: 'XYLT',
        venue: 'NYSE',
        displayName: 'Xylem test',
        provider: 'alpaca',
        providerId: 'XYLT',
      }),
    );
    const inst = { id: instId };
    await t.owner.db.insert(schema.instrumentLookups).values({
      userId: noFeed,
      symbol: 'XYLT',
      query: 'XYLT',
      status: 'found',
      instrumentId: inst!.id,
    });
    expect((await as(user, (tx) => instrumentForSymbol(tx, 'XYLT')))?.id).toBe(inst!.id);
    expect((await as(noFeed, (tx) => instrumentForSymbol(tx, 'XYLT')))?.id).toBe(inst!.id);
  });
});
