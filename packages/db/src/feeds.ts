import {
  canonicalCustomRestConfig,
  DEMO_VENUE_CODE,
  FAILOVER,
  isEarningsProvider,
  isFundamentalsProvider,
  isMarketDataProvider,
  isOptionsProvider,
  isProviderId,
  PROVIDERS,
  providerCoversVenue,
  providerDataTypes,
  resolveRoute,
  type CustomRestConfig,
  type FailoverStep,
  type RouteLike,
} from '@tm/domain';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { evaluateRules } from './alert-rules';
import { recordAudit } from './audit';
import type { Database, Transaction } from './client';
import { assertCustomFeedTested, checkedCustomConfig, customCredential } from './custom-feeds';
import { demoDataEnabled } from './demo';
import { assertFeature } from './entitlements';
import { openIncident, openIncidentOf, recordIncidentEvent, resolveIncident } from './incidents';
import { notify } from './notifications';
import {
  credentials,
  dataFeedConnections,
  dataRoutes,
  instruments,
  strategies,
  strategyInstruments,
  strategyRuntimes,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * Data feeds and routes (§9.2, §9.4, §14.4; ADR 0016). A feed is one
 * connection to a market-data provider; routes pick a primary and an optional
 * fallback feed per asset class, venue and data type. The worker checks feeds
 * and the runtime fails a route over to its fallback, and back, as needed.
 */

export class IntegrationError extends Error {
  constructor(
    public readonly code: 'not_found' | 'bad_request' | 'conflict' | 'invalid_state',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'IntegrationError';
  }
}

type Health = 'healthy' | 'degraded' | 'down' | 'unknown';
type Entitlement = 'unknown' | 'entitled' | 'not_entitled';
type DataType = 'quotes' | 'trades' | 'bars';

export interface FeedRouteUse {
  routeId: string;
  role: 'primary' | 'fallback';
  assetClass: string;
  venue: string | null;
  dataType: DataType;
  /** True when prices on this route come from this feed right now. */
  serving: boolean;
}

export interface FeedSummary {
  id: string;
  name: string;
  provider: string;
  credential: { id: string; label: string } | null;
  assetClasses: string[];
  isRealtime: boolean;
  isActive: boolean;
  health: Health;
  entitlement: Entitlement;
  lastSuccessAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** A test has been asked for and not finished yet. */
  checking: boolean;
  routes: FeedRouteUse[];
  /** A custom REST feed's description (ADR 0041); never its key. Null for other providers. */
  config: CustomRestConfig | null;
  rowVersion: number;
}

export interface RouteSummary {
  id: string;
  assetClass: string;
  venue: string | null;
  dataType: DataType;
  primary: { id: string; name: string; isActive: boolean };
  fallback: { id: string; name: string; isActive: boolean } | null;
  activeSource: 'primary' | 'fallback';
  switchedAt: string | null;
  rowVersion: number;
}

/** Strategies that are running or paused, with what their instruments need. */
export interface FeedDependent {
  runtimeId: string;
  strategyId: string;
  strategyName: string;
  status: 'running' | 'paused';
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function listFeeds(tx: Transaction): Promise<FeedSummary[]> {
  const [feeds, routes, creds] = await Promise.all([
    tx.select().from(dataFeedConnections).orderBy(asc(dataFeedConnections.createdAt)),
    tx.select().from(dataRoutes),
    tx.select({ id: credentials.id, label: credentials.label }).from(credentials),
  ]);
  const labels = new Map(creds.map((c) => [c.id, c.label]));
  return feeds.map((f) => ({
    id: f.id,
    name: f.name,
    provider: f.provider,
    credential: f.credentialRef
      ? { id: f.credentialRef, label: labels.get(f.credentialRef) ?? 'Stored key' }
      : null,
    assetClasses: f.assetClasses,
    isRealtime: f.isRealtime,
    isActive: f.isActive,
    health: f.health,
    entitlement: f.entitlement,
    lastSuccessAt: f.lastSuccessAt?.toISOString() ?? null,
    lastCheckedAt: f.lastCheckedAt?.toISOString() ?? null,
    lastError: f.lastError,
    checking: f.checkRequestedAt !== null,
    routes: routes.flatMap((r) => {
      const role =
        r.primaryFeedId === f.id ? 'primary' : r.fallbackFeedId === f.id ? 'fallback' : undefined;
      if (!role) return [];
      return [
        {
          routeId: r.id,
          role,
          assetClass: r.assetClass,
          venue: r.venue,
          dataType: r.dataType,
          serving: r.activeSource === role,
        } satisfies FeedRouteUse,
      ];
    }),
    config: (f.config as CustomRestConfig | null) ?? null,
    rowVersion: f.rowVersion,
  }));
}

export async function getFeed(tx: Transaction, id: string): Promise<FeedSummary> {
  const feed = (await listFeeds(tx)).find((f) => f.id === id);
  if (!feed) throw new IntegrationError('not_found', 'Data feed not found');
  return feed;
}

export async function listRoutes(tx: Transaction): Promise<RouteSummary[]> {
  const [routes, feeds] = await Promise.all([
    tx.select().from(dataRoutes).orderBy(asc(dataRoutes.assetClass), asc(dataRoutes.dataType)),
    tx
      .select({
        id: dataFeedConnections.id,
        name: dataFeedConnections.name,
        isActive: dataFeedConnections.isActive,
      })
      .from(dataFeedConnections),
  ]);
  const byId = new Map(feeds.map((f) => [f.id, f]));
  const ref = (id: string) => byId.get(id) ?? { id, name: 'Removed feed', isActive: false };
  return routes.map((r) => ({
    id: r.id,
    assetClass: r.assetClass,
    venue: r.venue,
    dataType: r.dataType,
    primary: ref(r.primaryFeedId),
    fallback: r.fallbackFeedId ? ref(r.fallbackFeedId) : null,
    activeSource: r.activeSource,
    switchedAt: r.switchedAt?.toISOString() ?? null,
    rowVersion: r.rowVersion,
  }));
}

/**
 * Running or paused strategies whose price route reaches this feed now: as
 * the primary, or as the fallback while the route is failed over (§9.4).
 */
export async function feedDependents(tx: Transaction, feedId: string): Promise<FeedDependent[]> {
  const runtimes = await tx
    .select({
      runtimeId: strategyRuntimes.id,
      strategyId: strategyRuntimes.strategyId,
      status: strategyRuntimes.status,
      strategyName: strategyLabelSql,
    })
    .from(strategyRuntimes)
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(inArray(strategyRuntimes.status, ['running', 'paused']));
  if (runtimes.length === 0) return [];
  const [uses, routes] = await Promise.all([
    tx
      .selectDistinct({
        strategyId: strategyInstruments.strategyId,
        assetClass: instruments.assetClass,
        venue: instruments.venue,
      })
      .from(strategyInstruments)
      .innerJoin(instruments, eq(instruments.id, strategyInstruments.instrumentId))
      .where(
        inArray(
          strategyInstruments.strategyId,
          runtimes.map((r) => r.strategyId),
        ),
      ),
    loadRoutes(tx),
  ]);
  const reaches = (strategyId: string) =>
    uses
      .filter((u) => u.strategyId === strategyId)
      .some((u) => {
        const route = resolveRoute(routes, {
          assetClass: u.assetClass,
          venue: u.venue,
          dataType: 'quotes',
        });
        if (!route) return false;
        return route.activeSource === 'primary'
          ? route.primaryFeedId === feedId
          : route.fallbackFeedId === feedId;
      });
  return runtimes
    .filter((r) => reaches(r.strategyId))
    .map((r) => ({
      ...r,
      strategyName: r.strategyName ?? '',
      status: r.status as 'running' | 'paused',
    }));
}

async function loadRoutes(tx: Transaction): Promise<RouteLike[]> {
  const rows = await tx.select().from(dataRoutes);
  return rows.map((r) => ({
    id: r.id,
    assetClass: r.assetClass,
    venue: r.venue,
    dataType: r.dataType,
    primaryFeedId: r.primaryFeedId,
    fallbackFeedId: r.fallbackFeedId,
    activeSource: r.activeSource,
    primaryOkSince: r.primaryOkSince?.toISOString() ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Feeds
// ---------------------------------------------------------------------------

export interface FeedInput {
  name: string;
  provider: string;
  credentialId?: string | null | undefined;
  assetClasses: string[];
  /** A custom REST feed's description, as the form sends it (ADR 0041). */
  config?: unknown;
  /** The succeeded test of that description and key; saving a custom feed needs one. */
  testId?: string | null | undefined;
}

/**
 * A custom REST feed is checked against its own description: the key it
 * needs depends on its sign-in, and it cannot be saved untested (ADR 0041).
 */
async function checkCustomFeedInput(
  tx: Transaction,
  input: FeedInput,
  current?: { config: CustomRestConfig | null; credentialRef: string | null },
): Promise<{ credentialRef: string | null; config: CustomRestConfig }> {
  const config = checkedCustomConfig(input.config);
  const credentialRef = await customCredential(tx, config, input.credentialId);
  // Compared in canonical form: jsonb does not keep key order.
  const unchanged =
    current?.config &&
    canonicalCustomRestConfig(current.config) === canonicalCustomRestConfig(config) &&
    current.credentialRef === credentialRef;
  if (!unchanged) await assertCustomFeedTested(tx, { config, credentialRef, testId: input.testId });
  return { credentialRef, config };
}

async function checkFeedInput(tx: Transaction, input: FeedInput) {
  // The demo feed exists only with demo data on, for the tests (ADR 0039).
  if (!isProviderId(input.provider) || (input.provider === 'demo' && !demoDataEnabled())) {
    throw new IntegrationError('bad_request', 'Choose a supported provider');
  }
  const info = PROVIDERS[input.provider];
  // Price feeds, company data feeds (ADR 0031) and options feeds (ADR 0047) share
  // this table; brokers do not.
  if (
    !isMarketDataProvider(input.provider) &&
    !isFundamentalsProvider(input.provider) &&
    !isOptionsProvider(input.provider) &&
    !isEarningsProvider(input.provider)
  ) {
    throw new IntegrationError('bad_request', `${info.name} does not provide market data`);
  }
  const supported: readonly string[] = info.assetClasses;
  const unsupported = input.assetClasses.filter((a) => !supported.includes(a));
  if (input.assetClasses.length === 0 || unsupported.length > 0) {
    throw new IntegrationError(
      'bad_request',
      `${info.name} covers ${info.assetClasses.join(' and ')} here`,
    );
  }
  // A custom feed's key follows its description (checkCustomFeedInput).
  if (input.provider === 'custom_rest') return null;
  if (info.credentialFields.length === 0) {
    if (input.credentialId) {
      throw new IntegrationError('bad_request', `${info.name} needs no API key`);
    }
    return null;
  }
  if (!input.credentialId) {
    throw new IntegrationError('bad_request', `Choose or add an API key for ${info.name}`);
  }
  const [cred] = await tx
    .select({ id: credentials.id, provider: credentials.provider })
    .from(credentials)
    .where(eq(credentials.id, input.credentialId));
  if (!cred) throw new IntegrationError('bad_request', 'That API key no longer exists');
  if (cred.provider !== input.provider) {
    throw new IntegrationError('bad_request', `That key is not for ${info.name}`);
  }
  return cred.id;
}

export async function createFeed(
  tx: Transaction,
  input: FeedInput & { userId: string },
): Promise<FeedSummary> {
  let config: CustomRestConfig | null = null;
  let credentialRef: string | null;
  if (input.provider === 'custom_rest') {
    await checkFeedInput(tx, input);
    ({ credentialRef, config } = await checkCustomFeedInput(tx, input));
  } else {
    if (input.config !== undefined && input.config !== null) {
      throw new IntegrationError('bad_request', 'Only a custom REST feed takes settings');
    }
    credentialRef = await checkFeedInput(tx, input);
  }
  // Company filings are public and free; only price feeds from a provider are a plan feature.
  if (isMarketDataProvider(input.provider)) await assertFeature(tx, 'liveData');
  const [row] = await tx
    .insert(dataFeedConnections)
    .values({
      userId: input.userId,
      name: input.name.trim().slice(0, 100),
      provider: input.provider,
      credentialRef,
      config,
      assetClasses: input.assetClasses as (typeof dataFeedConnections.$inferInsert)['assetClasses'],
      // Tested straight away, so its health is known before it is routed.
      checkRequestedAt: new Date(),
    })
    .returning({ id: dataFeedConnections.id });
  if (!row) throw new Error('feed insert failed');
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'data_feed.created',
    resourceType: 'data_feed_connection',
    resourceId: row.id,
    context: { provider: input.provider },
  });
  await addMissingRoutes(tx, input.userId, row.id);
  return getFeed(tx, row.id);
}

/**
 * Gives a price feed its routes (ADR 0038): for every asset class it covers
 * and each of bars and live prices, on any US venue (or on the demo venue for
 * a demo feed). Where no route exists yet it makes one with this feed as the
 * primary, so the route belongs to it; where another feed's route has no
 * backup yet, this feed becomes that route's fallback. Routes that already
 * have both are left alone. Company data feeds have no routes.
 */
async function addMissingRoutes(tx: Transaction, userId: string, feedId: string) {
  const [feed] = await tx
    .select()
    .from(dataFeedConnections)
    .where(eq(dataFeedConnections.id, feedId));
  if (!feed || !feed.isActive || !isMarketDataProvider(feed.provider)) return;
  const venue = providerCoversVenue(feed.provider, null) ? null : DEMO_VENUE_CODE;
  if (!providerCoversVenue(feed.provider, venue)) return;
  for (const assetClass of feed.assetClasses) {
    // Bars and live prices, or bars alone for a daily-only index feed (v1.2 item 5).
    for (const dataType of providerDataTypes(feed.provider)) {
      const [row] = await tx
        .insert(dataRoutes)
        .values({ userId, assetClass, venue, dataType, primaryFeedId: feed.id })
        .onConflictDoNothing()
        .returning({ id: dataRoutes.id });
      if (row) {
        await recordAudit(tx, {
          userId,
          actorType: 'system',
          action: 'data_route.created',
          resourceType: 'data_route',
          resourceId: row.id,
          context: { primaryFeedId: feed.id, fallbackFeedId: null, automatic: true },
        });
        continue;
      }
      // Another feed already serves it: back that route up if nothing does yet.
      const backedUp = await tx
        .update(dataRoutes)
        .set({ fallbackFeedId: feed.id, rowVersion: sql`${dataRoutes.rowVersion} + 1` })
        .where(
          and(
            eq(dataRoutes.assetClass, assetClass),
            venue === null ? isNull(dataRoutes.venue) : eq(dataRoutes.venue, venue),
            eq(dataRoutes.dataType, dataType),
            isNull(dataRoutes.fallbackFeedId),
            ne(dataRoutes.primaryFeedId, feed.id),
          ),
        )
        .returning({ id: dataRoutes.id });
      for (const r of backedUp) {
        await recordAudit(tx, {
          userId,
          actorType: 'system',
          action: 'data_route.fallback_changed',
          resourceType: 'data_route',
          resourceId: r.id,
          context: { from: null, to: feed.id, automatic: true },
        });
      }
    }
  }
}

export async function updateFeed(
  tx: Transaction,
  input: {
    userId: string;
    id: string;
    rowVersion: number;
    name?: string | undefined;
    credentialId?: string | null | undefined;
    assetClasses?: string[] | undefined;
    /** Custom REST feeds only: a new description, which needs a new test (ADR 0041). */
    config?: unknown;
    testId?: string | null | undefined;
  },
): Promise<FeedSummary> {
  const current = await getFeed(tx, input.id);
  if (current.rowVersion !== input.rowVersion) {
    throw new IntegrationError(
      'conflict',
      'This feed changed since you opened it. Reload and try again.',
    );
  }
  const next = {
    name: input.name ?? current.name,
    provider: current.provider,
    credentialId: input.credentialId === undefined ? current.credential?.id : input.credentialId,
    assetClasses: input.assetClasses ?? current.assetClasses,
  };
  let credentialRef = await checkFeedInput(tx, next);
  let config: CustomRestConfig | null = current.config;
  if (current.provider === 'custom_rest') {
    ({ credentialRef, config } = await checkCustomFeedInput(
      tx,
      { ...next, config: input.config ?? current.config, testId: input.testId },
      { config: current.config, credentialRef: current.credential?.id ?? null },
    ));
  } else if (input.config !== undefined && input.config !== null) {
    throw new IntegrationError('bad_request', 'Only a custom REST feed takes settings');
  }
  const configChanged =
    (config ? canonicalCustomRestConfig(config) : null) !==
    (current.config ? canonicalCustomRestConfig(current.config) : null);
  const credentialChanged = credentialRef !== (current.credential?.id ?? null) || configChanged;
  await tx
    .update(dataFeedConnections)
    .set({
      name: next.name.trim().slice(0, 100),
      credentialRef,
      config,
      assetClasses: next.assetClasses as (typeof dataFeedConnections.$inferInsert)['assetClasses'],
      rowVersion: current.rowVersion + 1,
      ...(credentialChanged ? { checkRequestedAt: new Date() } : {}),
    })
    .where(eq(dataFeedConnections.id, input.id));
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'data_feed.updated',
    resourceType: 'data_feed_connection',
    resourceId: input.id,
    context: { credentialChanged, ...(configChanged ? { configChanged } : {}) },
  });
  return getFeed(tx, input.id);
}

/** Asks the worker to test the feed now; the page shows the result when it lands. */
export async function requestFeedCheck(tx: Transaction, id: string): Promise<FeedSummary> {
  const rows = await tx
    .update(dataFeedConnections)
    .set({ checkRequestedAt: new Date() })
    .where(eq(dataFeedConnections.id, id))
    .returning({ id: dataFeedConnections.id });
  if (rows.length === 0) throw new IntegrationError('not_found', 'Data feed not found');
  return getFeed(tx, id);
}

export interface DeactivateOptions {
  /** Moves every route that uses this feed to another active feed instead. */
  replacementFeedId?: string | undefined;
  /** Pauses the running strategies that depend on it (§9.4). */
  pauseStrategies?: boolean | undefined;
}

/**
 * Turns a feed on or off. Turning off a feed that running or paused
 * strategies depend on needs a replacement feed for its routes or pausing
 * those strategies (§9.4); otherwise it is refused with what depends on it.
 */
export async function setFeedActive(
  tx: Transaction,
  input: { userId: string; id: string; active: boolean } & DeactivateOptions,
): Promise<FeedSummary> {
  const feed = await getFeed(tx, input.id);
  if (input.active) {
    if (!feed.isActive) {
      await tx
        .update(dataFeedConnections)
        .set({ isActive: true, checkRequestedAt: new Date(), rowVersion: feed.rowVersion + 1 })
        .where(eq(dataFeedConnections.id, input.id));
      await recordAudit(tx, {
        userId: input.userId,
        actorType: 'user',
        action: 'data_feed.activated',
        resourceType: 'data_feed_connection',
        resourceId: input.id,
      });
      await addMissingRoutes(tx, input.userId, input.id);
    }
    return getFeed(tx, input.id);
  }
  if (!feed.isActive) return feed;

  const dependents = await feedDependents(tx, input.id);
  const replacement = input.replacementFeedId;
  if (dependents.length > 0 && !replacement && !input.pauseStrategies) {
    throw new IntegrationError(
      'invalid_state',
      `${dependents.map((d) => d.strategyName).join(', ')} ${dependents.length === 1 ? 'uses' : 'use'} this feed. Choose a replacement feed or pause ${dependents.length === 1 ? 'it' : 'them'}.`,
      { dependents, routes: feed.routes },
    );
  }
  if (replacement) await rerouteFeed(tx, { userId: input.userId, from: feed, to: replacement });
  if (input.pauseStrategies && !replacement) {
    for (const d of dependents.filter((x) => x.status === 'running')) {
      await tx
        .update(strategyRuntimes)
        .set({ status: 'paused', pauseReason: `Its data feed ${feed.name} was turned off.` })
        .where(and(eq(strategyRuntimes.id, d.runtimeId), eq(strategyRuntimes.status, 'running')));
      await recordAudit(tx, {
        userId: input.userId,
        actorType: 'user',
        action: 'runtime.paused',
        resourceType: 'strategy_runtime',
        resourceId: d.runtimeId,
        context: { reason: 'data_feed_deactivated', feedId: feed.id },
      });
    }
  }
  await tx
    .update(dataFeedConnections)
    .set({ isActive: false, rowVersion: feed.rowVersion + 1 })
    .where(eq(dataFeedConnections.id, input.id));
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'data_feed.deactivated',
    resourceType: 'data_feed_connection',
    resourceId: input.id,
    context: {
      replacementFeedId: replacement ?? null,
      pausedRuntimes:
        input.pauseStrategies && !replacement ? dependents.map((d) => d.runtimeId) : [],
    },
  });
  return getFeed(tx, input.id);
}

