import { isProviderId, PROVIDERS, signsInWithOAuth, type AccountCapabilities } from '@tm/domain';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { activeHalt, setAccountLimits } from './account-risk';
import { assertLivePlatformAllowed, PILOT_DEFAULTS, pilotOf } from './live-gate';
import { evaluateRules } from './alert-rules';
import { recordAudit } from './audit';
import type { Database, Transaction } from './client';
import { optionsAccountView } from './options-trading';
import { assertFeature, assertWithinLimit, hasRoomFor } from './entitlements';
import { definitionAccounts, type Leg } from './strategy-accounts';
import { accountFeedChains } from './account-feeds';
import { IntegrationError } from './feeds';
import {
  brokerConnections,
  brokerSignIns,
  credentials,
  instruments,
  strategies,
  strategyRuntimes,
  tradingAccounts,
} from './schema';
import { updateStrategy } from './strategies';
import { strategyLabelSql } from './strategy-label';

/**
 * Trading platforms and accounts (§9.3, §9.4, §14.4; ADR 0018). A platform is
 * one connection to a broker, signed in with a stored paper key; the worker
 * checks it and discovers its accounts. Accounts can be renamed, made the
 * default, or have routing turned off; turning off anything a running
 * strategy uses asks first and pauses it.
 */

type Health = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface AccountDependent {
  runtimeId: string;
  strategyId: string;
  strategyName: string;
  status: 'running' | 'paused';
  accountIds: string[];
}

export interface AccountSummary {
  id: string;
  platformId: string;
  nickname: string;
  maskedExternalId: string;
  /** Paper or live, as its platform is (ADR 0109). */
  mode: 'paper' | 'live';
  currency: string;
  capabilities: AccountCapabilities;
  isDefault: boolean;
  isActive: boolean;
  lastSyncedAt: string | null;
  usedBy: { strategyId: string; strategyName: string; status: 'running' | 'paused' }[];
  /** Account limits (ADR 0107); null when the account has none. */
  maxExposure: string | null;
  dailyLossLimit: string | null;
  /** N781: % below the high-water mark that holds new entries; null for none. */
  maxDrawdownPct: string | null;
  /** N781: running allocations may add up to this % of equity (100 = the whole account). */
  allocationHeadroomPct: string;
  /** N781: symbols beyond the built-in leveraged ETFs whose strategies need a daily loss limit. */
  lossLimitSymbols: string[];
  /** N932: stock/ETF runs and options runs may share the account (same stock excepted). */
  mixedTrading: boolean;
  /** The halt in force, if any: its kill switch, or its daily loss limit for today. */
  halt: {
    kind: 'kill_switch' | 'daily_loss' | 'drawdown';
    at: string;
    reason: string | null;
  } | null;
  /**
   * The account's own data feeds in order, the first its primary (ADR 0108); empty means it
   * prices through the data routes.
   */
  feeds: { id: string; name: string }[];
  /** If the data feed stops: its own setting, or null for the default of its kind. */
  onFeedFailure: 'fallback' | 'pause' | null;
  /** The feed pricing it now, when it has feeds of its own. */
  feedNow: { id: string; name: string } | null;
  /** A live account's pilot caps while it is in pilot mode (ADR 0109); null otherwise. */
  pilot: { maxOrder: string; maxExposure: string } | null;
  /**
   * What the broker last reported, for pattern-day-trader awareness (ADR 0109):
   * day trades in the rolling five days, equity, margin. Null where it has not said.
   */
  broker: { dayTrades: number | null; equity: string | null; margin: boolean | null };
  rowVersion: number;
}

