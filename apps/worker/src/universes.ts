import {
  feedScope,
  instrumentsBySymbol,
  loadRouting,
  membershipPeriodsBetween,
  openCredential,
  registerInstrument,
  spansByInstrument,
  withTenant,
  type CredentialKey,
  type Database,
  type TenantRunner,
} from '@tm/db';
import {
  historicalOnlyProblem,
  isPointInTimeGroup,
  membershipSource,
  POINT_IN_TIME_THROUGH,
  providerCoversVenue,
  resolveRoute,
  stockGroup,
  stockGroupSymbols,
  type BuiltinUniverse,
  type MembershipSpan,
  UnsupportedBarRequestError,
} from '@tm/domain';
import type { MembershipCoverage } from '@tm/backtest';
import type { ProviderRegistry } from './providers';

interface ResolveOptions {
  db: Database;
  userId: string;
  providers: ProviderRegistry;
  privateKey: CredentialKey | undefined;
  now: () => Date;
}

/**
 * Instruments for US stock symbols: those already registered, and the rest
 * confirmed with the tenant's US stock feed in one listing call and
 * registered, as a lookup would. Symbols the feed doesn't list are missing
 * from the result.
 */
export async function resolveStockSymbols(
  options: ResolveOptions & {
    /**
     * Also register symbols that no longer trade but the feed keeps a record of (N770):
     * delisted former index members, so back tests read their old bars. Only the stored
     * membership histories ask for this; a person's lookup never finds a delisted symbol.
     */
    former?: boolean;
  },
  symbols: readonly string[],
): Promise<Map<string, string>> {
  const { db, userId } = options;
  const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { userId }, fn);
  const known = await inTenant((tx) => instrumentsBySymbol(tx, [...symbols]));
  const missing = symbols.filter((s) => !known.has(s));
  if (missing.length === 0) return known;
  // Without a price feed of their own, the admin's shared one finds them (N237, ADR 0084).
  const feeds = await feedScope(db, userId, 'prices');
  await inTenant(async (tx) => {
    const inFeeds: TenantRunner = feeds.shared ? feeds.inTenant : (fn) => fn(tx);
    const routing = await inFeeds(loadRouting);
    const route = resolveRoute(routing.routes, {
      assetClass: 'stock',
      venue: 'US',
      dataType: 'quotes',
    });
    const feed = [route?.primaryFeedId, route?.fallbackFeedId, ...routing.feeds.keys()]
      .map((id) => (id ? routing.feeds.get(id) : undefined))
      .find((f) => {
        const p = f && options.providers[f.provider];
        return f?.isActive && p?.listings && providerCoversVenue(f.provider, 'US');
      });
    const provider = feed && options.providers[feed.provider];
    if (!feed || !provider?.listings) return;
    const credential =
      provider.needsCredential && feed.credentialRef
        ? await inFeeds((t) =>
            openCredential(t, {
              userId: feeds.userId,
              id: feed.credentialRef as string,
              privateKey: options.privateKey,
            }),
          )
        : undefined;
    const ctx = { now: options.now, credential };
    const found = await provider.listings(ctx, missing);
    const left = missing.filter((s) => !found.some((l) => l.symbol === s));
    if (options.former && provider.formerListings && left.length > 0)
      found.push(...(await provider.formerListings(ctx, left)));
    for (const listing of found) {
      known.set(
        listing.symbol,
        await registerInstrument(tx, { ...listing, provider: feed.provider }),
      );
    }
  });
  return known;
}

export interface ResolvedUniverse {
  ids: string[];
  warnings: string[];
  /**
   * Point-in-time membership (N324, ADR 0112): each member's spans in the
   * group, when the group has a history and a date range was asked for. The
   * back test reads members as of each day from these.
   */
  spans?: Map<string, MembershipSpan[]>;
  /** The group's member count and how current its data is, for the result's face (O208). */
  coverage: Omit<MembershipCoverage, 'priceable'>;
}