async function rerouteFeed(
  tx: Transaction,
  input: { userId: string; from: FeedSummary; to: string },
) {
  const [target] = await tx
    .select()
    .from(dataFeedConnections)
    .where(eq(dataFeedConnections.id, input.to));
  if (!target || !target.isActive || target.id === input.from.id) {
    throw new IntegrationError('bad_request', 'Choose another active feed as the replacement');
  }
  for (const use of input.from.routes) {
    const [route] = await tx.select().from(dataRoutes).where(eq(dataRoutes.id, use.routeId));
    if (!route) continue;
    checkFeedFits(target, route);
    if (use.role === 'primary') {
      const fallback = route.fallbackFeedId === target.id ? null : route.fallbackFeedId;
      await tx
        .update(dataRoutes)
        .set({
          primaryFeedId: target.id,
          fallbackFeedId: fallback,
          activeSource: 'primary',
          primaryOkSince: null,
          switchedAt: route.activeSource === 'fallback' ? new Date() : route.switchedAt,
          rowVersion: route.rowVersion + 1,
        })
        .where(eq(dataRoutes.id, route.id));
      await auditPrimaryChange(tx, input.userId, route.id, route.primaryFeedId, target.id);
    } else {
      const replacementIsPrimary = route.primaryFeedId === target.id;
      await tx
        .update(dataRoutes)
        .set({
          fallbackFeedId: replacementIsPrimary ? null : target.id,
          activeSource: replacementIsPrimary ? 'primary' : route.activeSource,
          primaryOkSince: replacementIsPrimary ? null : route.primaryOkSince,
          rowVersion: route.rowVersion + 1,
        })
        .where(eq(dataRoutes.id, route.id));
    }
  }
}