export interface PlatformSummary {
  id: string;
  name: string;
  provider: string;
  environment: 'paper' | 'live';
  credential: { id: string; label: string } | null;
  isActive: boolean;
  health: Health;
  lastCheckedAt: string | null;
  lastError: string | null;
  checking: boolean;
  /**
   * For a platform the owner signs in to (OAuth, ADR 0240): where the sign-in
   * stands. null for platforms that sign in with their key alone.
   */
  signIn: { status: string; signedInAt: string | null; lastError: string | null } | null;
  accounts: AccountSummary[];
  rowVersion: number;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function haltSummary(a: Parameters<typeof activeHalt>[0]): AccountSummary['halt'] {
  const halt = activeHalt(a);
  return halt ? { kind: halt.kind, at: halt.at.toISOString(), reason: halt.reason } : null;
}

function feedNow(
  chain: { feeds: { id: string; name: string }[]; activeId: string | null } | undefined,
) {
  if (!chain || chain.feeds.length === 0) return null;
  return chain.feeds.find((f) => f.id === chain.activeId) ?? chain.feeds[0] ?? null;
}

/** Running or paused runs whose orders go to any of `accountIds`. */
export async function accountDependents(
  tx: Transaction,
  accountIds: readonly string[],
): Promise<AccountDependent[]> {
  if (accountIds.length === 0) return [];
  const rows = await tx
    .select({
      runtimeId: strategyRuntimes.id,
      strategyId: strategies.id,
      strategyName: strategyLabelSql,
      status: strategyRuntimes.status,
      accountId: strategyRuntimes.accountId,
    })
    .from(strategyRuntimes)
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(inArray(strategyRuntimes.status, ['running', 'paused']));
  const wanted = new Set(accountIds);
  return rows.flatMap((r) => {
    // A run's orders go to its own account only (N308).
    const used = r.accountId && wanted.has(r.accountId) ? [r.accountId] : [];
    if (used.length === 0) return [];
    return [
      {
        runtimeId: r.runtimeId,
        strategyId: r.strategyId,
        strategyName: r.strategyName ?? '',
        status: r.status as 'running' | 'paused',
        accountIds: used,
      },
    ];
  });
}

export async function listPlatforms(tx: Transaction): Promise<PlatformSummary[]> {
  const rows = await tx
    .select({
      p: brokerConnections,
      credentialLabel: credentials.label,
    })
    .from(brokerConnections)
    .leftJoin(credentials, eq(credentials.id, brokerConnections.credentialRef))
    .orderBy(asc(brokerConnections.createdAt));
  const accounts = await tx.select().from(tradingAccounts).orderBy(asc(tradingAccounts.createdAt));
  const signIns = await tx
    .select({
      id: brokerSignIns.brokerConnectionId,
      status: brokerSignIns.status,
      signedInAt: brokerSignIns.signedInAt,
      lastError: brokerSignIns.lastError,
    })
    .from(brokerSignIns);
  const [dependents, chains] = await Promise.all([
    accountDependents(
      tx,
      accounts.map((a) => a.id),
    ),
    accountFeedChains(tx),
  ]);
  return rows.map(({ p, credentialLabel }) => ({
    id: p.id,
    name: p.name,
    provider: p.provider,
    environment: p.environment,
    credential: p.credentialRef ? { id: p.credentialRef, label: credentialLabel ?? '' } : null,
    isActive: p.isActive,
    health: p.health,
    lastCheckedAt: iso(p.lastCheckedAt),
    lastError: p.lastError,
    checking: p.checkRequestedAt !== null,
    signIn: signsInWithOAuth(p.provider)
      ? (() => {
          const found = signIns.find((x) => x.id === p.id);
          return {
            status: found?.status ?? 'none',
            signedInAt: iso(found?.signedInAt ?? null),
            lastError: found?.lastError ?? null,
          };
        })()
      : null,
    rowVersion: p.rowVersion,
    accounts: accounts
      .filter((a) => a.brokerConnectionId === p.id)
      .map((a) => ({
        id: a.id,
        platformId: p.id,
        nickname: a.nickname,
        maskedExternalId: a.maskedExternalId,
        mode: a.mode,
        currency: a.currency,
        capabilities: a.capabilities as AccountCapabilities,
        isDefault: a.isDefault,
        isActive: a.isActive,
        lastSyncedAt: iso(a.lastSyncedAt),
        usedBy: dependents
          .filter((d) => d.accountIds.includes(a.id))
          .map((d) => ({
            strategyId: d.strategyId,
            strategyName: d.strategyName,
            status: d.status,
          })),
        maxExposure: a.maxExposure,
        dailyLossLimit: a.dailyLossLimit,
        maxDrawdownPct: a.maxDrawdownPct,
        allocationHeadroomPct: a.allocationHeadroomPct,
        lossLimitSymbols: a.lossLimitSymbols,
        mixedTrading: a.mixedTrading,
        halt: haltSummary(a),
        feeds: chains.get(a.id)?.feeds ?? [],
        onFeedFailure: a.feedFailure,
        feedNow: feedNow(chains.get(a.id)),
        pilot: pilotOf(a),
        broker: {
          dayTrades: a.brokerDayTrades,
          equity: a.brokerEquity,
          margin: a.brokerMargin,
        },
        rowVersion: a.rowVersion,
      })),
  }));
}

export async function getPlatform(tx: Transaction, id: string): Promise<PlatformSummary> {
  const found = (await listPlatforms(tx)).find((p) => p.id === id);
  if (!found) throw new IntegrationError('not_found', 'Trading platform not found');
  return found;
}

export async function getAccount(tx: Transaction, id: string): Promise<AccountSummary> {
  for (const p of await listPlatforms(tx)) {
    const a = p.accounts.find((x) => x.id === id);
    if (a) return a;
  }
  throw new IntegrationError('not_found', 'Trading account not found');
}

async function checkPlatformInput(
  tx: Transaction,
  input: {
    provider: string;
    credentialId: string | null | undefined;
    environment?: 'paper' | 'live' | undefined;
  },
) {
  if (!isProviderId(input.provider)) {
    throw new IntegrationError('bad_request', 'Choose a supported platform');
  }
  const info = PROVIDERS[input.provider];
  if (
    !(info.offers as readonly string[]).includes('broker') ||
    info.credentialFields.length === 0
  ) {
    throw new IntegrationError('bad_request', `${info.name} cannot be added as a trading platform`);
  }
  if (!input.credentialId) {
    throw new IntegrationError('bad_request', `Choose or add an API key for ${info.name}`);
  }
  const [cred] = await tx
    .select({
      id: credentials.id,
      provider: credentials.provider,
      environment: credentials.environment,
    })
    .from(credentials)
    .where(eq(credentials.id, input.credentialId));
  if (!cred) throw new IntegrationError('bad_request', 'That API key no longer exists');
  if (cred.provider !== input.provider) {
    throw new IntegrationError('bad_request', `That key is not for ${info.name}`);
  }
  // A paper key never signs a live platform, nor a live key a paper one (ADR 0109).
  if (input.environment && cred.environment !== input.environment) {
    throw new IntegrationError(
      'bad_request',
      input.environment === 'live'
        ? 'Choose or add a live API key for a live platform'
        : 'That is a live API key; a paper platform needs a paper key',
    );
  }
  return cred.id;
}

export async function createPlatform(
  tx: Transaction,
  input: {
    userId: string;
    name: string;
    provider: string;
    credentialId: string | null | undefined;
    /** Live needs the server's flag, a live key and the real-money acknowledgement (ADR 0109). */
    environment?: 'paper' | 'live' | undefined;
    acknowledgeRealMoney?: boolean | undefined;
  },
): Promise<PlatformSummary> {
  const environment = input.environment ?? 'paper';
  const credentialRef = await checkPlatformInput(tx, { ...input, environment });
  if (environment === 'live') {
    await assertLivePlatformAllowed(tx, input.provider, input.acknowledgeRealMoney === true);
  } else {
    await assertFeature(tx, 'paperIntegrations');
  }
  const [row] = await tx
    .insert(brokerConnections)
    .values({
      userId: input.userId,
      name: input.name.trim().slice(0, 100),
      provider: input.provider,
      credentialRef,
      environment,
      realMoneyAcknowledgedAt: environment === 'live' ? new Date() : null,
      // Connected straight away: the worker checks it and discovers its accounts.
      checkRequestedAt: new Date(),
    })
    .returning({ id: brokerConnections.id });
  if (!row) throw new Error('platform insert failed');
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'broker_connection.created',
    resourceType: 'broker_connection',
    resourceId: row.id,
    context: {
      provider: input.provider,
      environment,
      ...(environment === 'live' ? { realMoneyAcknowledged: true } : {}),
    },
  });
  return getPlatform(tx, row.id);
}

