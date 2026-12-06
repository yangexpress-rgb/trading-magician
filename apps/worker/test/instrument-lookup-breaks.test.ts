import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  createCredential,
  createFeed,
  eq,
  generateCredentialKeyPair,
  getInstrumentLookup,
  provisionWorkspace,
  requestInstrumentLookup,
  schema,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaProvider } from '../src/alpaca';
import { LOOKUPS, runInstrumentLookups } from '../src/instrument-lookups';
import type { ProviderRegistry } from '../src/providers';

/**
 * N632: a lookup that breaks in a way the worker did not plan for, such as a
 * listing the database refuses, used to roll back, stay pending and stop the
 * rest of its batch every time it was claimed. Five of those and the person
 * could add nothing ("Wait for your other lookups to finish").
 */

let t: TestDatabase;
let user: string;
const keys = generateCredentialKeyPair();
const NOW = new Date('2026-10-06T15:00:00Z');
const fake = new FakeAlpaca({ now: () => NOW });
const alpaca = alpacaProvider({
  fetch: fake.fetch,
  fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
});
// XLF comes back with a venue the database refuses; anything else is fine.
const providers: ProviderRegistry = {
  alpaca: {
    ...alpaca,
    lookup: async (_ctx, symbol) => ({
      assetClass: 'etf',
      symbol,
      venue: symbol === 'XLF' ? 'not a venue' : 'ARCA',
      displayName: `${symbol} fund`,
      providerId: symbol,
    }),
  },
};
const warnings: string[] = [];
const logger = {
  info: () => undefined,
  warn: (_o: unknown, msg?: string) => {
    warnings.push(msg ?? '');
  },
};
const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId: user }, fn);
const run = () =>
  runInstrumentLookups({ db: t.worker.db, providers, privateKey: keys.privateKey, logger });

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Lookups', email: 'lookups@example.test' })
    .returning({ id: schema.users.id });
  user = row!.id;
  await provisionWorkspace(t.app.db, { userId: user, displayName: 'Lookups' });
  await as(async (tx) => {
    await tx.execute(
      "delete from data_route; delete from data_feed_connection where provider = 'demo'",
    );
    const credential = await createCredential(tx, {
      userId: user,
      provider: 'alpaca',
      label: 'Alpaca paper',
      fields: fake.credentials,
      publicKey: keys.publicKey,
    });
    await createFeed(tx, {
      userId: user,
      name: 'Alpaca',
      provider: 'alpaca',
      credentialId: credential.id,
      assetClasses: ['stock', 'etf'],
    });
  });
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('a lookup that breaks', () => {
  it('does not stop the rest of its batch, and fails once its attempts are spent', async () => {
    const bad = await as((tx) => requestInstrumentLookup(tx, { userId: user, symbol: 'XLF' }));
    const good = await as((tx) => requestInstrumentLookup(tx, { userId: user, symbol: 'XLE' }));

    await run();
    expect((await as((tx) => getInstrumentLookup(tx, good.id))).status).toBe('found');
    expect((await as((tx) => getInstrumentLookup(tx, bad.id))).status).toBe('pending');
    expect(warnings).toContain('instrument lookup broke');

    // Each claim spends an attempt; let the lease lapse instead of waiting for it.
    for (let i = 1; i < LOOKUPS.maxAttempts; i += 1) {
      await t.owner.db
        .update(schema.instrumentLookups)
        .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.instrumentLookups.id, bad.id));
      await run();
    }
    const failed = await as((tx) => getInstrumentLookup(tx, bad.id));
    expect(failed.status).toBe('failed');
    expect(failed.message).toBe('Could not look up XLF. Try again later.');
  });
});