/**
 * Removes a feed together with its routes (ADR 0038): every route it is the
 * primary for is deleted, and it is taken off as the backup of any other
 * route. Gaps it leaves are filled by the user's other price feeds, oldest
 * first, so a route it backed up moves to that backup. Refused while a
 * running strategy gets its prices from it; turning it off first moves those
 * routes or pauses the strategies (§9.4).
 */
export async function deleteFeed(
  tx: Transaction,
  input: { userId: string; id: string },
): Promise<void> {
  const feed = await getFeed(tx, input.id);
  const running = (await feedDependents(tx, input.id)).filter((d) => d.status === 'running');
  if (running.length > 0) {
    throw new IntegrationError(
      'invalid_state',
      `${running.map((d) => d.strategyName).join(', ')} ${running.length === 1 ? 'gets' : 'get'} prices from this feed. Turn it off first to move its routes to another feed or pause ${running.length === 1 ? 'it' : 'them'}.`,
      { dependents: running, routes: feed.routes },
    );
  }
  const owned = feed.routes.filter((r) => r.role === 'primary').map((r) => r.routeId);
  const backedUp = feed.routes.filter((r) => r.role === 'fallback').map((r) => r.routeId);
  if (owned.length > 0) {
    // A strategy pinned to one of these routes goes back to the default routing.
    await tx
      .update(strategies)
      .set({ dataRouteId: null })
      .where(inArray(strategies.dataRouteId, owned));
    await tx.delete(dataRoutes).where(inArray(dataRoutes.id, owned));
    for (const id of owned) {
      await recordAudit(tx, {
        userId: input.userId,
        actorType: 'user',
        action: 'data_route.deleted',
        resourceType: 'data_route',
        resourceId: id,
        context: { withFeed: input.id },
      });
    }
  }
  if (backedUp.length > 0) {
    await tx
      .update(dataRoutes)
      .set({
        fallbackFeedId: null,
        activeSource: 'primary',
        primaryOkSince: null,
        rowVersion: sql`${dataRoutes.rowVersion} + 1`,
      })
      .where(inArray(dataRoutes.id, backedUp));
    for (const id of backedUp) {
      await recordAudit(tx, {
        userId: input.userId,
        actorType: 'user',
        action: 'data_route.fallback_changed',
        resourceType: 'data_route',
        resourceId: id,
        context: { from: input.id, to: null, withFeed: input.id },
      });
    }
  }
  await tx.delete(dataFeedConnections).where(eq(dataFeedConnections.id, input.id));
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'data_feed.deleted',
    resourceType: 'data_feed_connection',
    resourceId: input.id,
    context: { provider: feed.provider, routesDeleted: owned.length },
  });
  // Any gaps it leaves go to the user's other feeds, oldest first.
  const others = await tx
    .select({ id: dataFeedConnections.id })
    .from(dataFeedConnections)
    .orderBy(asc(dataFeedConnections.createdAt));
  for (const other of others) await addMissingRoutes(tx, input.userId, other.id);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export interface RouteInput {
  assetClass: string;
  venue: string | null;
  dataType: DataType;
  primaryFeedId: string;
  fallbackFeedId: string | null;
}