export async function updatePlatform(
  tx: Transaction,
  input: {
    userId: string;
    id: string;
    rowVersion: number;
    name?: string | undefined;
    credentialId?: string | undefined;
  },
): Promise<PlatformSummary> {
  const current = await getPlatform(tx, input.id);
  if (current.rowVersion !== input.rowVersion) {
    throw new IntegrationError(
      'conflict',
      'This platform changed since you opened it. Reload and try again.',
    );
  }
  const credentialRef =
    input.credentialId === undefined
      ? (current.credential?.id ?? null)
      : await checkPlatformInput(tx, {
          provider: current.provider,
          credentialId: input.credentialId,
        });
  const credentialChanged = credentialRef !== (current.credential?.id ?? null);
  await tx
    .update(brokerConnections)
    .set({
      name: (input.name ?? current.name).trim().slice(0, 100),
      credentialRef,
      ...(credentialChanged ? { checkRequestedAt: new Date() } : {}),
      rowVersion: current.rowVersion + 1,
    })
    .where(eq(brokerConnections.id, input.id));
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'broker_connection.updated',
    resourceType: 'broker_connection',
    resourceId: input.id,
    context: { credentialChanged },
  });
  return getPlatform(tx, input.id);
}

/** Connect, reconnect or test: the worker checks the platform and rediscovers its accounts. */
export async function requestPlatformCheck(tx: Transaction, id: string): Promise<PlatformSummary> {
  const current = await getPlatform(tx, id);
  if (current.provider === 'demo') return current;
  await tx
    .update(brokerConnections)
    .set({ checkRequestedAt: new Date() })
    .where(eq(brokerConnections.id, id));
  return getPlatform(tx, id);
}