/**
 * Resolves a built-in stock group (ADR 0080) to instruments for a back test
 * (Design v1.2 item 1). With a date range and a group that has a stored
 * history (the S&P 500, N324; the Nasdaq-100, N765), the members are everyone who was one at some
 * point in the range, with their spans, so the back test reads members as of
 * each day; members that were delisted since and that no feed lists are left
 * out and counted. Otherwise each group is today's member list that ships
 * with the app (the screener's), so a back test over past years carries
 * survivorship bias; the result says so.
 */
export async function resolveBuiltinUniverse(
  options: ResolveOptions & {
    /** Which group; the S&P 500 when absent. */
    group?: BuiltinUniverse;
    /** The back test's days; paper and live runs leave it out and read today's list. */
    range?: { from: string; to: string };
    /** N1001 (ADR 0262): member history only, never today's list; fails outside it. */
    historicalOnly?: boolean;
  },
): Promise<ResolvedUniverse> {
  const group = options.group ?? 'sp500';
  const label = stockGroup(group).label;
  if (options.historicalOnly) {
    const problem = options.range
      ? historicalOnlyProblem(group, options.range.from, options.range.to)
      : 'Historical members only: a back test needs its days to read members as of each day';
    if (problem) throw new UnsupportedBarRequestError(problem);
  }
  if (options.range && isPointInTimeGroup(group)) {
    const periods = await membershipPeriodsBetween(
      options.db,
      group,
      options.range.from,
      options.range.to,
    );
    if (periods.length > 0) {
      const spans = spansByInstrument(periods);
      const unresolved = [...new Set(periods.filter((p) => !p.instrumentId).map((p) => p.symbol))];
      const symbols = new Set(periods.map((p) => p.symbol));
      const warnings = [
        `The ${label} universe follows its members on each day (point in time): ${symbols.size} companies were members at some point in this range`,
      ];
      const source = membershipSource(group, options.range.from, options.range.to);
      // N1001: changes kept by hand after the import are named, with the day they were checked.
      if (source.handKeptChanges > 0)
        warnings.push(
          `${source.handKeptChanges} ${source.handKeptChanges === 1 ? 'change' : 'changes'} to the ${label} in this range ${source.handKeptChanges === 1 ? 'is' : 'are'} kept by hand after the imported history (${source.historyThrough}), last checked ${source.changesChecked}`,
        );
      if (unresolved.length > 0)
        warnings.push(
          `${unresolved.length} of them have no price history in the app (most were delisted after leaving) and were left out: ${unresolved.slice(0, 10).join(', ')}${unresolved.length > 10 ? '…' : ''}`,
        );
      return {
        ids: [...spans.keys()].sort(),
        warnings,
        spans,
        coverage: {
          label,
          asOf: POINT_IN_TIME_THROUGH[group],
          pointInTime: true,
          members: symbols.size,
          source,
          unresolved: unresolved.length,
          ...(options.historicalOnly ? { historicalOnly: true } : {}),
        },
      };
    }
    if (options.historicalOnly)
      throw new UnsupportedBarRequestError(
        `Historical members only: the ${label} member history has no members in ${options.range.from} to ${options.range.to}`,
      );
  }
  const symbols = stockGroupSymbols(group);
  const known = await resolveStockSymbols(options, symbols);
  const warnings = [
    `The ${label} universe is today’s member list, so earlier years leave out companies that have since left it (survivorship bias)`,
  ];
  const left = symbols.filter((s) => !known.has(s));
  if (left.length > 0) {
    warnings.push(
      `${left.length} ${label} members could not be found with your data feed and were left out: ${left.slice(0, 10).join(', ')}${left.length > 10 ? '…' : ''}`,
    );
  }
  return {
    ids: symbols.flatMap((s) => known.get(s) ?? []),
    warnings,
    coverage: {
      label,
      asOf: stockGroup(group).asOf,
      pointInTime: false,
      members: symbols.length,
    },
  };
}