function checkFeedFits(
  feed: { name: string; provider: string; assetClasses: string[] },
  route: { assetClass: string; venue: string | null },
) {
  if (!feed.assetClasses.includes(route.assetClass)) {
    throw new IntegrationError('bad_request', `${feed.name} does not cover ${route.assetClass}`);
  }
  if (!providerCoversVenue(feed.provider, route.venue)) {
    throw new IntegrationError(
      'bad_request',
      route.venue === 'DEMO' || feed.provider === 'demo'
        ? 'Demo instruments can only use a demo feed, and a demo feed only covers them'
        : `${feed.name} cannot serve that venue`,
    );
  }
}

async function checkRouteInput(tx: Transaction, input: RouteInput) {
  if (input.fallbackFeedId && input.fallbackFeedId === input.primaryFeedId) {
    throw new IntegrationError('bad_request', 'Choose a different feed as the fallback');
  }
  const ids = [input.primaryFeedId, ...(input.fallbackFeedId ? [input.fallbackFeedId] : [])];
  const feeds = await tx
    .select()
    .from(dataFeedConnections)
    .where(inArray(dataFeedConnections.id, ids));
  for (const id of ids) {
    const feed = feeds.find((f) => f.id === id);
    if (!feed) throw new IntegrationError('bad_request', 'That feed no longer exists');
    checkFeedFits(feed, input);
  }
}

