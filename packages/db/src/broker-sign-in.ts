import { createHash, randomBytes } from 'node:crypto';
import { signsInWithOAuth } from '@tm/domain';
import { and, eq, gt } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { openSecretWith, sealSecret, type CredentialKey, type SealedSecret } from './sealed';
import { brokerConnections, brokerSignIns, credentials } from './schema';

/**
 * A platform's OAuth sign-in (N957, ADR 0240). The owner signs in himself on
 * the provider's page:
 *
 * 1. startSignIn (web) keeps a hash of a fresh state and gives the page's
 *    address its client id.
 * 2. receiveSignInCode (web, the callback) finds the platform by the state,
 *    seals the code with the worker's public key and asks for a check.
 * 3. The worker opens the code (openSignIn), exchanges it with the key's
 *    secret and seals the refresh token (saveSignInToken). Access tokens stay
 *    in the worker's memory.
 *
 * No value is ever returned to the web app, logged or written in the clear.
 */

export class SignInError extends Error {
  constructor(
    public readonly code: 'not_found' | 'bad_request' | 'conflict' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'SignInError';
  }
}

/** How long the provider's page may take: the owner signs in and comes back. */
export const SIGN_IN_STATE_MINUTES = 10;

const hashOf = (state: string) => createHash('sha256').update(state).digest('hex');
const aadOf = (userId: string, platformId: string, part: 'code' | 'token') =>
  `${userId}:${platformId}:sign-in:${part}`;

export interface SignInStart {
  state: string;
  clientId: string;
  provider: string;
  environment: 'paper' | 'live';
}

export async function startSignIn(
  tx: Transaction,
  input: { userId: string; platformId: string; redirectUri: string; now: Date },
): Promise<SignInStart> {
  const [row] = await tx
    .select({
      provider: brokerConnections.provider,
      environment: brokerConnections.environment,
      publicFields: credentials.publicFields,
    })
    .from(brokerConnections)
    .leftJoin(credentials, eq(credentials.id, brokerConnections.credentialRef))
    .where(eq(brokerConnections.id, input.platformId));
  if (!row) throw new SignInError('not_found', 'Trading platform not found');
  if (!signsInWithOAuth(row.provider)) {
    throw new SignInError('bad_request', 'This platform signs in with its API key alone');
  }
  const clientId = (row.publicFields as Record<string, string> | null)?.clientId;
  if (!clientId) throw new SignInError('conflict', 'Add the platform’s API key first');
  const state = randomBytes(32).toString('base64url');
  const values = {
    status: 'waiting',
    stateHash: hashOf(state),
    stateExpiresAt: new Date(input.now.getTime() + SIGN_IN_STATE_MINUTES * 60_000),
    redirectUri: input.redirectUri,
    lastError: null,
  };
  await tx
    .insert(brokerSignIns)
    .values({ brokerConnectionId: input.platformId, userId: input.userId, ...values })
    .onConflictDoUpdate({ target: brokerSignIns.brokerConnectionId, set: values });
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'broker.sign_in_started',
    resourceType: 'broker_connection',
    resourceId: input.platformId,
    context: { provider: row.provider, environment: row.environment },
  });
  return { state, clientId, provider: row.provider, environment: row.environment };
}

/** The callback: seals the code for the worker and returns the platform it belongs to. */
export async function receiveSignInCode(
  tx: Transaction,
  input: { userId: string; state: string; code: string; publicKey: string | undefined; now: Date },
): Promise<{ platformId: string }> {
  if (!input.publicKey) {
    throw new SignInError('unavailable', 'Secure credential storage is not set up yet');
  }
  if (!input.state || input.state.length > 200 || !input.code || input.code.length > 2000) {
    throw new SignInError('bad_request', 'The sign-in came back incomplete. Try again.');
  }
  const [row] = await tx
    .select({ id: brokerSignIns.brokerConnectionId })
    .from(brokerSignIns)
    .where(
      and(
        eq(brokerSignIns.stateHash, hashOf(input.state)),
        gt(brokerSignIns.stateExpiresAt, input.now),
      ),
    );
  if (!row) {
    throw new SignInError(
      'not_found',
      'This sign-in was not started here or took too long. Start it again from Settings.',
    );
  }
  const sealed = sealSecret(input.publicKey, input.code, aadOf(input.userId, row.id, 'code'));
  await tx
    .update(brokerSignIns)
    .set({
      status: 'code_received',
      stateHash: null,
      stateExpiresAt: null,
      codeKeyId: sealed.keyId,
      codeWrappedKey: sealed.wrappedKey,
      codeIv: sealed.iv,
      codeCiphertext: sealed.ciphertext,
      codeAuthTag: sealed.authTag,
      codeReceivedAt: input.now,
      lastError: null,
    })
    .where(eq(brokerSignIns.brokerConnectionId, row.id));
  // The worker exchanges the code on the platform's next check: ask for it now.
  await tx
    .update(brokerConnections)
    .set({ checkRequestedAt: input.now, checkLeaseExpiresAt: null })
    .where(eq(brokerConnections.id, row.id));
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'broker.signed_in',
    resourceType: 'broker_connection',
    resourceId: row.id,
    context: {},
  });
  return { platformId: row.id };
}

export interface SignInSummary {
  status: 'none' | 'waiting' | 'code_received' | 'signed_in' | 'failed';
  signedInAt: Date | null;
  lastError: string | null;
}

