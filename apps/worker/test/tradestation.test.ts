import {
  createCredential,
  eq,
  createPlatform,
  generateCredentialKeyPair,
  listPlatforms,
  provisionWorkspace,
  receiveSignInCode,
  schema,
  startSignIn,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import type { FetchLike } from '@tm/tradestation';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { tradeStationBrokerProvider, TradeStationSessions } from '../src/tradestation';

/**
 * A TradeStation SIM platform through the worker (N957, ADR 0240), against a
 * fake TradeStation: the owner's code is exchanged on the platform's check,
 * the refresh token is kept sealed, and the SIM accounts are discovered.
 */

const CLIENT_ID = 'ts-client-0001';
const CLIENT_SECRET = 'fake-secret';
const CODE = 'code-from-the-sign-in-page';
const REDIRECT = 'https://app.example.test/api/integrations/tradestation/callback';

let t: TestDatabase;
let userId: string;
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** A small fake of signin.tradestation.com and sim-api.tradestation.com. */
const fake = {
  issued: 0,
  refreshes: 0,
  refusing: false,
  seen: [] as string[],
};
const fakeFetch: FetchLike = async (url, init) => {
  fake.seen.push(url);
  if (url === 'https://signin.tradestation.com/oauth/token') {
    const form = new URLSearchParams(String(init?.body));
    if (form.get('client_secret') !== CLIENT_SECRET || fake.refusing) {
      return Response.json({ error: 'invalid_grant' }, { status: 403 });
    }
    if (form.get('grant_type') === 'authorization_code') {
      if (form.get('code') !== CODE || form.get('redirect_uri') !== REDIRECT) {
        return Response.json({ error: 'invalid_grant' }, { status: 403 });
      }
      fake.issued += 1;
      return Response.json({
        access_token: `at-${fake.issued}`,
        refresh_token: 'rt-1',
        expires_in: 1200,
      });
    }
    fake.refreshes += 1;
    fake.issued += 1;
    return Response.json({ access_token: `at-${fake.issued}`, expires_in: 1200 });
  }
  if (url === 'https://sim-api.tradestation.com/v3/brokerage/accounts') {
    const auth = (init?.headers as Record<string, string>).authorization ?? '';
    if (!auth.startsWith('Bearer at-')) return Response.json({}, { status: 401 });
    return Response.json({
      Accounts: [
        { AccountID: 'SIM2468001M', AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
        { AccountID: '99887766', AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
      ],
    });
  }
  return Response.json({}, { status: 404 });
};

let worker: TradeStationSessions;
const brokers = (): BrokerRegistry => ({
  tradestation: tradeStationBrokerProvider({ fetch: fakeFetch }),
});
const checks = () =>
  runBrokerChecks({
    db: t.worker.db,
    brokers: brokers(),
    privateKey: keys.privateKey,
    logger: quiet,
    signIns: worker,
  });
const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'TS', email: 'ts@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'TS' });
  worker = new TradeStationSessions({
    db: t.worker.db,
    privateKey: keys.privateKey,
    publicKeyPem: keys.publicKey,
    fetch: fakeFetch,
  });
  await checks();
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('TradeStation SIM platform', () => {
  let platformId: string;

  it('asks the owner to sign in before anything else', async () => {
    const key = await as((tx) =>
      createCredential(tx, {
        userId,
        provider: 'tradestation',
        label: 'TradeStation key',
        fields: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
        publicKey: keys.publicKey,
      }),
    );
    const added = await as((tx) =>
      createPlatform(tx, {
        userId,
        name: 'TS SIM',
        provider: 'tradestation',
        credentialId: key.id,
      }),
    );
    platformId = added.id;
    expect(await checks()).toBe(1);
    const p = (await as(listPlatforms)).find((x) => x.id === platformId)!;
    expect(p.health).toBe('down');
    expect(p.lastError).toMatch(/Sign in with TradeStation/);
    expect(p.signIn?.status).toBe('none');
    expect(fake.seen).toHaveLength(0);
  });

  it('exchanges the code on the next check and lists only the SIM account', async () => {
    const start = await as((tx) =>
      startSignIn(tx, { userId, platformId, redirectUri: REDIRECT, now: new Date() }),
    );
    await as((tx) =>
      receiveSignInCode(tx, {
        userId,
        state: start.state,
        code: CODE,
        publicKey: keys.publicKey,
        now: new Date(),
      }),
    );
    expect(await checks()).toBe(1);
    const p = (await as(listPlatforms)).find((x) => x.id === platformId)!;
    expect(p.lastError).toBeNull();
    expect(p.health).toBe('healthy');
    expect(p.signIn?.status).toBe('signed_in');
    expect(p.accounts.map((a) => a.maskedExternalId)).toEqual(['••••001M']);
    expect(p.accounts[0]?.capabilities.shortSelling).toBe(false);
    expect(fake.issued).toBe(1);
  });

  it('renews from the sealed refresh token in a new worker', async () => {
    worker = new TradeStationSessions({
      db: t.worker.db,
      privateKey: keys.privateKey,
      publicKeyPem: keys.publicKey,
      fetch: fakeFetch,
    });
    await as((tx) =>
      tx
        .update(schema.brokerConnections)
        .set({ checkRequestedAt: new Date() })
        .where(eq(schema.brokerConnections.id, platformId)),
    );
    expect(await checks()).toBe(1);
    expect(fake.refreshes).toBe(1);
    const p = (await as(listPlatforms)).find((x) => x.id === platformId)!;
    expect(p.health).toBe('healthy');
  });

  it('asks for a new sign-in when TradeStation revokes it', async () => {
    worker = new TradeStationSessions({
      db: t.worker.db,
      privateKey: keys.privateKey,
      publicKeyPem: keys.publicKey,
      fetch: fakeFetch,
    });
    fake.refusing = true;
    await as((tx) =>
      tx
        .update(schema.brokerConnections)
        .set({ checkRequestedAt: new Date() })
        .where(eq(schema.brokerConnections.id, platformId)),
    );
    expect(await checks()).toBe(1);
    const p = (await as(listPlatforms)).find((x) => x.id === platformId)!;
    expect(p.health).toBe('down');
    expect(p.signIn?.status).toBe('failed');
    expect(p.lastError).toMatch(/Sign in with TradeStation again/);
  });
});