export async function createRoute(
  tx: Transaction,
  input: RouteInput & { userId: string },
): Promise<RouteSummary> {
  await checkRouteInput(tx, input);
  const [existing] = await tx
    .select({ id: dataRoutes.id })
    .from(dataRoutes)
    .where(
      and(
        eq(dataRoutes.assetClass, input.assetClass as RouteRow['assetClass']),
        input.venue === null ? isNull(dataRoutes.venue) : eq(dataRoutes.venue, input.venue),
        eq(dataRoutes.dataType, input.dataType),
      ),
    );
  if (existing) {
    throw new IntegrationError(
      'conflict',
      'A route for that asset class, venue and data already exists',
    );
  }
  const [row] = await tx
    .insert(dataRoutes)
    .values({
      userId: input.userId,
      assetClass: input.assetClass as RouteRow['assetClass'],
      venue: input.venue,
      dataType: input.dataType,
      primaryFeedId: input.primaryFeedId,
      fallbackFeedId: input.fallbackFeedId,
    })
    .returning({ id: dataRoutes.id });
  if (!row) throw new Error('route insert failed');
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'data_route.created',
    resourceType: 'data_route',
    resourceId: row.id,
    context: { primaryFeedId: input.primaryFeedId, fallbackFeedId: input.fallbackFeedId },
  });
  return getRoute(tx, row.id);
}