async function pauseFor(
  tx: Transaction,
  userId: string,
  dependents: AccountDependent[],
  reason: string,
  context: Record<string, unknown>,
) {
  for (const d of dependents.filter((x) => x.status === 'running')) {
    await tx
      .update(strategyRuntimes)
      .set({ status: 'paused', pauseReason: reason })
      .where(and(eq(strategyRuntimes.id, d.runtimeId), eq(strategyRuntimes.status, 'running')));
    await recordAudit(tx, {
      userId,
      actorType: 'user',
      action: 'runtime.paused',
      resourceType: 'strategy_runtime',
      resourceId: d.runtimeId,
      context,
    });
  }
}

function inUseError(dependents: AccountDependent[], what: string) {
  const names = dependents.map((d) => d.strategyName).join(', ');
  return new IntegrationError(
    'invalid_state',
    `${names} ${dependents.length === 1 ? 'trades' : 'trade'} through ${what}. Confirm to pause ${dependents.length === 1 ? 'it' : 'them'} and turn it off.`,
    { dependents },
  );
}

export async function setPlatformActive(
  tx: Transaction,
  input: { userId: string; id: string; active: boolean; pauseStrategies?: boolean | undefined },
): Promise<PlatformSummary> {
  const platform = await getPlatform(tx, input.id);
  if (input.active === platform.isActive) return platform;
  if (!input.active) {
    const dependents = await accountDependents(
      tx,
      platform.accounts.filter((a) => a.isActive).map((a) => a.id),
    );
    if (dependents.length > 0 && !input.pauseStrategies)
      throw inUseError(dependents, platform.name);
    await pauseFor(
      tx,
      input.userId,
      dependents,
      `Its trading platform ${platform.name} was turned off.`,
      {
        reason: 'broker_connection_deactivated',
        brokerConnectionId: platform.id,
      },
    );
  }
  await tx
    .update(brokerConnections)
    .set({
      isActive: input.active,
      ...(input.active && platform.provider !== 'demo' ? { checkRequestedAt: new Date() } : {}),
      rowVersion: platform.rowVersion + 1,
    })
    .where(eq(brokerConnections.id, input.id));
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: input.active ? 'broker_connection.activated' : 'broker_connection.deactivated',
    resourceType: 'broker_connection',
    resourceId: input.id,
  });
  return getPlatform(tx, input.id);
}