export async function signInSummary(tx: Transaction, platformId: string): Promise<SignInSummary> {
  const [row] = await tx
    .select({
      status: brokerSignIns.status,
      signedInAt: brokerSignIns.signedInAt,
      lastError: brokerSignIns.lastError,
    })
    .from(brokerSignIns)
    .where(eq(brokerSignIns.brokerConnectionId, platformId));
  if (!row) return { status: 'none', signedInAt: null, lastError: null };
  return { ...row, status: row.status as SignInSummary['status'] };
}

/** Worker only (tm_secrets): the sealed code waiting to be exchanged, or the refresh token. */
export interface OpenedSignIn {
  /** The callback address the code was sent to; the exchange names it again. */
  redirectUri?: string | undefined;
  code?: string | undefined;
  refreshToken?: string | undefined;
}

function sealedOf(keyId: string | null, parts: (Buffer | null)[]): SealedSecret | undefined {
  const [wrappedKey, iv, ciphertext, authTag] = parts;
  if (!keyId || !wrappedKey || !iv || !ciphertext || !authTag) return undefined;
  return { keyId, wrappedKey, iv, ciphertext, authTag };
}

export async function openSignIn(
  tx: Transaction,
  input: { userId: string; platformId: string; privateKey: CredentialKey | undefined },
): Promise<OpenedSignIn> {
  if (!input.privateKey) throw new SignInError('unavailable', 'This worker has no credential key');
  const [row] = await tx
    .select({
      status: brokerSignIns.status,
      redirectUri: brokerSignIns.redirectUri,
      codeKeyId: brokerSignIns.codeKeyId,
      codeWrappedKey: brokerSignIns.codeWrappedKey,
      codeIv: brokerSignIns.codeIv,
      codeCiphertext: brokerSignIns.codeCiphertext,
      codeAuthTag: brokerSignIns.codeAuthTag,
      tokenKeyId: brokerSignIns.tokenKeyId,
      tokenWrappedKey: brokerSignIns.tokenWrappedKey,
      tokenIv: brokerSignIns.tokenIv,
      tokenCiphertext: brokerSignIns.tokenCiphertext,
      tokenAuthTag: brokerSignIns.tokenAuthTag,
    })
    .from(brokerSignIns)
    .where(eq(brokerSignIns.brokerConnectionId, input.platformId));
  if (!row) return {};
  const code = sealedOf(row.codeKeyId, [
    row.codeWrappedKey,
    row.codeIv,
    row.codeCiphertext,
    row.codeAuthTag,
  ]);
  const token = sealedOf(row.tokenKeyId, [
    row.tokenWrappedKey,
    row.tokenIv,
    row.tokenCiphertext,
    row.tokenAuthTag,
  ]);
  const opened: OpenedSignIn = {
    redirectUri: row.redirectUri ?? undefined,
    code: code
      ? await openSecretWith(input.privateKey, code, aadOf(input.userId, input.platformId, 'code'))
      : undefined,
    refreshToken: token
      ? await openSecretWith(
          input.privateKey,
          token,
          aadOf(input.userId, input.platformId, 'token'),
        )
      : undefined,
  };
  // If it is ever logged or serialized by mistake, the values stay hidden.
  const hidden = () => ({
    code: opened.code ? '[redacted]' : undefined,
    refreshToken: '[redacted]',
  });
  Object.defineProperties(opened, {
    toJSON: { value: hidden, enumerable: false },
    [Symbol.for('nodejs.util.inspect.custom')]: { value: hidden, enumerable: false },
  });
  return opened;
}

/** Worker: seals a new refresh token and drops the used code. */
export async function saveSignInToken(
  tx: Transaction,
  input: {
    userId: string;
    platformId: string;
    refreshToken: string;
    publicKey: string;
    now: Date;
    /** The first token after a code, rather than a rotated one. */
    fromCode: boolean;
  },
): Promise<void> {
  const sealed = sealSecret(
    input.publicKey,
    input.refreshToken,
    aadOf(input.userId, input.platformId, 'token'),
  );
  await tx
    .update(brokerSignIns)
    .set({
      status: 'signed_in',
      tokenKeyId: sealed.keyId,
      tokenWrappedKey: sealed.wrappedKey,
      tokenIv: sealed.iv,
      tokenCiphertext: sealed.ciphertext,
      tokenAuthTag: sealed.authTag,
      codeKeyId: null,
      codeWrappedKey: null,
      codeIv: null,
      codeCiphertext: null,
      codeAuthTag: null,
      refreshedAt: input.now,
      ...(input.fromCode ? { signedInAt: input.now } : {}),
      lastError: null,
    })
    .where(eq(brokerSignIns.brokerConnectionId, input.platformId));
}

/** Worker: the sign-in no longer works; the owner signs in again. Drops the code and token. */
export async function failSignIn(
  tx: Transaction,
  input: { platformId: string; error: string },
): Promise<void> {
  await tx
    .update(brokerSignIns)
    .set({
      status: 'failed',
      lastError: input.error.slice(0, 300),
      codeKeyId: null,
      codeWrappedKey: null,
      codeIv: null,
      codeCiphertext: null,
      codeAuthTag: null,
      tokenKeyId: null,
      tokenWrappedKey: null,
      tokenIv: null,
      tokenCiphertext: null,
      tokenAuthTag: null,
    })
    .where(eq(brokerSignIns.brokerConnectionId, input.platformId));
}