type RouteRow = typeof dataRoutes.$inferSelect;

export async function getRoute(tx: Transaction, id: string): Promise<RouteSummary> {
  const route = (await listRoutes(tx)).find((r) => r.id === id);
  if (!route) throw new IntegrationError('not_found', 'Route not found');
  return route;
}

/** Changes a route's feeds; a new primary is audited (§9.4) and takes over at once. */
export async function updateRoute(
  tx: Transaction,
  input: {
    userId: string;
    id: string;
    rowVersion: number;
    primaryFeedId: string;
    fallbackFeedId: string | null;
  },
): Promise<RouteSummary> {
  const [route] = await tx.select().from(dataRoutes).where(eq(dataRoutes.id, input.id));
  if (!route) throw new IntegrationError('not_found', 'Route not found');
  if (route.rowVersion !== input.rowVersion) {
    throw new IntegrationError(
      'conflict',
      'This route changed since you opened it. Reload and try again.',
    );
  }
  await checkRouteInput(tx, {
    assetClass: route.assetClass,
    venue: route.venue,
    dataType: route.dataType,
    primaryFeedId: input.primaryFeedId,
    fallbackFeedId: input.fallbackFeedId,
  });
  const primaryChanged = route.primaryFeedId !== input.primaryFeedId;
  const fallbackChanged = route.fallbackFeedId !== input.fallbackFeedId;
  await tx
    .update(dataRoutes)
    .set({
      primaryFeedId: input.primaryFeedId,
      fallbackFeedId: input.fallbackFeedId,
      // A changed route starts over on its (new) primary.
      ...(primaryChanged || fallbackChanged
        ? { activeSource: 'primary' as const, primaryOkSince: null }
        : {}),
      rowVersion: route.rowVersion + 1,
    })
    .where(eq(dataRoutes.id, input.id));
  if (primaryChanged) {
    await auditPrimaryChange(tx, input.userId, route.id, route.primaryFeedId, input.primaryFeedId);
  }
  if (fallbackChanged) {
    await recordAudit(tx, {
      userId: input.userId,
      actorType: 'user',
      action: 'data_route.fallback_changed',
      resourceType: 'data_route',
      resourceId: route.id,
      context: { from: route.fallbackFeedId, to: input.fallbackFeedId },
    });
  }
  return getRoute(tx, input.id);
}

async function auditPrimaryChange(
  tx: Transaction,
  userId: string,
  routeId: string,
  from: string,
  to: string,
) {
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'data_route.primary_changed',
    resourceType: 'data_route',
    resourceId: routeId,
    context: { from, to },
  });
}