export async function deletePlatform(
  tx: Transaction,
  input: { userId: string; id: string },
): Promise<void> {
  const platform = await getPlatform(tx, input.id);
  if (platform.provider === 'demo') {
    throw new IntegrationError('conflict', 'The demo platform stays; you can turn it off instead.');
  }
  const ids = platform.accounts.map((a) => a.id);
  const referenced =
    ids.length > 0 &&
    (await tx
      .select({
        id: strategies.id,
        definition: strategies.draftDefinition,
        defaultAccountId: strategies.defaultAccountId,
      })
      .from(strategies)
      .then((rows) =>
        rows.some(
          (r) =>
            (r.defaultAccountId && ids.includes(r.defaultAccountId)) ||
            definitionAccounts(r.definition).some((a) => ids.includes(a)),
        ),
      ));
  if (referenced || platform.accounts.some((a) => a.isDefault)) {
    throw new IntegrationError(
      'conflict',
      'Strategies use its accounts. Move them to another account, or turn the platform off instead.',
    );
  }
  try {
    await tx.transaction(async (sp) => {
      await sp.delete(brokerConnections).where(eq(brokerConnections.id, input.id));
    });
  } catch (error) {
    const code =
      (error as { code?: string; cause?: { code?: string } }).code ??
      (error as { cause?: { code?: string } }).cause?.code;
    if (code === '23503') {
      throw new IntegrationError(
        'conflict',
        'Its accounts have order history, which is kept. Turn the platform off instead.',
      );
    }
    throw error;
  }
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'broker_connection.deleted',
    resourceType: 'broker_connection',
    resourceId: input.id,
  });
}

export interface AccountUpdate {
  userId: string;
  id: string;
  rowVersion: number;
  nickname?: string | undefined;
  /** Make this the default account for new strategies. */
  makeDefault?: boolean | undefined;
  /** With makeDefault: also move strategies from the old default (§9.4). */
  migrateStrategies?: boolean | undefined;
  active?: boolean | undefined;
  /** With active false: pause the strategies that trade through it. */
  pauseStrategies?: boolean | undefined;
  /** Account limits (ADR 0107); null clears one. */
  maxExposure?: string | null | undefined;
  dailyLossLimit?: string | null | undefined;
  /** N781 guardrails. */
  maxDrawdownPct?: string | null | undefined;
  allocationHeadroomPct?: string | undefined;
  lossLimitSymbols?: string[] | undefined;
  /** N932: stock/ETF runs and options runs may share the account. */
  mixedTrading?: boolean | undefined;
}

export interface AccountUpdateResult {
  account: AccountSummary;
  /** Strategies moved to the new default, and those left because they are running. */
  migrated: number;
  skipped: number;
}

