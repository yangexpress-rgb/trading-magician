import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  failSignIn,
  openSignIn,
  receiveSignInCode,
  saveSignInToken,
  signInSummary,
  SignInError,
  startSignIn,
} from '../src/broker-sign-in';
import { createPlatform } from '../src/brokers';
import type { Transaction } from '../src/client';
import { createCredential } from '../src/credentials';
import { provisionWorkspace } from '../src/provision';
import { brokerConnections, credentials, users } from '../src/schema';
import { generateCredentialKeyPair } from '../src/sealed';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

// N957 (ADR 0240): a TradeStation platform's sign-in.

const CLIENT_ID = 'ts-client-id-0001';
const CLIENT_SECRET = 'ts-client-secret-very-private-9876';
const CODE = 'authorization-code-from-tradestation';
const REFRESH = 'refresh-token-from-tradestation';
const REDIRECT = 'https://app.example.test/api/integrations/tradestation/callback';

let t: TestDatabase;
let userA: string;
let userB: string;
let platformId: string;
const keys = generateCredentialKeyPair();
const now = new Date('2027-01-02T15:00:00Z');

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const asWorker = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.worker.db, { userId }, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert failed');
  return row.id;
}

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('ts-a@example.test');
  userB = await createUser('ts-b@example.test');
  for (const userId of [userA, userB]) {
    await provisionWorkspace(t.app.db, { userId, displayName: 'Test' });
  }
  const key = await as(userA, (tx) =>
    createCredential(tx, {
      userId: userA,
      provider: 'tradestation',
      label: 'TradeStation key',
      fields: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      publicKey: keys.publicKey,
    }),
  );
  const platform = await as(userA, (tx) =>
    createPlatform(tx, {
      userId: userA,
      name: 'TradeStation SIM',
      provider: 'tradestation',
      credentialId: key.id,
    }),
  );
  platformId = platform.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('TradeStation sign-in', () => {
  it('keeps the client id readable and the secret sealed', async () => {
    const [row] = await as(userA, (tx) =>
      tx
        .select({ publicFields: credentials.publicFields, hint: credentials.hint })
        .from(credentials),
    );
    expect(row?.publicFields).toEqual({ clientId: CLIENT_ID });
    expect(JSON.stringify(row)).not.toContain(CLIENT_SECRET);
  });

  it('starts with a fresh state and the key’s client id', async () => {
    const start = await as(userA, (tx) =>
      startSignIn(tx, { userId: userA, platformId, redirectUri: REDIRECT, now }),
    );
    expect(start.clientId).toBe(CLIENT_ID);
    expect(start.state.length).toBeGreaterThanOrEqual(40);
    expect((await as(userA, (tx) => signInSummary(tx, platformId))).status).toBe('waiting');
  });

  it('refuses a state it did not send, one that expired, and another person’s', async () => {
    const start = await as(userA, (tx) =>
      startSignIn(tx, { userId: userA, platformId, redirectUri: REDIRECT, now }),
    );
    const receive = (userId: string, state: string, at: Date) =>
      as(userId, (tx) =>
        receiveSignInCode(tx, { userId, state, code: CODE, publicKey: keys.publicKey, now: at }),
      );
    await expect(receive(userA, 'made-up-state', now)).rejects.toBeInstanceOf(SignInError);
    await expect(
      receive(userA, start.state, new Date(now.getTime() + 11 * 60_000)),
    ).rejects.toThrow(/took too long/);
    await expect(receive(userB, start.state, now)).rejects.toThrow(/not started here/);
  });

  it('seals the code, asks for a check, and lets only the worker open it', async () => {
    const start = await as(userA, (tx) =>
      startSignIn(tx, { userId: userA, platformId, redirectUri: REDIRECT, now }),
    );
    await as(userA, (tx) =>
      tx
        .update(brokerConnections)
        .set({ checkRequestedAt: null })
        .where(eq(brokerConnections.id, platformId)),
    );
    const got = await as(userA, (tx) =>
      receiveSignInCode(tx, {
        userId: userA,
        state: start.state,
        code: CODE,
        publicKey: keys.publicKey,
        now,
      }),
    );
    expect(got.platformId).toBe(platformId);
    // The state works once only.
    await expect(
      as(userA, (tx) =>
        receiveSignInCode(tx, {
          userId: userA,
          state: start.state,
          code: CODE,
          publicKey: keys.publicKey,
          now,
        }),
      ),
    ).rejects.toBeInstanceOf(SignInError);
    const [platform] = await as(userA, (tx) =>
      tx
        .select({ at: brokerConnections.checkRequestedAt })
        .from(brokerConnections)
        .where(eq(brokerConnections.id, platformId)),
    );
    expect(platform?.at).not.toBeNull();
    // The web login cannot read the sealed code.
    await expect(
      as(userA, (tx) => tx.execute(sql`select code_ciphertext from broker_sign_in`)),
    ).rejects.toThrow();
    const opened = await asWorker(userA, (tx) =>
      openSignIn(tx, { userId: userA, platformId, privateKey: keys.privateKey }),
    );
    expect(opened.code).toBe(CODE);
    expect(opened.redirectUri).toBe(REDIRECT);
    expect(JSON.stringify(opened)).not.toContain(CODE);
  });

  it('stores the refresh token sealed and drops the code', async () => {
    await asWorker(userA, (tx) =>
      saveSignInToken(tx, {
        userId: userA,
        platformId,
        refreshToken: REFRESH,
        publicKey: keys.publicKey,
        now,
        fromCode: true,
      }),
    );
    const opened = await asWorker(userA, (tx) =>
      openSignIn(tx, { userId: userA, platformId, privateKey: keys.privateKey }),
    );
    expect(opened.code).toBeUndefined();
    expect(opened.refreshToken).toBe(REFRESH);
    const summary = await as(userA, (tx) => signInSummary(tx, platformId));
    expect(summary.status).toBe('signed_in');
    expect(summary.signedInAt).toEqual(now);
    // Another person sees no sign-in.
    expect((await as(userB, (tx) => signInSummary(tx, platformId))).status).toBe('none');
  });

  it('forgets the token when the sign-in stops working', async () => {
    await asWorker(userA, (tx) =>
      failSignIn(tx, { platformId, error: 'TradeStation no longer accepts this sign-in.' }),
    );
    const opened = await asWorker(userA, (tx) =>
      openSignIn(tx, { userId: userA, platformId, privateKey: keys.privateKey }),
    );
    expect(opened.refreshToken).toBeUndefined();
    expect((await as(userA, (tx) => signInSummary(tx, platformId))).status).toBe('failed');
  });

  it('goes with the platform’s key', async () => {
    await as(userA, (tx) =>
      tx
        .update(brokerConnections)
        .set({ credentialRef: null })
        .where(eq(brokerConnections.id, platformId)),
    );
    expect((await as(userA, (tx) => signInSummary(tx, platformId))).status).toBe('none');
  });
});