export async function deleteRoute(
  tx: Transaction,
  input: { userId: string; id: string },
): Promise<void> {
  const users = await tx
    .select({ name: strategyLabelSql })
    .from(strategies)
    .where(and(eq(strategies.dataRouteId, input.id), isNull(strategies.deletedAt)));
  if (users.length > 0) {
    throw new IntegrationError(
      'invalid_state',
      `${users.map((u) => u.name).join(', ')} ${users.length === 1 ? 'is' : 'are'} set to use this route`,
    );
  }
  const rows = await tx
    .delete(dataRoutes)
    .where(eq(dataRoutes.id, input.id))
    .returning({ id: dataRoutes.id });
  if (rows.length === 0) throw new IntegrationError('not_found', 'Route not found');
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'data_route.deleted',
    resourceType: 'data_route',
    resourceId: input.id,
  });
}

// ---------------------------------------------------------------------------
// Worker: feed checks
// ---------------------------------------------------------------------------

export async function claimFeedChecks(
  db: Database,
  options: { leaseSeconds: number; everySeconds: number; limit: number },
): Promise<{ feedId: string; userId: string }[]> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_feed_checks(${options.leaseSeconds}, ${options.everySeconds}, ${options.limit})`,
  );
  return rows.map((r) => ({ feedId: r.claimed_id, userId: r.claimed_user }));
}

export interface FeedToCheck {
  id: string;
  name: string;
  provider: string;
  credentialRef: string | null;
  isActive: boolean;
  health: Health;
  config: CustomRestConfig | null;
}

export async function loadFeedToCheck(
  tx: Transaction,
  id: string,
): Promise<FeedToCheck | undefined> {
  const [row] = await tx
    .select({
      id: dataFeedConnections.id,
      name: dataFeedConnections.name,
      provider: dataFeedConnections.provider,
      credentialRef: dataFeedConnections.credentialRef,
      isActive: dataFeedConnections.isActive,
      health: dataFeedConnections.health,
      config: dataFeedConnections.config,
    })
    .from(dataFeedConnections)
    .where(eq(dataFeedConnections.id, id));
  return row ? { ...row, config: (row.config as CustomRestConfig | null) ?? null } : undefined;
}

export interface FeedCheckResult {
  ok: boolean;
  entitlement: Entitlement;
  realtime?: boolean | undefined;
  /** Secret-free, short; shown to the person. */
  error?: string | undefined;
}

/** Stores a check's outcome; an active feed that goes down is announced once. */
export async function recordFeedCheck(
  tx: Transaction,
  input: { userId: string; feed: FeedToCheck; result: FeedCheckResult; now: Date },
): Promise<void> {
  const { feed, result, now } = input;
  const health: Health = result.ok ? 'healthy' : 'down';
  await tx
    .update(dataFeedConnections)
    .set({
      health,
      entitlement: result.entitlement,
      lastCheckedAt: now,
      lastError: result.ok ? null : (result.error ?? 'The check failed').slice(0, 300),
      checkRequestedAt: null,
      checkLeaseExpiresAt: null,
      ...(result.ok ? { lastSuccessAt: now } : {}),
      ...(result.realtime === undefined ? {} : { isRealtime: result.realtime }),
    })
    .where(eq(dataFeedConnections.id, feed.id));
  // Not responding is a configured rule (inventory 1.9; N613), judged on each check.
  // A first check or a platform turned off is not judged as down.
  await evaluateRules(
    tx,
    {
      userId: input.userId,
      scope: 'account',
      subjectId: feed.id,
      label: feed.name,
      link: '/settings/data-feeds',
      readings:
        !feed.isActive || health !== 'down'
          ? { connection_down: '0' }
          : feed.health === 'unknown'
            ? {}
            : { connection_down: '1' },
      unknownWhy: 'The first check failed',
      detail: health === 'down' ? (result.error ?? 'Its last check failed.') : undefined,
    },
    'connection_health',
    now,
  );
  if (feed.health === health) return;
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'system',
    action: 'data_feed.health_changed',
    resourceType: 'data_feed_connection',
    resourceId: feed.id,
    context: { from: feed.health, to: health },
  });
}

// ---------------------------------------------------------------------------
// Runtime: routing and failover
// ---------------------------------------------------------------------------

export interface RoutingFeed {
  id: string;
  name: string;
  provider: string;
  credentialRef: string | null;
  isActive: boolean;
  /** A custom REST feed's description (ADR 0041). */
  config: CustomRestConfig | null;
}

export interface Routing {
  routes: RouteLike[];
  feeds: Map<string, RoutingFeed>;
}

export async function loadRouting(tx: Transaction): Promise<Routing> {
  const [routes, feeds] = await Promise.all([
    loadRoutes(tx),
    tx
      .select({
        id: dataFeedConnections.id,
        name: dataFeedConnections.name,
        provider: dataFeedConnections.provider,
        credentialRef: dataFeedConnections.credentialRef,
        isActive: dataFeedConnections.isActive,
        config: dataFeedConnections.config,
      })
      .from(dataFeedConnections),
  ]);
  return {
    routes,
    feeds: new Map(
      feeds.map((f) => [f.id, { ...f, config: (f.config as CustomRestConfig | null) ?? null }]),
    ),
  };
}

/**
 * Applies one failover step to a route. Conditional on the route's current
 * source, so when several passes see the same outage only one switches it
 * and announces it.
 */
export async function applyFailoverStep(
  tx: Transaction,
  input: {
    userId: string;
    route: RouteLike;
    step: FailoverStep;
    now: Date;
    feeds: Routing['feeds'];
  },
): Promise<boolean> {
  const { route, step, now } = input;
  const name = (id: string | null) => (id ? (input.feeds.get(id)?.name ?? 'a feed') : 'a feed');
  const where = (source: 'primary' | 'fallback') =>
    and(eq(dataRoutes.id, route.id), eq(dataRoutes.activeSource, source));
  switch (step.kind) {
    case 'stay':
      return false;
    case 'primary_recovering': {
      await tx
        .update(dataRoutes)
        .set({ primaryOkSince: new Date(step.since) })
        .where(and(where('fallback'), isNull(dataRoutes.primaryOkSince)));
      return false;
    }
    case 'primary_relapsed': {
      await tx.update(dataRoutes).set({ primaryOkSince: null }).where(where('fallback'));
      return false;
    }
    case 'fail_over':
    case 'switch_back': {
      const to = step.kind === 'fail_over' ? 'fallback' : 'primary';
      const rows = await tx
        .update(dataRoutes)
        .set({ activeSource: to, switchedAt: now, primaryOkSince: null })
        .where(where(to === 'fallback' ? 'primary' : 'fallback'))
        .returning({ id: dataRoutes.id });
      if (rows.length === 0) return false;
      const from = to === 'fallback' ? route.primaryFeedId : route.fallbackFeedId;
      const toFeed = to === 'fallback' ? route.fallbackFeedId : route.primaryFeedId;
      await recordAudit(tx, {
        userId: input.userId,
        actorType: 'system',
        action: to === 'fallback' ? 'data_route.failed_over' : 'data_route.switched_back',
        resourceType: 'data_route',
        resourceId: route.id,
        context: { from, to: toFeed, assetClass: route.assetClass, venue: route.venue },
      });
      await notify(tx, {
        userId: input.userId,
        kind: 'disconnect',
        title:
          to === 'fallback'
            ? `Prices switched to ${name(toFeed)}`
            : `Prices are back on ${name(toFeed)}`,
        body:
          to === 'fallback'
            ? `${name(from)} stopped sending current ${route.assetClass} prices, so the backup feed took over.`
            : `${name(toFeed)} has been healthy for ${FAILOVER.recoverAfterMs / 60_000} minutes.`,
        link: '/settings/data-feeds',
        resourceType: 'data_route',
        resourceId: route.id,
        dedupeKey: `route:${route.id}:${to}:${now.toISOString()}`,
      });
      await logFailover(tx, {
        userId: input.userId,
        to,
        route,
        from: name(from),
        toName: name(toFeed),
        now,
      });
      return true;
    }
  }
}

/**
 * Inventory 3.11 (N608, ADR 0159): prices on a backup feed are logged as one
 * incident per person, open while any route is on its fallback and closed on
 * its own when every route is back on its primary. The switch itself stays
 * automatic and is told by its own notification.
 */
async function logFailover(
  tx: Transaction,
  input: {
    userId: string;
    to: 'fallback' | 'primary';
    route: RouteLike;
    from: string;
    toName: string;
    now: Date;
  },
): Promise<void> {
  const open = await openIncidentOf(tx, 'feed_failover', {});
  const what = `${input.route.assetClass} prices${input.route.venue ? ` (${input.route.venue})` : ''}`;
  if (input.to === 'fallback') {
    const note = `${input.from} stopped sending current ${what}; ${input.toName} took over.`;
    if (open) {
      await recordIncidentEvent(tx, {
        userId: input.userId,
        incidentId: open,
        kind: 'note',
        actor: 'system',
        note,
      });
      return;
    }
    await openIncident(tx, {
      userId: input.userId,
      kind: 'feed_failover',
      summary: `${note} Prices switch back on their own once it has been healthy for ${FAILOVER.recoverAfterMs / 60_000} minutes.`,
      details: { routeId: input.route.id },
      link: '/settings/data-feeds',
      notify: 'never',
    });
    return;
  }
  if (!open) return;
  const [still] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(dataRoutes)
    .where(eq(dataRoutes.activeSource, 'fallback'));
  const note = `${what} are back on ${input.toName}.`;
  if ((still?.n ?? 0) > 0) {
    await recordIncidentEvent(tx, {
      userId: input.userId,
      incidentId: open,
      kind: 'note',
      actor: 'system',
      note,
    });
    return;
  }
  await resolveIncident(tx, {
    userId: input.userId,
    incidentId: open,
    by: 'system',
    event: 'auto_closed',
    note: `${note} Every price route is on its primary feed again.`,
  });
}

/** For tests and screens: feeds an active route currently draws on. */
export function servingFeedId(route: RouteLike): string {
  return route.activeSource === 'fallback' && route.fallbackFeedId
    ? route.fallbackFeedId
    : route.primaryFeedId;
}

const routingInfoCache = new Map<string, { assetClass: string; venue: string }>();

/** An instrument's asset class and venue; instruments are shared and never change these. */
export async function instrumentRoutingInfo(
  tx: Transaction,
  instrumentId: string,
): Promise<{ assetClass: string; venue: string } | undefined> {
  const cached = routingInfoCache.get(instrumentId);
  if (cached) return cached;
  const [row] = await tx
    .select({ assetClass: instruments.assetClass, venue: instruments.venue })
    .from(instruments)
    .where(eq(instruments.id, instrumentId));
  if (row) routingInfoCache.set(instrumentId, row);
  return row;
}