export async function updateAccount(
  tx: Transaction,
  input: AccountUpdate,
): Promise<AccountUpdateResult> {
  const account = await getAccount(tx, input.id);
  if (account.rowVersion !== input.rowVersion) {
    throw new IntegrationError(
      'conflict',
      'This account changed since you opened it. Reload and try again.',
    );
  }
  const platform = await getPlatform(tx, account.platformId);
  let migrated = 0;
  let skipped = 0;

  if (input.active === false && account.isActive) {
    const dependents = await accountDependents(tx, [account.id]);
    if (dependents.length > 0 && !input.pauseStrategies)
      throw inUseError(dependents, account.nickname);
    await pauseFor(
      tx,
      input.userId,
      dependents,
      `Its trading account ${account.nickname} was turned off.`,
      {
        reason: 'trading_account_deactivated',
        accountId: account.id,
      },
    );
  }
  // N932: turning "Stocks and options together" off while both kinds run here
  // would leave the account breaking the split it returns to (ADR 0123).
  if (input.mixedTrading === false && account.mixedTrading) {
    const view = await optionsAccountView(tx, account.id);
    if (view.hasOptionsRuns && view.hasEquityRuns)
      throw new IntegrationError(
        'invalid_state',
        `${account.nickname} has both stock/ETF and options strategies running: stop one kind first`,
      );
  }
  if (input.active === true && !platform.isActive) {
    throw new IntegrationError('invalid_state', `Turn on ${platform.name} first`);
  }
  if (input.active === true && !account.isActive) {
    await assertWithinLimit(tx, input.userId, 'connectedAccounts');
  }
  if (input.makeDefault && !account.isDefault) {
    // New legs never start on real money (ADR 0109).
    if (account.mode === 'live') {
      throw new IntegrationError('invalid_state', 'A live account cannot be the default');
    }
    if (!(input.active ?? account.isActive) || !platform.isActive) {
      throw new IntegrationError('invalid_state', 'Only an active account can be the default');
    }
    const [previous] = await tx
      .select({ id: tradingAccounts.id })
      .from(tradingAccounts)
      .where(eq(tradingAccounts.isDefault, true));
    if (previous) {
      await tx
        .update(tradingAccounts)
        .set({ isDefault: false, rowVersion: sql`${tradingAccounts.rowVersion} + 1` })
        .where(eq(tradingAccounts.id, previous.id));
    }
    if (previous && input.migrateStrategies) {
      ({ migrated, skipped } = await migrateStrategies(tx, input.userId, previous.id, account.id));
    }
    await recordAudit(tx, {
      userId: input.userId,
      actorType: 'user',
      action: 'trading_account.default_changed',
      resourceType: 'trading_account',
      resourceId: account.id,
      context: { from: previous?.id ?? null, migrated, skipped },
    });
  }
  await tx
    .update(tradingAccounts)
    .set({
      nickname: (input.nickname ?? account.nickname).trim().slice(0, 100) || account.nickname,
      isActive: input.active ?? account.isActive,
      ...(input.mixedTrading !== undefined ? { mixedTrading: input.mixedTrading } : {}),
      ...(input.makeDefault ? { isDefault: true } : {}),
      rowVersion: account.rowVersion + 1,
    })
    .where(eq(tradingAccounts.id, account.id));
  if (input.mixedTrading !== undefined && input.mixedTrading !== account.mixedTrading) {
    await recordAudit(tx, {
      userId: input.userId,
      actorType: 'user',
      action: input.mixedTrading
        ? 'trading_account.mixed_trading_on'
        : 'trading_account.mixed_trading_off',
      resourceType: 'trading_account',
      resourceId: account.id,
    });
  }
  if (input.active !== undefined && input.active !== account.isActive) {
    await recordAudit(tx, {
      userId: input.userId,
      actorType: 'user',
      action: input.active ? 'trading_account.activated' : 'trading_account.deactivated',
      resourceType: 'trading_account',
      resourceId: account.id,
    });
  }
  if (
    input.maxExposure !== undefined ||
    input.dailyLossLimit !== undefined ||
    input.maxDrawdownPct !== undefined ||
    input.allocationHeadroomPct !== undefined ||
    input.lossLimitSymbols !== undefined
  ) {
    await setAccountLimits(tx, input.userId, account.id, {
      maxExposure: input.maxExposure,
      dailyLossLimit: input.dailyLossLimit,
      maxDrawdownPct: input.maxDrawdownPct,
      allocationHeadroomPct: input.allocationHeadroomPct,
      lossLimitSymbols: input.lossLimitSymbols,
    });
  }
  return { account: await getAccount(tx, account.id), migrated, skipped };
}

