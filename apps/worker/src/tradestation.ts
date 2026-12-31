import {
  failSignIn,
  openSignIn,
  saveSignInToken,
  withTenant,
  type CredentialKey,
  type Database,
  type OpenedCredential,
  type Transaction,
} from '@tm/db';
import { BrokerUnavailableError, type AccountCapabilities } from '@tm/domain';
import {
  discoverTradeStationAccounts,
  exchangeCode,
  refreshAccess,
  TradeStationAuthError,
  TradeStationBudget,
  TradeStationClient,
  type FetchLike,
} from '@tm/tradestation';
import type { BrokerContext, BrokerProvider } from './brokers';
import { createTradeStationAdapter } from './tradestation-orders';

/**
 * TradeStation as a trading platform (N957, ADR 0240). Step 1 connects:
 * the owner's sign-in, its renewal and account discovery. Orders come in a
 * later step; until then an account here cannot be routed to.
 *
 * Tokens: the code the web app sealed is exchanged here with the key's secret
 * and the refresh token is sealed again at once. Access tokens (20 minutes)
 * live only in this process's memory and are renewed two minutes early.
 */

export class NotSignedInError extends Error {
  override name = 'NotSignedInError';
  constructor(message = 'Sign in with TradeStation to finish connecting this platform') {
    super(message);
  }
}

interface Session {
  userId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string | undefined;
  expiresAt?: Date | undefined;
  /** One renewal at a time per platform. */
  renewing?: Promise<string> | undefined;
}

const RENEW_EARLY_MS = 2 * 60_000;

export interface TradeStationSessionsOptions {
  db: Database;
  privateKey: CredentialKey | undefined;
  /** The worker's public key, to seal a new refresh token. */
  publicKeyPem: string | undefined;
  fetch?: FetchLike;
  now?: () => Date;
}

export class TradeStationSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly fetchFn: FetchLike;
  private readonly now: () => Date;

  constructor(private readonly options: TradeStationSessionsOptions) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Makes the platform's session ready inside the caller's transaction: a
   * waiting code is exchanged, else the stored refresh token is opened.
   */
  async prepare(
    tx: Transaction,
    input: { userId: string; platformId: string; credential: OpenedCredential },
  ): Promise<() => Promise<string>> {
    const { userId, platformId } = input;
    const clientId = input.credential.fields.clientId;
    const clientSecret = input.credential.fields.clientSecret;
    if (!clientId || !clientSecret) throw new NotSignedInError('The stored API key is incomplete');
    const opened = await openSignIn(tx, {
      userId,
      platformId,
      privateKey: this.options.privateKey,
    });
    if (opened.code) {
      if (!this.options.publicKeyPem) {
        throw new BrokerUnavailableError('This worker cannot seal a TradeStation sign-in');
      }
      if (!opened.redirectUri) throw new NotSignedInError();
      const now = this.now();
      let tokens;
      try {
        tokens = await exchangeCode(this.fetchFn, {
          clientId,
          clientSecret,
          code: opened.code,
          redirectUri: opened.redirectUri,
          now,
        });
      } catch (error) {
        if (error instanceof TradeStationAuthError) {
          // A code works once and for a short time: the owner signs in again.
          await failSignIn(tx, {
            platformId,
            error: 'TradeStation did not accept the sign-in. Sign in again.',
          });
        }
        throw error;
      }
      if (!tokens.refreshToken) {
        await failSignIn(tx, {
          platformId,
          error: 'TradeStation gave no refresh token (offline access). Sign in again.',
        });
        throw new NotSignedInError('TradeStation gave no refresh token');
      }
      await saveSignInToken(tx, {
        userId,
        platformId,
        refreshToken: tokens.refreshToken,
        publicKey: this.options.publicKeyPem,
        now,
        fromCode: true,
      });
      this.sessions.set(platformId, {
        userId,
        clientId,
        clientSecret,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
      });
    } else if (opened.refreshToken) {
      const known = this.sessions.get(platformId);
      if (!known || known.refreshToken !== opened.refreshToken || known.clientId !== clientId) {
        this.sessions.set(platformId, {
          userId,
          clientId,
          clientSecret,
          refreshToken: opened.refreshToken,
        });
      }
    } else {
      this.sessions.delete(platformId);
      throw new NotSignedInError();
    }
    return () => this.accessToken(platformId);
  }

  /** A current access token, renewed when it has under two minutes left. */
  async accessToken(platformId: string): Promise<string> {
    const session = this.sessions.get(platformId);
    if (!session) throw new NotSignedInError();
    const now = this.now();
    if (
      session.accessToken &&
      session.expiresAt &&
      session.expiresAt.getTime() - now.getTime() > RENEW_EARLY_MS
    ) {
      return session.accessToken;
    }
    session.renewing ??= this.renew(platformId, session).finally(() => {
      session.renewing = undefined;
    });
    return session.renewing;
  }

  private async renew(platformId: string, session: Session): Promise<string> {
    const now = this.now();
    let tokens;
    try {
      tokens = await refreshAccess(this.fetchFn, {
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        refreshToken: session.refreshToken,
        now,
      });
    } catch (error) {
      if (error instanceof TradeStationAuthError) {
        this.sessions.delete(platformId);
        await withTenant(this.options.db, { userId: session.userId }, (tx) =>
          failSignIn(tx, { platformId, error: error.message }),
        );
      }
      throw error;
    }
    session.accessToken = tokens.accessToken;
    session.expiresAt = tokens.expiresAt;
    // With rotation on, TradeStation sends a new refresh token: keep it before using the access.
    if (tokens.refreshToken && tokens.refreshToken !== session.refreshToken) {
      if (!this.options.publicKeyPem) {
        throw new BrokerUnavailableError('This worker cannot seal a TradeStation sign-in');
      }
      const refreshToken = tokens.refreshToken;
      const publicKey = this.options.publicKeyPem;
      await withTenant(this.options.db, { userId: session.userId }, (tx) =>
        saveSignInToken(tx, {
          userId: session.userId,
          platformId,
          refreshToken,
          publicKey,
          now,
          fromCode: false,
        }),
      );
      session.refreshToken = refreshToken;
    }
    return tokens.accessToken;
  }

  forget(platformId: string): void {
    this.sessions.delete(platformId);
  }
}