/** Moves strategies that are not running from one account to another. */
async function migrateStrategies(tx: Transaction, userId: string, from: string, to: string) {
  const rows = await tx
    .select({
      id: strategies.id,
      status: strategies.status,
      rowVersion: strategies.rowVersion,
      definition: strategies.draftDefinition,
      defaultAccountId: strategies.defaultAccountId,
    })
    .from(strategies);
  let migrated = 0;
  let skipped = 0;
  for (const r of rows) {
    const uses = r.defaultAccountId === from || definitionAccounts(r.definition).includes(from);
    if (!uses) continue;
    if (r.status === 'actively_executing') {
      skipped += 1;
      continue;
    }
    const def = structuredClone(r.definition) as {
      entry: { orders: Leg[] };
      exit: { orders: Leg[] };
      groups?: { entry: { orders: Leg[] }; exit: { orders: Leg[] } }[];
    };
    // The strategy's own legs and its entry groups' (v1.2 item 8).
    for (const p of [def, ...(def.groups ?? [])])
      for (const leg of [...p.entry.orders, ...p.exit.orders]) {
        if (leg.accountId === from) leg.accountId = to;
      }
    await updateStrategy(tx, userId, r.id, {
      rowVersion: r.rowVersion,
      definition: def as never,
    });
    await tx
      .update(strategies)
      .set({ defaultAccountId: to })
      .where(and(eq(strategies.id, r.id), eq(strategies.defaultAccountId, from)));
    migrated += 1;
  }
  return { migrated, skipped };
}

// ---------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------

export async function claimBrokerChecks(
  db: Database,
  options: {
    leaseSeconds: number;
    everySeconds: number;
    limit: number;
    /** N958 (ADR 0241): the worker checks paper platforms; only the live service checks live ones. */
    environment?: 'paper' | 'live' | undefined;
  },
): Promise<{ platformId: string; userId: string }[]> {
  const environment = options.environment ?? 'paper';
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_broker_checks(${options.leaseSeconds}, ${options.everySeconds}, ${options.limit}, ${environment}::trading_mode)`,
  );
  return rows.map((r) => ({ platformId: r.claimed_id, userId: r.claimed_user }));
}

export interface PlatformToCheck {
  id: string;
  name: string;
  provider: string;
  credentialRef: string | null;
  isActive: boolean;
  health: Health;
  environment: 'paper' | 'live';
}

export async function loadPlatformToCheck(
  tx: Transaction,
  id: string,
): Promise<PlatformToCheck | undefined> {
  const [row] = await tx
    .select({
      id: brokerConnections.id,
      name: brokerConnections.name,
      provider: brokerConnections.provider,
      credentialRef: brokerConnections.credentialRef,
      isActive: brokerConnections.isActive,
      health: brokerConnections.health,
      environment: brokerConnections.environment,
    })
    .from(brokerConnections)
    .where(eq(brokerConnections.id, id));
  return row;
}

export interface DiscoveredAccountInput {
  externalId: string;
  displayId: string;
  currency: string;
  nickname: string;
  capabilities: AccountCapabilities;
}

export async function recordPlatformCheck(
  tx: Transaction,
  input: {
    userId: string;
    platform: PlatformToCheck;
    now: Date;
    ok: boolean;
    error?: string | undefined;
    accounts?: DiscoveredAccountInput[] | undefined;
  },
): Promise<void> {
  const { platform, now } = input;
  const health: Health = input.ok ? 'healthy' : 'down';
  await tx
    .update(brokerConnections)
    .set({
      health,
      lastCheckedAt: now,
      lastError: input.ok ? null : (input.error ?? 'The check failed').slice(0, 300),
      checkRequestedAt: null,
      checkLeaseExpiresAt: null,
    })
    .where(eq(brokerConnections.id, platform.id));

  for (const found of input.accounts ?? []) {
    const [existing] = await tx
      .select({ id: tradingAccounts.id })
      .from(tradingAccounts)
      .where(
        and(
          eq(tradingAccounts.brokerConnectionId, platform.id),
          eq(tradingAccounts.externalId, found.externalId),
        ),
      );
    if (existing) {
      await tx
        .update(tradingAccounts)
        .set({
          maskedExternalId: found.displayId,
          currency: found.currency,
          capabilities: found.capabilities,
          lastSyncedAt: now,
        })
        .where(eq(tradingAccounts.id, existing.id));
      continue;
    }
    const [created] = await tx
      .insert(tradingAccounts)
      .values({
        userId: input.userId,
        brokerConnectionId: platform.id,
        nickname: found.nickname.slice(0, 100),
        externalId: found.externalId,
        maskedExternalId: found.displayId,
        currency: found.currency,
        capabilities: found.capabilities,
        lastSyncedAt: now,
        // Paper or live as its platform is; a live account starts in pilot mode (ADR 0109).
        mode: platform.environment,
        ...(platform.environment === 'live'
          ? { pilotMaxOrder: PILOT_DEFAULTS.maxOrder, pilotMaxExposure: PILOT_DEFAULTS.maxExposure }
          : {}),
        // Past the plan's limit an account is listed but left off (ADR 0022).
        isActive: await hasRoomFor(tx, 'connectedAccounts'),
      })
      .returning({ id: tradingAccounts.id, isActive: tradingAccounts.isActive });
    await recordAudit(tx, {
      userId: input.userId,
      actorType: 'system',
      action: 'trading_account.discovered',
      resourceType: 'trading_account',
      resourceId: created?.id ?? platform.id,
      context: {
        brokerConnectionId: platform.id,
        ...(created?.isActive === false ? { leftOff: 'plan_limit' } : {}),
      },
    });
  }

  // Not responding is a configured rule (inventory 1.9; N613), judged on each check.
  // A first check or a platform turned off is not judged as down.
  await evaluateRules(
    tx,
    {
      userId: input.userId,
      scope: 'account',
      subjectId: platform.id,
      label: platform.name,
      link: '/settings/accounts',
      readings:
        !platform.isActive || health !== 'down'
          ? { connection_down: '0' }
          : platform.health === 'unknown'
            ? {}
            : { connection_down: '1' },
      unknownWhy: 'The first check failed',
      detail: health === 'down' ? (input.error ?? 'Its last check failed.') : undefined,
    },
    'connection_health',
    now,
  );
  if (platform.health === health) return;
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'system',
    action: 'broker_connection.health_changed',
    resourceType: 'broker_connection',
    resourceId: platform.id,
    context: { from: platform.health, to: health },
  });
}

export interface AccountRouting {
  accountId: string;
  nickname: string;
  provider: string;
  /** Its platform (broker_connection), for a sign-in (ADR 0240). */
  platformId: string;
  /** The account's environment, which alone decides the broker endpoint (ADR 0109). */
  environment: 'paper' | 'live';
  platformActive: boolean;
  credentialRef: string | null;
  externalId: string | null;
  capabilities: AccountCapabilities;
}

/** How to reach each account's broker, for the runtime (ADR 0018). */
export async function loadAccountRouting(
  tx: Transaction,
  accountIds: readonly string[],
): Promise<Map<string, AccountRouting>> {
  if (accountIds.length === 0) return new Map();
  const rows = await tx
    .select({
      accountId: tradingAccounts.id,
      nickname: tradingAccounts.nickname,
      provider: brokerConnections.provider,
      platformId: brokerConnections.id,
      environment: tradingAccounts.mode,
      platformActive: brokerConnections.isActive,
      credentialRef: brokerConnections.credentialRef,
      externalId: tradingAccounts.externalId,
      capabilities: tradingAccounts.capabilities,
    })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(inArray(tradingAccounts.id, [...accountIds]));
  return new Map(
    rows.map((r) => [r.accountId, { ...r, capabilities: r.capabilities as AccountCapabilities }]),
  );
}

/** The app's instrument for a broker symbol, for positions: real listings only. */
export async function instrumentIdForSymbol(
  tx: Transaction,
  symbol: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: instruments.id })
    .from(instruments)
    .where(and(eq(instruments.symbol, symbol), ne(instruments.venue, 'DEMO')))
    .orderBy(asc(instruments.createdAt))
    .limit(1);
  return row?.id;
}