/** The stock and ETF capabilities of a TradeStation Cash or Margin account. */
export function tradeStationCapabilities(): AccountCapabilities {
  return {
    assetClasses: ['stock', 'etf'],
    orderTypes: ['market', 'limit'],
    // DAY orders in the regular session only (v5 design).
    timeInForce: ['day'],
    // No short stock by default (v5): the per-account switch comes with the live safeguards.
    sides: ['buy', 'sell'],
    extendedHours: false,
    shortSelling: false,
    fractionalQuantity: false,
    atomicMultiLeg: false,
    coverage: 'us',
  };
}

export interface TradeStationProviderOptions {
  /** This process's share of each per-user TradeStation limit (v5: the live service has its own). */
  budgetShare?: number;
  fetch?: FetchLike;
  /**
   * N959 (ADR 0242): the connection send records are written on, in their own
   * transactions. Without it no TradeStation account takes orders.
   */
  db?: Database | undefined;
}

export function tradeStationBrokerProvider(
  options: TradeStationProviderOptions = {},
): BrokerProvider {
  const budget = new TradeStationBudget(options.budgetShare ?? 0.5);
  const clientFor = (ctx: BrokerContext) => {
    if (!ctx.accessToken || !ctx.signInKey) throw new NotSignedInError();
    return new TradeStationClient({
      environment: ctx.environment,
      accessToken: ctx.accessToken,
      userKey: ctx.signInKey,
      budget,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  };
  return {
    needsCredential: true,
    async discover(ctx) {
      const found = await discoverTradeStationAccounts(clientFor(ctx));
      const label = ctx.environment === 'live' ? 'live' : 'SIM';
      return found.map((a) => ({
        externalId: a.externalId,
        displayId: a.displayId,
        currency: a.currency,
        nickname: `TradeStation ${label} ${a.accountType} ${a.displayId}`,
        capabilities: tradeStationCapabilities(),
      }));
    },
    adapter(ctx, account, instrumentIdFor) {
      if (!options.db) {
        throw new BrokerUnavailableError(`${account.nickname} cannot take orders in this process`);
      }
      if (!ctx.userId) throw new BrokerUnavailableError(`${account.nickname} has no owner here`);
      return createTradeStationAdapter({
        client: clientFor(ctx),
        db: options.db,
        userId: ctx.userId,
        account,
        instrumentIdFor,
        now: ctx.now,
      });
    },
  };
}
