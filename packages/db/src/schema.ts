import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  char,
  check,
  customType,
  doublePrecision,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Shared column helpers
// ---------------------------------------------------------------------------

const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`);
const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
/** Incremented by the application on every update; used for optimistic concurrency. */
const rowVersion = () => integer('row_version').notNull().default(1);
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const assetClass = pgEnum('asset_class', [
  'stock',
  'etf',
  'option',
  'future',
  'forex',
  'crypto',
  // Indices a strategy watches but never trades, such as the VIX (v1.2 item 5, ADR 0042).
  'index',
]);
/** Whether an instrument can be traded or only watched (v1.2 item 5, ADR 0042). */
export const instrumentKind = pgEnum('instrument_kind', ['tradable', 'indicator_only']);
export const optionRight = pgEnum('option_right', ['call', 'put']);
/** `live` exists in the vocabulary only; CHECK constraints below forbid it (ADR 0002). */
export const tradingMode = pgEnum('trading_mode', ['paper', 'live']);
export const connectionHealth = pgEnum('connection_health', [
  'unknown',
  'healthy',
  'degraded',
  'down',
]);
export const marketDataType = pgEnum('market_data_type', ['quotes', 'trades', 'bars']);
export const feedEntitlement = pgEnum('feed_entitlement', ['unknown', 'entitled', 'not_entitled']);
export const routeSource = pgEnum('route_source', ['primary', 'fallback']);
export const auditActorType = pgEnum('audit_actor_type', ['user', 'system']);

// ---------------------------------------------------------------------------
// Identity (§13.1). The `user` table is shared with the auth library (M0.3).
// ---------------------------------------------------------------------------

export const users = pgTable('user', {
  id: id(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  /**
   * When the person deleted their account (§20 #14, design v1.1 C6). Sign-in
   * is refused from then on; the worker purges the account 30 days later.
   */
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  /** When the purge ran: personal details gone, order and audit records kept. */
  purgedAt: timestamp('purged_at', { withTimezone: true }),
  /**
   * When an admin locked the account (ADR 0037). Sign-in is refused and every
   * session ended until an admin unlocks it.
   */
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  /**
   * The person's member ID, `U0001` in sign-up order (ADR 0056). Issued by the
   * insert trigger from `member_code_sequence` (whatever the insert sent is
   * replaced) and never changed. Sharing names people by it.
   */
  memberCode: text('member_code').notNull().default('').unique(),
  ...timestamps(),
});

/** The single counter behind member IDs (ADR 0056). Only the user insert trigger moves it. */
export const memberCodeSequence = pgTable(
  'member_code_sequence',
  {
    id: integer('id').primaryKey(),
    lastIssued: integer('last_issued').notNull(),
  },
  (t) => [
    check('member_code_sequence_single', sql`${t.id} = 1`),
    check('member_code_sequence_nonnegative', sql`${t.lastIssued} >= 0`),
  ],
);

/**
 * Who may open the admin page (ADR 0037). Granted only from the command line
 * with the owner connection, never from the app; no app role can read or write
 * it except through the admin_* functions.
 */
export const platformAdmins = pgTable('platform_admin', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Whether members without a feed of their own use this admin's data feeds
   * (N238, ADR 0085). Only the oldest admin who shares is used.
   */
  sharesFeeds: boolean('shares_feeds').notNull().default(true),
});

/** Auth library tables (Better Auth). Only the tm_auth role can read them. */
export const sessions = pgTable(
  'session',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    ...timestamps(),
  },
  (t) => [index('session_user_idx').on(t.userId)],
);

export const accounts = pgTable(
  'account',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    /** Password hash for email/password sign-in. */
    password: text('password'),
    ...timestamps(),
  },
  (t) => [index('account_user_idx').on(t.userId)],
);

export const verifications = pgTable(
  'verification',
  {
    id: id(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)],
);

/** Shared rate-limit counters so limits hold across web instances (§16.1). */
export const rateLimits = pgTable('rate_limit', {
  id: id(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
});

/**
 * Invite codes for the controlled launch (§16.4, ADR 0026). The code itself is
 * stored as a SHA-256 hash, so a leaked database row cannot be redeemed. One
 * code admits one person.
 */
export const invites = pgTable(
  'invite',
  {
    id: id(),
    codeHash: char('code_hash', { length: 64 }).notNull().unique(),
    /** Who it was minted for, for the owner's own notes. No email is required. */
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    claimedBy: uuid('claimed_by').references(() => users.id, { onDelete: 'set null' }),
    /**
     * The code's first group of four, so the owner can tell codes apart in the
     * list (N236, ADR 0083). The other twelve characters stay hash-only, so a
     * leaked row still cannot be redeemed. Null for codes minted before 0085.
     */
    codeHint: text('code_hint'),
    /**
     * The whole code, encrypted with a key only the web app holds (N238, ADR 0085), so
     * the admin page can show it again. A leaked row alone still cannot be redeemed.
     * Null for codes minted before 0087 or from the command line.
     */
    codeSealed: text('code_sealed'),
    /** The admin who minted it; null for codes minted from the command line. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    // Only ever the first group of four, never the whole code.
    check('invite_code_hint', sql`${t.codeHint} ~ '^[A-Z2-9]{4}$'`),
  ],
);

/**
 * Fixed-window counters for the app's own rate limits, shared by every web
 * instance (ADR 0025). Only `rate_limit_hit` touches it.
 */
export const apiRateLimits = pgTable('api_rate_limit', {
  key: text('key').primaryKey(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  count: integer('count').notNull(),
});

/** When each worker last showed it was alive, for the system health check (ADR 0025). */
export const serviceHeartbeats = pgTable('service_heartbeat', {
  service: text('service').primaryKey(),
  instance: text('instance').notNull(),
  beatAt: timestamp('beat_at', { withTimezone: true }).notNull(),
});

export const profiles = pgTable(
  'profile',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    displayName: text('display_name').notNull(),
    /** IANA zone. All timestamps are stored in UTC and displayed in this zone (§5.1). */
    timezone: text('timezone').notNull().default('America/New_York'),
    baseCurrency: char('base_currency', { length: 3 }).notNull().default('USD'),
    locale: text('locale').notNull().default('en-US'),
    notificationPrefs: jsonb('notification_prefs').notNull().default({}),
    /**
     * When the person dismissed the new-user guide card or watched the guide to
     * the end (N248, ADR 0088). The card on Strategy Lab shows while this is null;
     * the Help page keeps the video either way.
     */
    guideVideoDoneAt: timestamp('guide_video_done_at', { withTimezone: true }),
    /**
     * The app's colour theme (N454, ADR 0135): `system` follows the computer's
     * light or dark setting; `light`, `warm`, `dim` and `dark` hold regardless.
     */
    theme: text('theme').notNull().default('system'),
    /**
     * Fonts and text sizes per text role (N455, ADR 0136), e.g.
     * `{ content: { font: 'verdana', size: 110 } }`; roles not listed keep the
     * normal look. Checked by textStyleSchema in apps/web/lib/text-style.ts.
     */
    textStyle: jsonb('text_style').notNull().default({}),
    /**
     * The phone's own appearance (N546, ADR 0150), e.g. `{ theme: 'dark',
     * textStyle: { content: { size: 120 } } }`, used only on phones; anything
     * not set follows the computer's. Checked by phoneAppearanceSchema in
     * apps/web/lib/phone-appearance.ts.
     */
    phoneAppearance: jsonb('phone_appearance').notNull().default({}),
    /**
     * The Option chain's layout (N722, ADR 0200): `standard` (calls left,
     * strikes rising down) or `mirrored` (puts left, strikes falling down).
     * Display only.
     */
    chainLayout: text('chain_layout').notNull().default('standard'),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    check('profile_theme', sql`${t.theme} in ('system', 'light', 'warm', 'dim', 'dark')`),
    check('profile_chain_layout', sql`${t.chainLayout} in ('standard', 'mirrored')`),
  ],
);

/**
 * The plan catalog (§4.3; ADR 0022). Global configuration, read-only to the
 * app: a limit changes by updating a row, without a release. `offered` plans
 * are the ones people can choose; exactly one is the default for new users.
 */
export const plans = pgTable(
  'plan',
  {
    code: text('code').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** Price per interval in minor units (cents); 0 for a free plan. */
    priceMinor: integer('price_minor').notNull().default(0),
    currency: char('currency', { length: 3 }).notNull().default('USD'),
    interval: text('interval').notNull().default('month'),
    limits: jsonb('limits').notNull(),
    offered: boolean('offered').notNull().default(false),
    isDefault: boolean('is_default').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    /** The billing provider's price for this plan (ADR 0023); null when it can't be bought. */
    stripePriceId: text('stripe_price_id').unique(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('plan_one_default')
      .on(t.isDefault)
      .where(sql`${t.isDefault}`),
    check('plan_price_not_negative', sql`${t.priceMinor} >= 0`),
    check(
      'plan_paper_only',
      sql`coalesce((${t.limits} ->> 'realIntegrations')::boolean, false) = false`,
    ),
  ],
);

export const entitlements = pgTable('entitlement', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  planCode: text('plan_code')
    .notNull()
    .references(() => plans.code),
  /** Per-user exceptions on top of the plan's limits; usually empty. */
  overrides: jsonb('overrides').notNull().default({}),
  ...timestamps(),
  rowVersion: rowVersion(),
});

export const subscriptionStatus = pgEnum('subscription_status', [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
]);

/**
 * A workspace's subscription as the billing provider last reported it (§13.1;
 * ADR 0023). Webhooks are authoritative; the app writes it only through the
 * apply_subscription function, which also moves the entitlement's plan.
 */
export const subscriptions = pgTable(
  'subscription',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull().default('stripe'),
    customerId: text('customer_id').notNull(),
    subscriptionId: text('subscription_id').unique(),
    status: subscriptionStatus('status'),
    priceId: text('price_id'),
    /** The plan this subscription pays for; the entitlement may differ during a grace period. */
    planCode: text('plan_code').references(() => plans.code),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    /** Set when a payment fails; the paid plan holds until then (ADR 0024). */
    graceEndsAt: timestamp('grace_ends_at', { withTimezone: true }),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
    syncLeaseExpiresAt: timestamp('sync_lease_expires_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [unique('subscription_customer_unique').on(t.provider, t.customerId)],
);

/**
 * Billing webhook events already applied, by the provider's event id, so a
 * replayed event changes nothing (§19.8). Ids and types only; no payloads.
 */
export const billingEvents = pgTable('billing_event', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull().default('stripe'),
  type: text('type').notNull(),
  userId: uuid('user_id'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Audit (§16.2). Append-only, enforced by grants and a trigger. `user_id` has no
// foreign key so the trail outlives account deletion; it must never hold PII
// beyond that identifier (retention policy: §20 #14).
// ---------------------------------------------------------------------------

export const auditEvents = pgTable(
  'audit_event',
  {
    id: id(),
    /** Null only for operator actions that belong to no workspace (invite codes, ADR 0034). */
    userId: uuid('user_id'),
    actorType: auditActorType('actor_type').notNull(),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id'),
    beforeRef: text('before_ref'),
    afterRef: text('after_ref'),
    context: jsonb('context').notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_event_user_time_idx').on(t.userId, t.occurredAt),
    check(
      'audit_event_operator_is_system',
      sql`${t.userId} IS NOT NULL OR ${t.actorType} = 'system'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Reference data (§13.5). Global, read-only for the app role. Ticker is never a key.
// ---------------------------------------------------------------------------

export const instruments = pgTable(
  'instrument',
  {
    id: id(),
    assetClass: assetClass('asset_class').notNull(),
    symbol: text('symbol').notNull(),
    venue: text('venue').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    displayName: text('display_name').notNull(),
    tickSize: numeric('tick_size', { mode: 'string' }).notNull(),
    lotSize: numeric('lot_size', { mode: 'string' }).notNull().default('1'),
    multiplier: numeric('multiplier', { mode: 'string' }).notNull().default('1'),
    underlyingId: uuid('underlying_id'),
    expiry: date('expiry', { mode: 'string' }),
    strike: numeric('strike', { mode: 'string' }),
    optionRight: optionRight('option_right'),
    futureRoot: text('future_root'),
    contractMonth: char('contract_month', { length: 7 }),
    providerIds: jsonb('provider_ids').notNull().default({}),
    isDemo: boolean('is_demo').notNull().default(false),
    /** Indices are indicator-only: conditions read them, no leg or order trades them. */
    kind: instrumentKind('kind').notNull().default('tradable'),
    /** Whether the broker lends it for short selling, as last seen; null when unknown (v1.2 item 8). */
    shortable: boolean('shortable'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({ columns: [t.underlyingId], foreignColumns: [t.id] }),
    check(
      'instrument_index_kind',
      sql`(${t.assetClass}::text = 'index') = (${t.kind} = 'indicator_only')`,
    ),
    unique('instrument_identity_uq')
      .on(t.assetClass, t.symbol, t.venue, t.expiry, t.strike, t.optionRight, t.contractMonth)
      .nullsNotDistinct(),
    check('instrument_tick_positive', sql`${t.tickSize} > 0`),
    check(
      'instrument_option_fields',
      sql`(${t.assetClass} = 'option') = (${t.expiry} IS NOT NULL AND ${t.strike} IS NOT NULL AND ${t.optionRight} IS NOT NULL AND ${t.underlyingId} IS NOT NULL)`,
    ),
    check(
      'instrument_future_fields',
      sql`${t.assetClass} <> 'future' OR (${t.futureRoot} IS NOT NULL AND ${t.contractMonth} IS NOT NULL AND ${t.expiry} IS NOT NULL)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Integrations (§13.4). Phase 1 only provisions demo connections.
// Composite (id, user_id) keys let child rows reference only same-tenant parents.
// ---------------------------------------------------------------------------

/**
 * Provider credentials (§9.2–9.3, §16.1; ADR 0015). The secret is sealed before
 * it reaches the database: an AES-256-GCM data key per secret, wrapped with the
 * worker's RSA public key. The web role can write these columns but cannot read
 * the sealed ones; only the worker's login (tm_secrets) can, and only the worker
 * holds the private key. `hint` keeps the last characters of each field.
 */
export const instrumentLookupStatus = pgEnum('instrument_lookup_status', [
  'pending',
  'found',
  'not_found',
  'failed',
]);

/**
 * A person's request to find a real US stock or ETF by symbol (ADR 0017). The
 * worker answers it through the tenant's data feed, since only it can open
 * the provider key, and registers the instrument it finds.
 */
export const instrumentLookups = pgTable(
  'instrument_lookup',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The ticker to try first; null when what was typed cannot be one. */
    symbol: text('symbol'),
    /** What the person typed: a ticker or a company name (ADR 0029). */
    query: text('query'),
    status: instrumentLookupStatus('status').notNull().default('pending'),
    instrumentId: uuid('instrument_id').references(() => instruments.id),
    /** When nothing trades as the symbol: the closest listings by symbol or name, unregistered. */
    candidates: jsonb('candidates').notNull().default([]),
    /** Short and secret-free; shown to the person. */
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    index('instrument_lookup_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    check('instrument_lookup_symbol', sql`${t.symbol} ~ '^[A-Z][A-Z0-9.]{0,9}$'`),
    check('instrument_lookup_has_text', sql`${t.symbol} IS NOT NULL OR ${t.query} IS NOT NULL`),
    check('instrument_lookup_query', sql`length(${t.query}) BETWEEN 1 AND 60`),
    check(
      'instrument_lookup_found_has_instrument',
      sql`(${t.status} = 'found') = (${t.instrumentId} IS NOT NULL)`,
    ),
  ],
);

export const priceChartStatus = pgEnum('price_chart_status', ['pending', 'ready', 'failed']);

/**
 * A person's request for a price chart in Quantitative Research (ADR 0029).
 * Bars come through the tenant's bars route, which only the worker can open,
 * so the web app queues the request and the worker stores the bars on the row.
 * Rows are short-lived: the worker deletes those older than a day.
 */
export const priceCharts = pgTable(
  'price_chart',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    interval: text('interval').notNull(),
    range: text('range').notNull(),
    /**
     * Price adjustment asked of the feed: split-only for Price charts, split
     * and dividend for the Sentiment mood chart's % lines (N514).
     */
    adjustment: text('adjustment').notNull().default('split_only'),
    /** Inclusive New York dates the bars cover. */
    fromDate: date('from_date').notNull(),
    toDate: date('to_date').notNull(),
    status: priceChartStatus('status').notNull().default('pending'),
    /** `[startMs, open, high, low, close, volume][]`, oldest first. */
    bars: jsonb('bars'),
    warnings: jsonb('warnings').notNull().default([]),
    /** The data feed that answered, by its name in Settings › Data feeds. */
    source: text('source'),
    /** Short and secret-free; shown to the person. */
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    index('price_chart_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    index('price_chart_reuse_idx').on(t.userId, t.instrumentId, t.interval, t.range, t.createdAt),
    check('price_chart_interval', sql`${t.interval} IN ('1m', '5m', '1h', '1d')`),
    check(
      'price_chart_range',
      sql`${t.range} IN ('1d', '1w', '1m', '3m', '6m', '1y', '5y', '10y')`,
    ),
    check('price_chart_dates', sql`${t.fromDate} <= ${t.toDate}`),
    check('price_chart_ready_has_bars', sql`(${t.status} = 'ready') = (${t.bars} IS NOT NULL)`),
  ],
);

export const stockScreenStatus = pgEnum('stock_screen_status', ['pending', 'ready', 'failed']);

/**
 * Stock screens for Quantitative Research (ADR 0030): the web app asks, the
 * worker fills in one row of key values per US stock or ETF the tenant's data
 * feed covers. A cache of provider data, cleared after a day.
 */
export const stockScreens = pgTable(
  'stock_screen',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: stockScreenStatus('status').notNull().default('pending'),
    /** Which stocks: a built-in stock group's members (ADR 0080), or every listing the feed covers ('all'). */
    universe: text('universe').notNull().default('all'),
    /** With universe 'symbols': only these symbols, as Price charts' Prices section asks (N464). */
    symbols: text('symbols').array(),
    /** New York date of the session the screen calls today. */
    sessionDate: date('session_date'),
    /** Row tuples in the order of `SCREEN_TEXT_COLUMNS`, `SCREEN_PRICE_COLUMNS`, lastAt, instrumentId, `SCREEN_FUNDAMENTAL_COLUMNS`. */
    rows: jsonb('rows'),
    rowCount: integer('row_count'),
    warnings: jsonb('warnings').notNull().default([]),
    /** The data feed that answered, by its name in Settings › Data feeds. */
    source: text('source'),
    /** Short and secret-free; shown to the person. */
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    index('stock_screen_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    index('stock_screen_reuse_idx').on(t.userId, t.createdAt),
    // A built-in stock group's id (ADR 0080) or 'all'; the app checks which ids exist.
    check('stock_screen_universe', sql`${t.universe} ~ '^[a-z0-9_]{1,40}$'`),
    check('stock_screen_ready_has_rows', sql`(${t.status} = 'ready') = (${t.rows} IS NOT NULL)`),
  ],
);

export const companyReportStatus = pgEnum('company_report_status', ['pending', 'ready', 'failed']);

/**
 * Company pages for Quantitative Research (ADR 0031): the web app asks for a
 * symbol, the worker fills in the profile, financials and filings from the
 * tenant's company data feed. A cache of provider data, cleared after a day.
 */
export const companyReports = pgTable(
  'company_report',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    status: companyReportStatus('status').notNull().default('pending'),
    /** A `CompanyReport` from `@tm/domain`, once ready. */
    report: jsonb('report'),
    /** The company data feed that answered, by its name in Settings › Data feeds. */
    source: text('source'),
    /** Short and secret-free; shown to the person. */
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    index('company_report_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    index('company_report_reuse_idx').on(t.userId, t.symbol, t.createdAt),
    check('company_report_symbol', sql`${t.symbol} ~ '^[A-Z][A-Z0-9.]{0,9}$'`),
    check(
      'company_report_ready_has_report',
      sql`(${t.status} = 'ready') = (${t.report} IS NOT NULL)`,
    ),
  ],
);

export const newsReportStatus = pgEnum('news_report_status', ['pending', 'ready', 'failed']);

/**
 * News for the ticker pop-up (N659, ADR 0180): the web app asks for a
 * ticker, the worker fills in the latest headlines from the price feed's
 * news service. A cache of provider data, cleared after a day.
 */
export const newsReports = pgTable(
  'news_report',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    status: newsReportStatus('status').notNull().default('pending'),
    /** `NewsArticle[]` from `@tm/domain`, newest first, once ready. */
    articles: jsonb('articles'),
    /** The data feed that answered, by its name in Settings › Data feeds. */
    source: text('source'),
    /** Short and secret-free; shown to the person. */
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    index('news_report_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    index('news_report_reuse_idx').on(t.userId, t.symbol, t.createdAt),
    check('news_report_symbol', sql`${t.symbol} ~ '^[A-Z][A-Z0-9.]{0,9}$'`),
    check(
      'news_report_ready_has_articles',
      sql`(${t.status} = 'ready') = (${t.articles} IS NOT NULL)`,
    ),
  ],
);

export const credentials = pgTable(
  'credential',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    label: text('label').notNull(),
    environment: tradingMode('environment').notNull().default('paper'),
    /** Field name to its masked tail, e.g. { keyId: '••••7Q2A' }. Never the value. */
    hint: jsonb('hint').notNull(),
    /**
     * Fields the provider publishes anyway, kept whole beside the sealed copy
     * (ADR 0240): a TradeStation key's client id goes in the sign-in page's
     * address, so the web app must read it. Never a secret.
     */
    publicFields: jsonb('public_fields').notNull().default({}),
    keyId: text('key_id').notNull(),
    wrappedKey: bytea('wrapped_key').notNull(),
    iv: bytea('iv').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    authTag: bytea('auth_tag').notNull(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [unique('credential_id_user_uq').on(t.id, t.userId)],
);

export const dataFeedConnections = pgTable(
  'data_feed_connection',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    provider: text('provider').notNull(),
    /** The credential this feed signs in with; never the secret itself (§9.2). */
    credentialRef: uuid('credential_ref'),
    assetClasses: assetClass('asset_classes').array().notNull(),
    isRealtime: boolean('is_realtime').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    health: connectionHealth('health').notNull().default('unknown'),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    /** Whether the account may receive this data (§9.2), from the last check. */
    entitlement: feedEntitlement('entitlement').notNull().default('unknown'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    /** A short, secret-free reason from the last failed check. */
    lastError: text('last_error'),
    /** Set by "Test"; the worker checks the feed soon after and clears it. */
    checkRequestedAt: timestamp('check_requested_at', { withTimezone: true }),
    checkLeaseExpiresAt: timestamp('check_lease_expires_at', { withTimezone: true }),
    /**
     * A custom REST feed's description (`CustomRestConfig`, ADR 0041): URLs,
     * sign-in method, JSON paths and limits. Never the key, which is sealed in
     * `credential`. Null for every other provider.
     */
    config: jsonb('config'),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    unique('data_feed_connection_id_user_uq').on(t.id, t.userId),
    check(
      'data_feed_connection_custom_config',
      sql`(${t.provider} = 'custom_rest') = (${t.config} IS NOT NULL)`,
    ),
    foreignKey({
      name: 'data_feed_connection_credential_fk',
      columns: [t.credentialRef, t.userId],
      foreignColumns: [credentials.id, credentials.userId],
    }),
  ],
);

export const customFeedTestStatus = pgEnum('custom_feed_test_status', [
  'pending',
  'succeeded',
  'failed',
]);

/**
 * "Test" on a custom REST feed before it is saved (ADR 0041): the web app
 * stores the description and the symbol, the worker fetches and maps one
 * daily-bars and one quote answer and stores what it read or the exact
 * reason it failed. Saving needs a succeeded test of the same description
 * and key. Cleared after a day.
 */
export const customFeedTests = pgTable(
  'custom_feed_test',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The checked description, as it would be saved. */
    config: jsonb('config').notNull(),
    /** sha256 of the canonical description and the key's id, matched on save. */
    digest: text('digest').notNull(),
    credentialRef: uuid('credential_ref'),
    symbol: text('symbol').notNull(),
    status: customFeedTestStatus('status').notNull().default('pending'),
    /** What was read: a few bars, their count and the quote; secret-free. */
    result: jsonb('result'),
    /** The failure, exact and secret-free. */
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'custom_feed_test_credential_fk',
      columns: [t.credentialRef, t.userId],
      foreignColumns: [credentials.id, credentials.userId],
    }).onDelete('cascade'),
    index('custom_feed_test_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    check('custom_feed_test_symbol', sql`${t.symbol} ~ '^[A-Z][A-Z0-9.-]{0,11}$'`),
  ],
);

/**
 * What custom REST feeds answered, kept in the database (ADR 0041) so a
 * back test, a chart and every worker reuse one fetch: daily bars per symbol
 * and date range, and the latest quote per symbol.
 */
export const customFeedCache = pgTable(
  'custom_feed_cache',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    feedId: uuid('feed_id').notNull(),
    kind: text('kind').notNull(),
    symbol: text('symbol').notNull(),
    /** New York dates for bars; empty for a quote. */
    rangeFrom: text('range_from').notNull().default(''),
    rangeTo: text('range_to').notNull().default(''),
    payload: jsonb('payload').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('custom_feed_cache_key').on(t.feedId, t.kind, t.symbol, t.rangeFrom, t.rangeTo),
    foreignKey({
      name: 'custom_feed_cache_feed_fk',
      columns: [t.feedId, t.userId],
      foreignColumns: [dataFeedConnections.id, dataFeedConnections.userId],
    }).onDelete('cascade'),
    check('custom_feed_cache_kind', sql`${t.kind} in ('bars', 'quote')`),
  ],
);

/**
 * Requests each custom REST feed has made, per minute and per day, counted in
 * the database so every worker keeps to the same limit (ADR 0041).
 */
export const customFeedUsage = pgTable(
  'custom_feed_usage',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    feedId: uuid('feed_id').notNull(),
    period: text('period').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [
    uniqueIndex('custom_feed_usage_key').on(t.feedId, t.period, t.windowStart),
    foreignKey({
      name: 'custom_feed_usage_feed_fk',
      columns: [t.feedId, t.userId],
      foreignColumns: [dataFeedConnections.id, dataFeedConnections.userId],
    }).onDelete('cascade'),
    check('custom_feed_usage_period', sql`${t.period} in ('minute', 'day')`),
  ],
);

export const dataRoutes = pgTable(
  'data_route',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    assetClass: assetClass('asset_class').notNull(),
    venue: text('venue'),
    dataType: marketDataType('data_type').notNull(),
    primaryFeedId: uuid('primary_feed_id').notNull(),
    fallbackFeedId: uuid('fallback_feed_id'),
    /** Which feed prices come from now; the runtime fails over and back (ADR 0016). */
    activeSource: routeSource('active_source').notNull().default('primary'),
    switchedAt: timestamp('switched_at', { withTimezone: true }),
    /** While on the fallback: since when the primary has looked healthy again. */
    primaryOkSince: timestamp('primary_ok_since', { withTimezone: true }),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    unique('data_route_id_user_uq').on(t.id, t.userId),
    foreignKey({
      columns: [t.primaryFeedId, t.userId],
      foreignColumns: [dataFeedConnections.id, dataFeedConnections.userId],
    }),
    foreignKey({
      columns: [t.fallbackFeedId, t.userId],
      foreignColumns: [dataFeedConnections.id, dataFeedConnections.userId],
    }),
    unique('data_route_target_uq')
      .on(t.userId, t.assetClass, t.venue, t.dataType)
      .nullsNotDistinct(),
    check(
      'data_route_fallback_present',
      sql`${t.activeSource} = 'primary' OR ${t.fallbackFeedId} IS NOT NULL`,
    ),
    check(
      'data_route_fallback_differs',
      sql`${t.fallbackFeedId} IS NULL OR ${t.fallbackFeedId} <> ${t.primaryFeedId}`,
    ),
  ],
);

export const brokerConnections = pgTable(
  'broker_connection',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    provider: text('provider').notNull(),
    environment: tradingMode('environment').notNull().default('paper'),
    credentialRef: uuid('credential_ref'),
    isActive: boolean('is_active').notNull().default(true),
    health: connectionHealth('health').notNull().default('unknown'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    /** Short and secret-free; shown to the person. */
    lastError: text('last_error'),
    /** Set by Connect or Test; the worker checks the platform and discovers its accounts. */
    checkRequestedAt: timestamp('check_requested_at', { withTimezone: true }),
    checkLeaseExpiresAt: timestamp('check_lease_expires_at', { withTimezone: true }),
    /**
     * When the person acknowledged, on adding it, that a live platform trades
     * real money (Phase 7 P3, ADR 0109). Required for a live platform.
     */
    realMoneyAcknowledgedAt: timestamp('real_money_acknowledged_at', { withTimezone: true }),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    unique('broker_connection_id_user_uq').on(t.id, t.userId),
    foreignKey({
      name: 'broker_connection_credential_fk',
      columns: [t.credentialRef, t.userId],
      foreignColumns: [credentials.id, credentials.userId],
    }),
    check(
      'broker_connection_live_acknowledged',
      sql`${t.environment} = 'paper' or ${t.realMoneyAcknowledgedAt} is not null`,
    ),
  ],
);

/**
 * A platform's sign-in at a provider that signs in with OAuth, TradeStation
 * first (ADR 0240). The owner signs in himself on the provider's page; the
 * web app keeps a hash of the state it sent and seals the code it gets back,
 * and only the worker opens the code, exchanges it and seals the refresh
 * token. Access tokens stay in the worker's memory. tm_app never reads the
 * sealed columns; tm_secrets reads only them.
 */
export const brokerSignIns = pgTable(
  'broker_sign_in',
  {
    brokerConnectionId: uuid('broker_connection_id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** waiting (sent to sign in), code_received, signed_in, failed. */
    status: text('status').notNull().default('waiting'),
    stateHash: text('state_hash'),
    stateExpiresAt: timestamp('state_expires_at', { withTimezone: true }),
    /** The callback address sent with the state; the code exchange must name it again. */
    redirectUri: text('redirect_uri'),
    codeKeyId: text('code_key_id'),
    codeWrappedKey: bytea('code_wrapped_key'),
    codeIv: bytea('code_iv'),
    codeCiphertext: bytea('code_ciphertext'),
    codeAuthTag: bytea('code_auth_tag'),
    codeReceivedAt: timestamp('code_received_at', { withTimezone: true }),
    tokenKeyId: text('token_key_id'),
    tokenWrappedKey: bytea('token_wrapped_key'),
    tokenIv: bytea('token_iv'),
    tokenCiphertext: bytea('token_ciphertext'),
    tokenAuthTag: bytea('token_auth_tag'),
    signedInAt: timestamp('signed_in_at', { withTimezone: true }),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
    /** Short and secret-free; shown to the person. */
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'broker_sign_in_connection_fk',
      columns: [t.brokerConnectionId, t.userId],
      foreignColumns: [brokerConnections.id, brokerConnections.userId],
    }).onDelete('cascade'),
    check(
      'broker_sign_in_status',
      sql`${t.status} in ('waiting', 'code_received', 'signed_in', 'failed')`,
    ),
  ],
);

export const tradingAccounts = pgTable(
  'trading_account',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    brokerConnectionId: uuid('broker_connection_id').notNull(),
    nickname: text('nickname').notNull(),
    /** The broker's own account id, matched on rediscovery; shown only masked. */
    externalId: text('external_id'),
    maskedExternalId: text('masked_external_id').notNull(),
    mode: tradingMode('mode').notNull().default('paper'),
    currency: char('currency', { length: 3 }).notNull(),
    /** Supported asset classes, order types, time-in-force values, etc. */
    capabilities: jsonb('capabilities').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    /**
     * Equity before anything the app traded (ADR 0020): fixed for the demo
     * account, taken from the broker at the first valuation for others.
     */
    startingEquity: numeric('starting_equity'),
    valuedAt: timestamp('valued_at', { withTimezone: true }),
    valuationLeaseExpiresAt: timestamp('valuation_lease_expires_at', { withTimezone: true }),
    /**
     * Account limits (Phase 7 P1, D4; ADR 0107), above each strategy's own:
     * gross exposure of every run on the account, and the loss in one New
     * York trading day that halts them all. Null means no account limit.
     */
    maxExposure: numeric('max_exposure'),
    dailyLossLimit: numeric('daily_loss_limit'),
    /**
     * N781 (spec Dec 18 P1-2): the largest fall from the account's high-water
     * mark, in %, before new entries are held; null for none. The budget for
     * running allocations as a % of equity (100 = the whole account). Symbols
     * beyond the built-in leveraged and volatility ETFs whose strategies need a
     * daily loss limit to start.
     */
    maxDrawdownPct: numeric('max_drawdown_pct'),
    allocationHeadroomPct: numeric('allocation_headroom_pct').notNull().default('100'),
    /**
     * N932 (ADR 0234): stock/ETF runs and options runs may share this account.
     * Off by default, which keeps the account split of ADR 0123.
     */
    mixedTrading: boolean('mixed_trading').notNull().default(false),
    lossLimitSymbols: text('loss_limit_symbols')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * A halt: the account kill switch stops every run until it is released;
     * the daily loss limit holds new entries for the rest of `haltDate`; the
     * drawdown limit holds new entries until a person releases it (N781).
     */
    haltKind: text('halt_kind').$type<'kill_switch' | 'daily_loss' | 'drawdown'>(),
    haltedAt: timestamp('halted_at', { withTimezone: true }),
    haltReason: text('halt_reason'),
    /** New York date of a daily-loss halt; it ends with that day. */
    haltDate: date('halt_date'),
    /**
     * Prices for runs on the account (Phase 7 P2, ADR 0108), when it has a feed
     * chain (`account_feed`): what to do when the feed pricing it stops, null
     * for the default of its kind (paper: the fallback; live: pause), the feed
     * pricing it now, and since when the primary has looked healthy again.
     */
    feedFailure: text('feed_failure').$type<'fallback' | 'pause'>(),
    feedActiveId: uuid('feed_active_id').references(() => dataFeedConnections.id, {
      onDelete: 'set null',
    }),
    feedPrimaryOkSince: timestamp('feed_primary_ok_since', { withTimezone: true }),
    /**
     * Pilot mode (Phase 7 P3, ADR 0109): a live account starts under hard caps
     * per order and on total exposure, until a person ends pilot mode on
     * purpose. Paper accounts have none.
     */
    pilotMaxOrder: numeric('pilot_max_order'),
    pilotMaxExposure: numeric('pilot_max_exposure'),
    pilotEndedAt: timestamp('pilot_ended_at', { withTimezone: true }),
    /**
     * What the broker last reported (ADR 0109), for pattern-day-trader
     * awareness: day trades in the rolling five days, equity, and whether it is
     * a margin account.
     */
    brokerDayTrades: integer('broker_day_trades'),
    brokerEquity: numeric('broker_equity'),
    brokerMargin: boolean('broker_margin'),
    /**
     * The options level in force as the broker last reported it, 0–3 (options
     * brief v0.2 §5.4, ADR 0123); null until it has said. Never assumed.
     */
    brokerOptionsLevel: smallint('broker_options_level'),
    /**
     * Account monitoring (N467, ADR 0139): the broker's latest figures, each
     * as it reported them, and when (`brokerFiguresAt`), so every figure shown
     * carries its age. Written by the valuation in session and by the
     * broker-figures poll outside it.
     */
    brokerCash: numeric('broker_cash'),
    brokerBuyingPower: numeric('broker_buying_power'),
    brokerOptionsBuyingPower: numeric('broker_options_buying_power'),
    brokerRegtBuyingPower: numeric('broker_regt_buying_power'),
    brokerLongMarketValue: numeric('broker_long_market_value'),
    brokerShortMarketValue: numeric('broker_short_market_value'),
    brokerInitialMargin: numeric('broker_initial_margin'),
    brokerMaintenanceMargin: numeric('broker_maintenance_margin'),
    brokerLastEquity: numeric('broker_last_equity'),
    brokerFiguresAt: timestamp('broker_figures_at', { withTimezone: true }),
    /**
     * Orders open at the broker that the app did not place (N467): a count,
     * about how much they hold, and a few of them, as of `brokerOrdersAt`.
     */
    brokerUntrackedOrders: jsonb('broker_untracked_orders'),
    /**
     * What the broker says the account holds (N514): one entry per position
     * with its quantity, price and value as the broker reported them, as of
     * `brokerPositionsAt`. Written with the broker figures.
     */
    brokerPositions: jsonb('broker_positions'),
    brokerPositionsAt: timestamp('broker_positions_at', { withTimezone: true }),
    brokerOrdersAt: timestamp('broker_orders_at', { withTimezone: true }),
    /** The broker-figures poll's own queue (N467): when it last asked, and its lease. */
    brokerPolledAt: timestamp('broker_polled_at', { withTimezone: true }),
    brokerPollLeaseExpiresAt: timestamp('broker_poll_lease_expires_at', { withTimezone: true }),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    check(
      'trading_account_limits_positive',
      sql`(${t.maxExposure} is null or ${t.maxExposure} > 0) and (${t.dailyLossLimit} is null or ${t.dailyLossLimit} > 0)`,
    ),
    check(
      'trading_account_guardrails',
      sql`(${t.maxDrawdownPct} is null or (${t.maxDrawdownPct} > 0 and ${t.maxDrawdownPct} <= 100)) and ${t.allocationHeadroomPct} > 0 and ${t.allocationHeadroomPct} <= 1500`,
    ),
    check(
      'trading_account_halt',
      sql`(${t.haltKind} is null) = (${t.haltedAt} is null) and (${t.haltKind} is null or ${t.haltKind} in ('kill_switch', 'daily_loss', 'drawdown')) and ((coalesce(${t.haltKind}, '') = 'daily_loss') = (${t.haltDate} is not null))`,
    ),
    foreignKey({
      columns: [t.brokerConnectionId, t.userId],
      foreignColumns: [brokerConnections.id, brokerConnections.userId],
    }).onDelete('cascade'),
    unique('trading_account_id_user_uq').on(t.id, t.userId),
    unique('trading_account_external_uq').on(t.brokerConnectionId, t.externalId),
    uniqueIndex('trading_account_one_default_idx')
      .on(t.userId)
      .where(sql`${t.isDefault}`),
    check(
      'trading_account_pilot',
      sql`(${t.pilotMaxOrder} is null or ${t.pilotMaxOrder} > 0) and (${t.pilotMaxExposure} is null or ${t.pilotMaxExposure} > 0)`,
    ),
    check(
      'trading_account_options_level',
      sql`${t.brokerOptionsLevel} is null or ${t.brokerOptionsLevel} between 0 and 3`,
    ),
    check(
      'trading_account_feed_failure',
      sql`${t.feedFailure} is null or ${t.feedFailure} in ('fallback', 'pause')`,
    ),
  ],
);

/**
 * N959 (ADR 0242): one row per order sent to a broker that keeps no client
 * order id (TradeStation). It is written and committed before the order goes,
 * and TradeStation's OrderID is linked to it after, so a send whose answer was
 * lost is known, and is never sent twice.
 *
 * state: sending (on its way, or its answer was lost), sent (OrderID linked),
 * refused (TradeStation said no), not_sent (it never left the app).
 */
export const brokerSends = pgTable(
  'broker_send',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull(),
    clientOrderId: text('client_order_id').notNull(),
    brokerOrderId: text('broker_order_id'),
    state: text('state').notNull().default('sending'),
    symbol: text('symbol').notNull(),
    side: text('side').notNull(),
    quantity: numeric('quantity').notNull(),
    message: text('message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'broker_send_account_fk',
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    unique('broker_send_client_uq').on(t.accountId, t.clientOrderId),
    uniqueIndex('broker_send_broker_uq')
      .on(t.accountId, t.brokerOrderId)
      .where(sql`${t.brokerOrderId} is not null`),
    check('broker_send_state', sql`${t.state} in ('sending', 'sent', 'refused', 'not_sent')`),
    check('broker_send_linked', sql`(${t.state} = 'sent') = (${t.brokerOrderId} is not null)`),
  ],
);

/**
 * An account's own data feeds, in order (Phase 7 P2, ADR 0108): position 0 is
 * its primary, the rest its fallbacks. An account without any prices through
 * the data routes, as before.
 */
export const accountFeeds = pgTable(
  'account_feed',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull(),
    feedId: uuid('feed_id').notNull(),
    position: integer('position').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'account_feed_account_fk',
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'account_feed_feed_fk',
      columns: [t.feedId, t.userId],
      foreignColumns: [dataFeedConnections.id, dataFeedConnections.userId],
    }).onDelete('cascade'),
    unique('account_feed_feed_uq').on(t.accountId, t.feedId),
    unique('account_feed_position_uq').on(t.accountId, t.position),
    check('account_feed_position', sql`${t.position} >= 0`),
  ],
);

// ---------------------------------------------------------------------------
// Strategies (§6.1–6.3, §13.2; proposal §4.4). The definition is one validated
// JSON document (schema in @tm/domain). The draft is mutable; versions are
// immutable snapshots, protected by grants and a trigger.
// ---------------------------------------------------------------------------

export const strategyStatus = pgEnum('strategy_status', [
  'created',
  'under_testing',
  'actively_executing',
  'off',
]);
export const strategyPhase = pgEnum('strategy_phase', ['entry', 'exit']);
export const strategyInstrumentRole = pgEnum('strategy_instrument_role', ['condition', 'order']);

export const strategies = pgTable(
  'strategy',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: strategyStatus('status').notNull().default('created'),
    draftDefinition: jsonb('draft_definition').notNull(),
    draftSchemaVersion: integer('draft_schema_version').notNull(),
    /** sha256 of the canonical draft JSON; compared with versions and back tests. */
    draftHash: text('draft_hash').notNull(),
    /** Options or Stock-ETF (N412, ADR 0126), derived from the draft at every save. */
    category: text('category').notNull().default('stock_etf'),
    /** Latest immutable version. FK added in 0005_strategy_security (circular). */
    currentVersionId: uuid('current_version_id'),
    hasBeenActive: boolean('has_been_active').notNull().default(false),
    baseCurrency: char('base_currency', { length: 3 }).notNull(),
    timezone: text('timezone').notNull(),
    dataRouteId: uuid('data_route_id'),
    defaultAccountId: uuid('default_account_id'),
    /**
     * The theory (Library record) this strategy refers to (ADR 0054). Many
     * strategies may refer to the same theory (ADR 0071). Null only until the
     * first save with instruments.
     */
    libraryEntryId: uuid('library_entry_id').references(
      (): AnyPgColumn => strategyLibraryEntries.id,
    ),
    /**
     * The strategy's own Strategy Lab number (ADR 0065, N182): convention v3
     * rules with record type S, e.g. S00032-SD, from the Lab's own counter.
     * Issued by a trigger once the timeframe and asset-class letters are set
     * (first save with instruments); never changes or is reused.
     */
    labNumber: text('lab_number'),
    labSequenceNo: integer('lab_sequence_no'),
    labTimeframeCode: text('lab_timeframe_code'),
    labAssetClassCode: text('lab_asset_class_code'),
    /** The convention version whose letter tables the number was issued under. */
    labConventionVersion: text('lab_convention_version').references(
      (): AnyPgColumn => conventionVersions.label,
    ),
    labNumberedAt: timestamp('lab_numbered_at', { withTimezone: true }),
    /**
     * False while the letters are provisional (ADR 0068): a strategy is numbered
     * when it is created, before it trades anything, with the default letters SD;
     * the first save with instruments settles them. The digits never change.
     */
    labLettersSettled: boolean('lab_letters_settled').notNull().default(true),
    /** The share this strategy was copied from (ADR 0056); never changes once set. */
    receivedShareId: uuid('received_share_id').references((): AnyPgColumn => strategyShares.id),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** Soft delete: versions and history stay linked to orders (§6.2). */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    unique('strategy_id_user_uq').on(t.id, t.userId),
    foreignKey({
      columns: [t.dataRouteId, t.userId],
      foreignColumns: [dataRoutes.id, dataRoutes.userId],
    }),
    foreignKey({
      columns: [t.defaultAccountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }),
    index('strategy_user_updated_idx').on(t.userId, t.updatedAt),
    // Many strategies may refer to one theory (ADR 0071, N199); the D6 one-to-one rule is gone.
    index('strategy_library_entry_idx')
      .on(t.libraryEntryId)
      .where(sql`${t.libraryEntryId} is not null and ${t.deletedAt} is null`),
    // Lab numbers are global and never reused, deleted strategies included.
    uniqueIndex('strategy_lab_number_uq').on(t.labNumber),
    uniqueIndex('strategy_lab_sequence_uq').on(t.labSequenceNo),
    check(
      'strategy_lab_number_shape',
      sql`${t.labNumber} is null or (${t.labNumber} = 'S' || lpad(${t.labSequenceNo}::text, greatest(5, length(${t.labSequenceNo}::text)), '0') || '-' || ${t.labAssetClassCode} || ${t.labTimeframeCode} and ${t.labConventionVersion} is not null and ${t.labNumberedAt} is not null)`,
    ),
    check('strategy_name_length', sql`char_length(${t.name}) between 1 and 120`),
    check('strategy_description_length', sql`char_length(${t.description}) <= 2000`),
    check('strategy_tags_count', sql`coalesce(array_length(${t.tags}, 1), 0) <= 20`),
    check('strategy_category', sql`${t.category} in ('options', 'stock_etf')`),
  ],
);

export const strategyVersions = pgTable(
  'strategy_version',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    strategyId: uuid('strategy_id').notNull(),
    versionNo: integer('version_no').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    definition: jsonb('definition').notNull(),
    definitionHash: text('definition_hash').notNull(),
    /**
     * Options or Stock-ETF (N412, ADR 0126), derived from the definition when
     * the version is written; versions never change, so neither does this.
     */
    category: text('category').notNull().default('stock_etf'),
    /**
     * This version changed the strategy's initial capital (N535, ADR 0148):
     * at Start, from the editor (also while runs are live, the one change a
     * running strategy allows), or when the field was first filled in from a
     * running run. Version history marks it as a capital change.
     */
    capitalChange: boolean('capital_change').notNull().default(false),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.strategyId, t.userId],
      foreignColumns: [strategies.id, strategies.userId],
    }).onDelete('cascade'),
    unique('strategy_version_id_user_uq').on(t.id, t.userId),
    unique('strategy_version_no_uq').on(t.strategyId, t.versionNo),
    check('strategy_version_no_positive', sql`${t.versionNo} > 0`),
    check('strategy_version_category', sql`${t.category} in ('options', 'stock_etf')`),
  ],
);

export const strategyInstruments = pgTable(
  'strategy_instrument',
  {
    userId: uuid('user_id').notNull(),
    strategyId: uuid('strategy_id').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    phase: strategyPhase('phase').notNull(),
    role: strategyInstrumentRole('role').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.strategyId, t.userId],
      foreignColumns: [strategies.id, strategies.userId],
    }).onDelete('cascade'),
    unique('strategy_instrument_uq').on(t.strategyId, t.instrumentId, t.phase, t.role),
    index('strategy_instrument_lookup_idx').on(t.userId, t.instrumentId),
  ],
);

export const strategyStatusChanges = pgTable(
  'strategy_status_change',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    strategyId: uuid('strategy_id').notNull(),
    fromStatus: strategyStatus('from_status').notNull(),
    toStatus: strategyStatus('to_status').notNull(),
    versionId: uuid('version_id'),
    reason: text('reason'),
    acknowledgedWarnings: text('acknowledged_warnings')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.strategyId, t.userId],
      foreignColumns: [strategies.id, strategies.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.versionId, t.userId],
      foreignColumns: [strategyVersions.id, strategyVersions.userId],
    }),
    index('strategy_status_change_strategy_idx').on(t.strategyId, t.changedAt),
  ],
);

// ---------------------------------------------------------------------------
// Back tests (§7, §13.3, §14.2; ADR 0009). A run pins an immutable strategy
// version; the worker claims queued runs through SECURITY DEFINER functions and
// then works inside the run's tenant like any other request.
// ---------------------------------------------------------------------------

export const backtestRunStatus = pgEnum('backtest_run_status', [
  'queued',
  'running',
  'completed',
  'failed',
  'canceled',
]);

export const backtestRuns = pgTable(
  'backtest_run',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    strategyId: uuid('strategy_id').notNull(),
    versionId: uuid('version_id').notNull(),
    definitionHash: text('definition_hash').notNull(),
    status: backtestRunStatus('status').notNull().default('queued'),
    /** Validated `BacktestInputs` from @tm/backtest. */
    inputs: jsonb('inputs').notNull(),
    dataSource: text('data_source').notNull(),
    engineVersion: text('engine_version'),
    dataVersions: text('data_versions')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** `BacktestMetrics`, for lists and the activation gate. */
    summary: jsonb('summary'),
    /** Equity, contributions, fills, warnings and assumptions (`BacktestResult` minus trades). */
    result: jsonb('result'),
    error: text('error'),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    attempts: integer('attempts').notNull().default(0),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    /**
     * N774 (spec Dec 18 Q4): the running attempt's last heartbeat: its stage and bars
     * done out of the total (`BacktestProgress`). Null until a worker reports.
     */
    progress: jsonb('progress'),
    /**
     * N812: which runner ran the run (its RUNNER_NAME, such as "Railway staging worker") and
     * the code commit it ran, written at each claim and kept after the run finishes (unlike
     * leaseOwner). Null for runs from before N812, and for a queued run.
     */
    ranOn: text('ran_on'),
    ranCommit: text('ran_commit'),
    /**
     * N820: on the Mac Studio, the commit of the companion that claimed and ran the run, when
     * it is not the engine's (ran_commit stays the engine's: parity compares it). Null on
     * Railway, and when the companion does not send it.
     */
    runnerCommit: text('runner_commit'),
    /**
     * N836: a correction shown beside what a finished run recorded (such as a wrong commit),
     * so the record itself is never rewritten. N851: also why a run the Studio had taken was
     * sent to Railway. Null for nearly every run.
     */
    runNote: text('run_note'),
    /**
     * N817: the "Back tests run on" setting the run was claimed under (`railway` or `studio`);
     * null while queued and for runs from before N817. N836: a run Railway takes because the
     * Studio cannot serve it keeps `studio` here, with ran_on naming Railway.
     */
    claimedUnder: text('claimed_under'),
    /** N817: whether the run's legs trade options (ADR 0123), set when it is queued. */
    optionsLegs: boolean('options_legs').notNull().default(false),
    /**
     * N836: whether the run reads data the Mac Studio's store does not serve yet (options,
     * hourly bars, 5-minute bars), set when it is queued. Railway's worker takes such a run
     * whatever the "Back tests run on" setting says, and the Studio never does.
     */
    railwayOnly: boolean('railway_only').notNull().default(false),
    /**
     * N824: a run a platform admin sent to one runner whatever the "Back tests run on" setting
     * says (`studio`, for the parity runs before the setting is switched). Railway's worker never
     * claims a run pinned to the Studio; the Studio claims it even while the setting is Railway.
     * Null for every other run.
     */
    /**
     * N947: handed back by a short-only Studio claim (near the afternoon outlook runs) as too
     * long; such claims pass it over, any other claim takes it.
     */
    studioLong: boolean('studio_long').notNull().default(false),
    pinnedRunner: text('pinned_runner'),
    /**
     * N817 (ADR 0223, decision 5): the Studio's market-store version and its data-through
     * day, recorded beside ran_on; null for runs on Railway.
     */
    storeVersion: text('store_version'),
    dataThrough: date('data_through'),
    /**
     * N836: what the store read from Alpaca or Railway for this run before it started, with the
     * days (a sentence); null when it held everything.
     */
    storeFetched: text('store_fetched'),
    /**
     * N883 (ADR 0224): the completed run against the market (`StoredMarketComparison`), written
     * by the worker after the run; null until then, and for runs from before it ("not computed").
     */
    vsMarket: jsonb('vs_market'),
    /** N883: when the worker may next compute it; null when there is nothing to do. */
    vsMarketDue: timestamp('vs_market_due', { withTimezone: true }),
    vsMarketAttempts: integer('vs_market_attempts').notNull().default(0),
    /**
     * N995 (ADR 0257): the Mass Test set the run belongs to, its place in it (1 = latest period),
     * the set's size and each run's length (a look-back). All null for a single run.
     */
    massTestId: uuid('mass_test_id'),
    massTestRun: smallint('mass_test_run'),
    massTestRuns: smallint('mass_test_runs'),
    massTestEach: text('mass_test_each'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('backtest_run_id_user_uq').on(t.id, t.userId),
    foreignKey({
      columns: [t.strategyId, t.userId],
      foreignColumns: [strategies.id, strategies.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.versionId, t.userId],
      foreignColumns: [strategyVersions.id, strategyVersions.userId],
    }),
    index('backtest_run_strategy_idx').on(t.strategyId, t.createdAt),
    index('backtest_run_mass_test_idx')
      .on(t.massTestId)
      .where(sql`${t.massTestId} is not null`),
    index('backtest_run_queue_idx')
      .on(t.createdAt)
      .where(sql`${t.status} in ('queued', 'running')`),
    index('backtest_run_vs_market_due_idx')
      .on(t.vsMarketDue)
      .where(sql`${t.vsMarketDue} is not null`),
    check(
      'backtest_run_finished',
      sql`(${t.status} in ('completed', 'failed', 'canceled')) = (${t.finishedAt} is not null)`,
    ),
    check('backtest_run_error_length', sql`char_length(${t.error}) <= 500`),
    check('backtest_run_ran_on_length', sql`char_length(${t.ranOn}) <= 100`),
    check('backtest_run_ran_commit_length', sql`char_length(${t.ranCommit}) <= 64`),
    check('backtest_run_runner_commit_length', sql`char_length(${t.runnerCommit}) <= 64`),
    check('backtest_run_store_fetched_length', sql`char_length(${t.storeFetched}) <= 500`),
    check('backtest_run_note_length', sql`char_length(${t.runNote}) <= 1600`),
    check(
      'backtest_run_claimed_under',
      sql`${t.claimedUnder} is null or ${t.claimedUnder} in ('railway', 'studio')`,
    ),
    check('backtest_run_store_version_length', sql`char_length(${t.storeVersion}) <= 64`),
    check(
      'backtest_run_mass_test',
      sql`(${t.massTestId} is null and ${t.massTestRun} is null and ${t.massTestRuns} is null and ${t.massTestEach} is null) or (${t.massTestId} is not null and ${t.massTestRun} between 1 and ${t.massTestRuns} and ${t.massTestRuns} between 2 and 12 and char_length(${t.massTestEach}) <= 8)`,
    ),
    check(
      'backtest_run_pinned_runner',
      sql`${t.pinnedRunner} is null or ${t.pinnedRunner} = 'studio'`,
    ),
  ],
);

export const backtestTrades = pgTable(
  'backtest_trade',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runId: uuid('run_id').notNull(),
    cycle: integer('cycle').notNull(),
    status: text('status').notNull(),
    entryTime: timestamp('entry_time', { withTimezone: true }),
    exitTime: timestamp('exit_time', { withTimezone: true }),
    grossPnl: numeric('gross_pnl').notNull(),
    costs: numeric('costs').notNull(),
    netPnl: numeric('net_pnl').notNull(),
    returnPct: numeric('return_pct'),
    /** `BacktestTradeLeg[]`: each leg's side, quantity and average price. */
    legs: jsonb('legs').notNull(),
    /** Why the cycle exited (v1.2): exit condition, time stop or rebalance. Null on older runs. */
    exitReason: text('exit_reason'),
    /** Two-sided strategies (v1.2 item 8): long or short, and the entry group's name. */
    direction: text('direction'),
    entryGroup: text('entry_group'),
    /** Risk-based sizing (v1.2 item 9): equity, risk %, ATR at entry, stop distance, quantity. */
    sizing: jsonb('sizing'),
    /** ATR stop (v1.2 item 9): ATR at entry, entry price and the fixed stop level. */
    atrStop: jsonb('atr_stop'),
    /** Expected-move exit (ADR 0053): the move at entry and the fixed band. */
    expectedMove: jsonb('expected_move'),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.userId],
      foreignColumns: [backtestRuns.id, backtestRuns.userId],
    }).onDelete('cascade'),
    unique('backtest_trade_cycle_uq').on(t.runId, t.cycle),
    check('backtest_trade_status', sql`${t.status} in ('closed', 'open', 'aborted')`),
    check(
      'backtest_trade_exit_reason',
      sql`${t.exitReason} is null or ${t.exitReason} in ('condition', 'time_stop', 'rebalance', 'atr_stop', 'expected_move', 'trailing_stop', 'session_end', 'strategy_trailing_stop', 'option_target', 'option_dte', 'expired_worthless', 'exercised', 'assigned', 'closed_before_expiry', 'dividend_risk', 'bars_stopped')`,
    ),
    check(
      'backtest_trade_direction',
      sql`${t.direction} is null or ${t.direction} in ('long', 'short')`,
    ),
  ],
);

/**
 * A rules or state-machine back test's position timeline (ADR 0133, N452),
 * in pages of TIMELINE_PAGE_ROWS rows: the book after each fill. Lives in the
 * Research Store with the trades; process runs keep theirs on the result.
 */
export const backtestPositionPages = pgTable(
  'backtest_position_page',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runId: uuid('run_id').notNull(),
    /** 0-based. */
    page: integer('page').notNull(),
    /** `PositionTimelineRow[]`, in fill order. */
    rows: jsonb('rows').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.userId],
      foreignColumns: [backtestRuns.id, backtestRuns.userId],
    }).onDelete('cascade'),
    unique('backtest_position_page_uq').on(t.runId, t.page),
    check('backtest_position_page_page', sql`${t.page} >= 0`),
  ],
);

/**
 * N997 (ADR 0258, Strategy Tune 1a): a traced back test's session-by-session record, in pages
 * of TRACE_PAGE_ROWS rows. Research data like the position timeline: same tenant rule and
 * purge, cloud-resident, read only by the run's owner in the app (never an agent tool, N964).
 */
export const backtestTracePages = pgTable(
  'backtest_trace_page',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runId: uuid('run_id').notNull(),
    /** 0-based. */
    page: integer('page').notNull(),
    /** `SessionTraceRow[]` or, for a group run (N998), `GroupTraceRow[]`; oldest first. */
    rows: jsonb('rows').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.userId],
      foreignColumns: [backtestRuns.id, backtestRuns.userId],
    }).onDelete('cascade'),
    unique('backtest_trace_page_uq').on(t.runId, t.page),
    check('backtest_trace_page_page', sql`${t.page} >= 0`),
  ],
);

/**
 * N1006 (ADR 0267, Strategy Tune 2a): the tries ledger. Each "What if" is one row: the current
 * version, the copy that states the change, the two whole runs and the score (percentages and
 * counts only, `WhatIfScore`). Tries from studies outside the app are added by hand (`study`,
 * no copy or runs). A row is never deleted with its copy: a try stays counted.
 */
export const strategyTries = pgTable(
  'strategy_try',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The strategy the change is tried against, and its version at the time. */
    baseStrategyId: uuid('base_strategy_id').notNull(),
    baseVersionId: uuid('base_version_id'),
    /** The copy that states the change; null for a study try, and once the copy is deleted. */
    candidateStrategyId: uuid('candidate_strategy_id'),
    candidateVersionId: uuid('candidate_version_id'),
    /** `what_if` (scored in the app) or `study` (recorded by hand). */
    kind: text('kind').notNull(),
    /** The change in the owner's words. */
    change: text('change').notNull(),
    baseRunId: uuid('base_run_id'),
    candidateRunId: uuid('candidate_run_id'),
    /** `running` until both runs are scored, then `scored`; `failed` with `failure`; `recorded`. */
    status: text('status').notNull(),
    score: jsonb('score'),
    failure: text('failure'),
    scoredAt: timestamp('scored_at', { withTimezone: true }),
    /**
     * `try` (a declared change scored to be kept or dropped; the count the search's deflation
     * and overfitting checks will use) or `diagnosis` (a look that changed nothing; it counts
     * toward seen years only). Every What if is a try.
     */
    purpose: text('purpose').notNull().default('try'),
    /** Years a hand-entered look read; What if years come from its runs. */
    years: integer('years').array(),
    /** A hand-entered look's outcome in words and percentages. */
    outcome: text('outcome'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      columns: [t.baseStrategyId, t.userId],
      foreignColumns: [strategies.id, strategies.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.candidateStrategyId],
      foreignColumns: [strategies.id],
    }).onDelete('set null'),
    foreignKey({
      columns: [t.baseRunId],
      foreignColumns: [backtestRuns.id],
    }).onDelete('set null'),
    foreignKey({
      columns: [t.candidateRunId],
      foreignColumns: [backtestRuns.id],
    }).onDelete('set null'),
    index('strategy_try_base_idx').on(t.baseStrategyId, t.createdAt),
    index('strategy_try_running_idx')
      .on(t.status)
      .where(sql`${t.status} = 'running'`),
    check('strategy_try_kind', sql`${t.kind} in ('what_if', 'study')`),
    check('strategy_try_status', sql`${t.status} in ('running', 'scored', 'failed', 'recorded')`),
    check('strategy_try_change_length', sql`char_length(${t.change}) between 1 and 2000`),
    check('strategy_try_failure_length', sql`char_length(${t.failure}) <= 500`),
    check('strategy_try_purpose', sql`${t.purpose} in ('try', 'diagnosis')`),
    check('strategy_try_outcome_length', sql`char_length(${t.outcome}) <= 500`),
    check('strategy_try_what_if_is_try', sql`${t.kind} <> 'what_if' or ${t.purpose} = 'try'`),
  ],
);

// ---------------------------------------------------------------------------
// Paper execution (§6.5–6.9, §8, §13.3–13.4; ADR 0010). A runtime runs one
// pinned strategy version; each Entry-to-Exit pass is a cycle. Order intents
// are immutable (§8.2); the broker's view of each order lives beside the
// intent in `broker_order`, and every change is appended to `order_event`.
// ---------------------------------------------------------------------------

export const runtimeStatus = pgEnum('runtime_status', ['running', 'paused', 'stopped']);
export const cycleStatus = pgEnum('cycle_status', [
  'entry_working',
  'open',
  'exit_working',
  'closed',
  'aborted',
]);
/** Canonical order states (§8.4), mirrored from `ORDER_STATES` in @tm/domain. */
export const orderState = pgEnum('order_state', [
  'planned',
  'scheduled',
  'pending_risk',
  'ready',
  'submitted',
  'acknowledged',
  'partially_filled',
  'filled',
  'canceled',
  'rejected',
  'expired',
  'failed',
]);
export const scheduledActionStatus = pgEnum('scheduled_action_status', [
  'pending',
  'done',
  'canceled',
]);

export const strategyRuntimes = pgTable(
  'strategy_runtime',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    strategyId: uuid('strategy_id').notNull(),
    versionId: uuid('version_id').notNull(),
    /**
     * The account this run trades on (Phase 7 P0, N308): every order of the run goes
     * here, whatever account the strategy's legs name. Null only on stopped runs that
     * never had one (migration 0103).
     */
    accountId: uuid('account_id'),
    mode: tradingMode('mode').notNull().default('paper'),
    /**
     * N958 (ADR 0241): a live run in its dry run. Its orders go to the app's
     * simulator, never to the broker: the decisions are real, the fills are
     * simulated. Only a live run can be in a dry run.
     */
    dryRun: boolean('dry_run').notNull().default(false),
    status: runtimeStatus('status').notNull().default('running'),
    pauseReason: text('pause_reason'),
    /**
     * N671 (ADR 0185): who paused the run by hand, and when. Set only by a
     * person's Pause; such a pause never resumes on its own. Null for the
     * app's own pauses and for running or stopped runs.
     */
    pausedBy: uuid('paused_by'),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    /** Trigger state and day-start equity carried between passes (`RuntimeState` in db/runtime.ts). */
    state: jsonb('state').notNull().default({}),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
    startedBy: uuid('started_by').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    stoppedBy: uuid('stopped_by'),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    /** Last resume; automatic pauses only count rejections after it. */
    resumedAt: timestamp('resumed_at', { withTimezone: true }),
    /**
     * Whether the run's version has an options leg (options brief v0.2 §5.6,
     * ADR 0123), fixed at Start: options runs and stock/ETF runs never share
     * an account.
     */
    tradesOptions: boolean('trades_options').notNull().default(false),
    /**
     * The capital the run sizes and limits against, chosen at Start (N400). Runs started
     * before it was chosen keep the former fixed $100,000 (migration 0122).
     */
    startingCapital: numeric('starting_capital').notNull().default('100000'),
    /**
     * N772 (spec Dec 18 Q3): the run stops itself at this time; a strategy tagged
     * test gets 7 days from Start unless the person chose otherwise.
     */
    runUntil: timestamp('run_until', { withTimezone: true }),
    /** N772: the run stops itself once its first cycle has closed. */
    stopAfterFirstCycle: boolean('stop_after_first_cycle').notNull().default(false),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    unique('strategy_runtime_id_user_uq').on(t.id, t.userId),
    foreignKey({
      columns: [t.strategyId, t.userId],
      foreignColumns: [strategies.id, strategies.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.versionId, t.userId],
      foreignColumns: [strategyVersions.id, strategyVersions.userId],
    }),
    foreignKey({
      name: 'strategy_runtime_account_fk',
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    // One active run per strategy and account; a strategy may run on several accounts (N308).
    uniqueIndex('strategy_runtime_one_active_idx')
      .on(t.strategyId, t.accountId)
      .where(sql`${t.status} <> 'stopped'`),
    index('strategy_runtime_account_idx').on(t.accountId),
    check('strategy_runtime_account', sql`${t.accountId} is not null or ${t.status} = 'stopped'`),
    index('strategy_runtime_lease_idx')
      .on(t.leaseExpiresAt)
      .where(sql`${t.status} = 'running'`),
    check(
      'strategy_runtime_stopped',
      sql`(${t.status} = 'stopped') = (${t.stoppedAt} is not null)`,
    ),
    check('strategy_runtime_pause_reason_length', sql`char_length(${t.pauseReason}) <= 500`),
    // N671: a hand pause belongs to a paused run, with its time.
    check(
      'strategy_runtime_paused_by',
      sql`${t.pausedBy} is null or (${t.status} = 'paused' and ${t.pausedAt} is not null)`,
    ),
    check('strategy_runtime_starting_capital', sql`${t.startingCapital} > 0`),
  ],
);

export const strategyCycles = pgTable(
  'strategy_cycle',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    seq: integer('seq').notNull(),
    status: cycleStatus('status').notNull().default('entry_working'),
    entryTriggerEventId: uuid('entry_trigger_event_id'),
    exitTriggerEventId: uuid('exit_trigger_event_id'),
    entryTriggeredAt: timestamp('entry_triggered_at', { withTimezone: true }).notNull(),
    positionOpenedAt: timestamp('position_opened_at', { withTimezone: true }),
    exitTriggeredAt: timestamp('exit_triggered_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    realizedPnl: numeric('realized_pnl'),
    /** `CycleState` from @tm/domain, apart from `status`, which has its own column. */
    state: jsonb('state').notNull(),
    note: text('note'),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    unique('strategy_cycle_id_user_uq').on(t.id, t.userId),
    unique('strategy_cycle_seq_uq').on(t.runtimeId, t.seq),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    check('strategy_cycle_seq_positive', sql`${t.seq} > 0`),
    check(
      'strategy_cycle_closed',
      sql`(${t.status} in ('closed', 'aborted')) = (${t.closedAt} is not null)`,
    ),
  ],
);

/**
 * A state-machine run's transitions (state-machine brief v1.4 §2.6, ADR 0124
 * P3a): one row per switch of state, and one for the rebalance a run makes at
 * Start. Rows are never deleted; only the outcome, its rounds and the day it
 * completed move. A transition that places orders has a cycle of its own, so
 * its orders take the usual order path; one that switched with no orders has
 * none.
 */
export const strategyTransitions = pgTable(
  'strategy_transition',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    cycleId: uuid('cycle_id'),
    /** The session date of the close that decided it. */
    decidedOn: date('decided_on').notNull(),
    fromStateId: text('from_state_id'),
    toStateId: text('to_state_id').notNull(),
    /** The row that won; null for the Start rebalance. */
    rowId: text('row_id'),
    /** The winning row's checks on that close (`ConditionCheck[]` from @tm/backtest). */
    why: jsonb('why').notNull().default([]),
    /**
     * Start rows only (N523, ADR 0147): how the replay entered the state the run
     * started in. The close of the replay's last switch, the state it left, the
     * row that won and that row's checks on that close. A row of null with a
     * date is the fallback state no switch had left yet; all null means not
     * recorded (runs started before N523).
     */
    enteredOn: date('entered_on'),
    enteredFromStateId: text('entered_from_state_id'),
    enteredRowId: text('entered_row_id'),
    enteredWhy: jsonb('entered_why'),
    outcome: text('outcome').notNull(),
    /** Rounds of orders placed toward the target (§2.4). */
    rounds: integer('rounds').notNull().default(0),
    completedOn: date('completed_on'),
    ...timestamps(),
  },
  (t) => [
    unique('strategy_transition_id_user_uq').on(t.id, t.userId),
    unique('strategy_transition_seq_uq').on(t.runtimeId, t.seq),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.cycleId, t.userId],
      foreignColumns: [strategyCycles.id, strategyCycles.userId],
    }).onDelete('cascade'),
    check('strategy_transition_seq_positive', sql`${t.seq} > 0`),
    // `process`: a unit of an options process moved between blocks (ADR 0127, N422).
    check('strategy_transition_kind', sql`${t.kind} in ('start', 'switch', 'process')`),
    check(
      'strategy_transition_outcome',
      sql`${t.outcome} in ('switched_no_orders', 'rebalancing', 'done', 'incomplete', 'stuck', 'superseded', 'expired', 'assigned', 'closed_early', 'filled')`,
    ),
  ],
);

/**
 * A state machine run's decision at each close (N619): the rows tested from the
 * top, each with its truth and its checks' values (`ConditionCheck[]`), up to the
 * row that decided. One per run and close, kept as history; the strategy's
 * execution page shows them under "Why this state?".
 */
export const machineCloseDecisions = pgTable(
  'machine_close_decision',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    /** The session date of the close. */
    decidedOn: date('decided_on').notNull(),
    /** The state held coming into the close. */
    fromStateId: text('from_state_id').notNull(),
    /** The state after it. */
    stateId: text('state_id').notNull(),
    kind: text('kind').notNull(),
    /** A stay's reason: row, same_state, unknown or no_row. */
    reason: text('reason'),
    /** The row that decided; null when no row was true. */
    rowId: text('row_id'),
    /** `{ rowId, truth, why }[]` in the order tested. */
    rows: jsonb('rows').notNull().default([]),
    /**
     * Where the readings came from (N652): `CloseProvenance`, kept at decision
     * time. Null for closes kept before it was recorded.
     */
    provenance: jsonb('provenance'),
    ...timestamps(),
  },
  (t) => [
    unique('machine_close_decision_close_uq').on(t.runtimeId, t.decidedOn),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    check('machine_close_decision_kind', sql`${t.kind} in ('switch', 'stay')`),
  ],
);

/**
 * A Wheel's sales (Wheel brief v0.5, G1, N407, N408, ADR 0126): each put or
 * call a Wheel run sold to open, and what became of it. The run holds one
 * long-lived cycle; these rows are its history, rebuilt from the run's own
 * fills on every pass (`syncWheelSales`), so they always agree with the book.
 */
export const wheelSales = pgTable(
  'wheel_sale',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    cycleId: uuid('cycle_id').notNull(),
    /** The sell-to-open order (or a process's buy to open); one sale per order. */
    openIntentId: uuid('open_intent_id').notNull(),
    /** The process block that opened it (ADR 0127, P2); null on older rows. */
    blockId: text('block_id'),
    /**
     * The process unit whose position it opened (cycle-records brief v0.2
     * §4.4), 1 to U; null on rows from before it was kept, and on an order
     * shared by several units.
     */
    unit: integer('unit'),
    /** The order whose fill closed the last of it (§3.2); null while open and on older rows. */
    closeIntentId: uuid('close_intent_id'),
    /** `long` for a contract a process bought to open (N421). */
    side: text('side').notNull().default('short'),
    /** The contract sold. */
    instrumentId: uuid('instrument_id').notNull(),
    optionRight: text('option_right').notNull(),
    strike: numeric('strike').notNull(),
    expiry: date('expiry', { mode: 'string' }).notNull(),
    contracts: numeric('contracts').notNull(),
    /** Cash taken in, net of fees, in dollars. */
    premium: numeric('premium').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    status: text('status').notNull().default('open'),
    /** For an assignment or call-away: the broker's record of it (O275). */
    confirmation: text('confirmation').notNull().default('none'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** Cash paid to buy it back (a roll or a stop), in dollars; 0 otherwise. */
    closeCost: numeric('close_cost').notNull().default('0'),
    /** Called away: the shares' average cost then, and (strike − cost) × shares. */
    shareBasis: numeric('share_basis'),
    sharePl: numeric('share_pl'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('wheel_sale_id_user_uq').on(t.id, t.userId),
    unique('wheel_sale_open_uq').on(t.runtimeId, t.openIntentId),
    index('wheel_sale_runtime_idx').on(t.runtimeId, t.openedAt),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.cycleId, t.userId],
      foreignColumns: [strategyCycles.id, strategyCycles.userId],
    }).onDelete('cascade'),
    check('wheel_sale_right', sql`${t.optionRight} in ('put', 'call')`),
    check('wheel_sale_side', sql`${t.side} in ('short', 'long')`),
    check(
      'wheel_sale_status',
      sql`${t.status} in ('open', 'expired', 'assigned', 'called_away', 'bought_back', 'sold', 'superseded')`,
    ),
    check(
      'wheel_sale_confirmation',
      sql`${t.confirmation} in ('none', 'awaiting', 'confirmed', 'superseded')`,
    ),
    check('wheel_sale_contracts_positive', sql`${t.contracts} > 0`),
  ],
);

export const triggerEvents = pgTable(
  'trigger_event',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    cycleId: uuid('cycle_id'),
    phase: strategyPhase('phase').notNull(),
    /** Time of the newest market data the evaluation used. */
    dataTime: timestamp('data_time', { withTimezone: true }).notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull().defaultNow(),
    /** Truth of the condition tree: true, false or unknown (missing or stale data). */
    result: text('result').notNull(),
    /** Whether the trigger mode and debounce rules let it fire (§6.5 step 6). */
    qualified: boolean('qualified').notNull(),
    /** Evaluated leaf values by node id. */
    values: jsonb('values').notNull(),
    /**
     * Why it came out as it did (N742, ADR 0206): `TriggerExplain` from
     * @tm/domain/trigger-explain, per comparison and with the holding's
     * anchors. Null on events recorded before it, and on options-process events.
     */
    detail: jsonb('detail'),
  },
  (t) => [
    unique('trigger_event_id_user_uq').on(t.id, t.userId),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.cycleId, t.userId],
      foreignColumns: [strategyCycles.id, strategyCycles.userId],
    }).onDelete('cascade'),
    index('trigger_event_runtime_idx').on(t.runtimeId, t.evaluatedAt),
    check('trigger_event_result', sql`${t.result} in ('true', 'false', 'unknown')`),
  ],
);

export const scheduledActions = pgTable(
  'scheduled_action',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    cycleId: uuid('cycle_id').notNull(),
    kind: text('kind').notNull(),
    phase: text('phase').notNull(),
    legId: text('leg_id'),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    /** The durable event the timing is relative to (§6.8), e.g. `order_event`. */
    referenceKind: text('reference_kind'),
    referenceId: uuid('reference_id'),
    /** One action per purpose, so a restarted worker cannot schedule it twice. */
    dedupeKey: text('dedupe_key').notNull(),
    status: scheduledActionStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('scheduled_action_id_user_uq').on(t.id, t.userId),
    unique('scheduled_action_dedupe_uq').on(t.userId, t.dedupeKey),
    foreignKey({
      columns: [t.cycleId, t.userId],
      foreignColumns: [strategyCycles.id, strategyCycles.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    index('scheduled_action_due_idx')
      .on(t.dueAt)
      .where(sql`${t.status} = 'pending'`),
    check('scheduled_action_kind', sql`${t.kind} in ('submit_leg', 'leg_timeout', 'expire_order')`),
    check('scheduled_action_phase', sql`${t.phase} in ('entry', 'exit', 'flatten')`),
    check('scheduled_action_done', sql`(${t.status} = 'pending') = (${t.doneAt} is null)`),
  ],
);

export const orderIntents = pgTable(
  'order_intent',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    strategyId: uuid('strategy_id').notNull(),
    versionId: uuid('version_id').notNull(),
    cycleId: uuid('cycle_id').notNull(),
    phase: text('phase').notNull(),
    plannedOrderId: text('planned_order_id'),
    /** Entry batch or Exit round the leg belongs to; part of the idempotency key. */
    attempt: integer('attempt').notNull().default(1),
    legLabel: text('leg_label').notNull(),
    triggerEventId: uuid('trigger_event_id'),
    scheduledActionId: uuid('scheduled_action_id'),
    eligibleAt: timestamp('eligible_at', { withTimezone: true }).notNull(),
    accountId: uuid('account_id').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    side: text('side').notNull(),
    direction: text('direction').notNull(),
    quantity: numeric('quantity').notNull(),
    orderType: text('order_type').notNull(),
    limitPrice: numeric('limit_price'),
    stopPrice: numeric('stop_price'),
    timeInForce: text('time_in_force').notNull(),
    extendedHours: boolean('extended_hours').notNull().default(false),
    referencePrice: numeric('reference_price').notNull(),
    /** `RiskCheckResult` from @tm/domain: every check that ran, with limits and values. */
    risk: jsonb('risk').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    source: text('source').notNull().default('strategy'),
    /** Why a safety close was placed, in words (N306); required when `source` is 'system'. */
    closeReason: text('close_reason'),
    /** The data feed whose price this order was placed on (Phase 7 P2, ADR 0108). */
    pricedByFeedId: uuid('priced_by_feed_id'),
    /**
     * N743 (ADR 0207): what `referencePrice` is. `ReferenceDetail` from
     * @tm/domain: for an order decided while the regular session is closed,
     * the session close it was decided on, with the feed's last trade kept
     * beside it. Null on orders before N743 and on orders decided in session
     * (their reference is the feed's last trade).
     */
    referenceDetail: jsonb('reference_detail'),
    /**
     * Options legs only (options brief v0.2 §§6.2, 6.3, 7.1; ADR 0123): the
     * contract list version, the decision-time and (if it differs) release-time
     * resolution, the quote the limit came from and any re-price. Null on every
     * stock and ETF order.
     */
    optionDetail: jsonb('option_detail'),
    /**
     * Options combos (options brief v0.2 §5.5, ADR 0123 Phase O2): the combo's
     * own client order id, shared by the leg intents sent as one multi-leg
     * broker order. Null on every other order.
     */
    orderGroupId: text('order_group_id'),
    mode: tradingMode('mode').notNull().default('paper'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('order_intent_id_user_uq').on(t.id, t.userId),
    unique('order_intent_idempotency_uq').on(t.userId, t.idempotencyKey),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.cycleId, t.userId],
      foreignColumns: [strategyCycles.id, strategyCycles.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.versionId, t.userId],
      foreignColumns: [strategyVersions.id, strategyVersions.userId],
    }),
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.triggerEventId, t.userId],
      foreignColumns: [triggerEvents.id, triggerEvents.userId],
    }),
    index('order_intent_cycle_idx').on(t.cycleId, t.createdAt),
    index('order_intent_user_created_idx').on(t.userId, t.createdAt),
    index('order_intent_group_idx')
      .on(t.orderGroupId)
      .where(sql`${t.orderGroupId} is not null`),
    check('order_intent_quantity_positive', sql`${t.quantity} > 0`),
    check('order_intent_phase', sql`${t.phase} in ('entry', 'exit', 'flatten')`),
    check('order_intent_direction', sql`${t.direction} in ('buy', 'sell')`),
    check(
      'order_intent_side',
      sql`${t.side} in ('buy', 'sell', 'sell_short', 'buy_to_cover', 'close', 'reduce')`,
    ),
    check(
      'order_intent_order_type',
      sql`${t.orderType} in ('market', 'limit', 'stop', 'stop_limit')`,
    ),
    check('order_intent_tif', sql`${t.timeInForce} in ('day', 'gtc', 'ioc', 'fok')`),
    check('order_intent_source', sql`${t.source} in ('strategy', 'user', 'system')`),
    check(
      'order_intent_close_reason',
      sql`${t.source} <> 'system' or coalesce(char_length(btrim(${t.closeReason})), 0) > 0`,
    ),
    check('order_intent_close_reason_length', sql`char_length(${t.closeReason}) <= 1500`),
  ],
);

export const brokerOrders = pgTable(
  'broker_order',
  {
    intentId: uuid('intent_id').primaryKey(),
    userId: uuid('user_id').notNull(),
    state: orderState('state').notNull(),
    brokerOrderId: text('broker_order_id'),
    rawStatus: text('raw_status'),
    filledQuantity: numeric('filled_quantity').notNull().default('0'),
    averagePrice: numeric('average_price'),
    fees: numeric('fees').notNull().default('0'),
    overfilled: boolean('overfilled').notNull().default(false),
    reason: text('reason'),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    filledAt: timestamp('filled_at', { withTimezone: true }),
    terminalAt: timestamp('terminal_at', { withTimezone: true }),
    ...timestamps(),
    rowVersion: rowVersion(),
  },
  (t) => [
    foreignKey({
      columns: [t.intentId, t.userId],
      foreignColumns: [orderIntents.id, orderIntents.userId],
    }).onDelete('cascade'),
    index('broker_order_state_idx').on(t.userId, t.state),
    check('broker_order_filled_nonnegative', sql`${t.filledQuantity} >= 0`),
    check('broker_order_reason_length', sql`char_length(${t.reason}) <= 500`),
  ],
);

export const orderEvents = pgTable(
  'order_event',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    intentId: uuid('intent_id').notNull(),
    /** Insertion order; several events can share one transaction's timestamp. */
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    /** Who caused it: the app, the broker, a person, or reconciliation (§16.2). */
    source: text('source').notNull(),
    fromState: orderState('from_state'),
    toState: orderState('to_state'),
    /** The broker's update id; a repeat of the same id is ignored (§8.5). */
    brokerEventId: text('broker_event_id'),
    /** Normalized update, including the raw broker status. Never holds secrets. */
    payload: jsonb('payload').notNull(),
    providerAt: timestamp('provider_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.intentId, t.userId],
      foreignColumns: [orderIntents.id, orderIntents.userId],
    }).onDelete('cascade'),
    unique('order_event_broker_uq').on(t.intentId, t.brokerEventId),
    index('order_event_intent_idx').on(t.intentId, t.seq),
    check('order_event_source', sql`${t.source} in ('app', 'broker', 'user', 'reconciliation')`),
  ],
);

export const fills = pgTable(
  'fill',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    intentId: uuid('intent_id').notNull(),
    brokerFillId: text('broker_fill_id').notNull(),
    quantity: numeric('quantity').notNull(),
    price: numeric('price').notNull(),
    fee: numeric('fee').notNull().default('0'),
    filledAt: timestamp('filled_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * `trade` for every broker fill. `expiry` (options brief v0.2 §8.3, ADR
     * 0123): an option contract that expired worthless, settled at 0 by the
     * options lifecycle job. `assignment` and `exercise` (Phase O2): a
     * contract leaving at 0 on assignment or exercise, and the shares it
     * delivered at its strike. Only these may have a price of 0.
     */
    kind: text('kind').notNull().default('trade'),
  },
  (t) => [
    foreignKey({
      columns: [t.intentId, t.userId],
      foreignColumns: [orderIntents.id, orderIntents.userId],
    }).onDelete('cascade'),
    unique('fill_broker_uq').on(t.intentId, t.brokerFillId),
    index('fill_user_time_idx').on(t.userId, t.filledAt),
    check('fill_quantity_positive', sql`${t.quantity} > 0`),
    check(
      'fill_price_positive',
      sql`${t.price} > 0 or (${t.kind} in ('expiry', 'assignment', 'exercise') and ${t.price} = 0)`,
    ),
    check('fill_kind', sql`${t.kind} in ('trade', 'expiry', 'assignment', 'exercise')`),
  ],
);

/**
 * The account's open batch (N686, ADR 0189; O-049): one row per account and
 * session once the 9:27 AM ET batch has been put together.
 */
export const openBatches = pgTable(
  'open_batch',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    /** The session's New York date. */
    sessionDate: text('session_date').notNull(),
    formedAt: timestamp('formed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('open_batch_account_session_uq').on(t.accountId, t.sessionDate)],
);

/**
 * One symbol of an open batch where runs went opposite ways: the net that went
 * to the broker (none when the orders cancelled out) and how it was booked.
 */
export const openBatchOrders = pgTable(
  'open_batch_order',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => openBatches.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    symbol: text('symbol').notNull(),
    /** Null when buys and sells cancelled out: no broker order. */
    direction: text('direction'),
    quantity: numeric('quantity').notNull(),
    /** The net order's client order id at the broker. */
    clientOrderId: text('client_order_id').notNull().unique('open_batch_order_client_uq'),
    brokerOrderId: text('broker_order_id'),
    atOpen: boolean('at_open').notNull().default(false),
    /**
     * `pending` not yet sent; `sent` working at the broker; `awaiting_price`
     * cancelled out, or the net order ended unfilled: booked at the official
     * open; `booked`.
     */
    state: text('state').notNull().default('pending'),
    /** Every broker update for the net order, as read. */
    updates: jsonb('updates')
      .notNull()
      .default(sql`'[]'::jsonb`),
    filledQuantity: numeric('filled_quantity').notNull().default('0'),
    averagePrice: numeric('average_price'),
    /** The one price every run's order was booked at. */
    price: numeric('price'),
    /** `net_fill`, `official_open`, `first_trade` or `session_price`. */
    priceSource: text('price_source'),
    reason: text('reason'),
    /** Members' signed bookings against the net order's signed fill. */
    tieOut: jsonb('tie_out'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    bookedAt: timestamp('booked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('open_batch_order_account_idx').on(t.accountId, t.state),
    check(
      'open_batch_order_state',
      sql`${t.state} in ('pending', 'sent', 'awaiting_price', 'booked')`,
    ),
    check(
      'open_batch_order_direction',
      sql`${t.direction} is null or ${t.direction} in ('buy', 'sell')`,
    ),
  ],
);

/** A run's order netted in an open batch order. */
export const openBatchMembers = pgTable(
  'open_batch_member',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    batchOrderId: uuid('batch_order_id')
      .notNull()
      .references(() => openBatchOrders.id, { onDelete: 'cascade' }),
    intentId: uuid('intent_id').notNull().unique('open_batch_member_intent_uq'),
    direction: text('direction').notNull(),
    quantity: numeric('quantity').notNull(),
    bookedQuantity: numeric('booked_quantity'),
  },
  (t) => [
    foreignKey({
      columns: [t.intentId, t.userId],
      foreignColumns: [orderIntents.id, orderIntents.userId],
    }).onDelete('cascade'),
    index('open_batch_member_order_idx').on(t.batchOrderId),
  ],
);

export const positionSnapshots = pgTable(
  'position_snapshot',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    quantity: numeric('quantity').notNull(),
    averageCost: numeric('average_cost'),
    /** `app` is derived from fills; `broker` is what the broker reported. */
    source: text('source').notNull(),
    asOf: timestamp('as_of', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    index('position_snapshot_lookup_idx').on(t.accountId, t.instrumentId, t.asOf),
    check('position_snapshot_source', sql`${t.source} in ('app', 'broker')`),
  ],
);

/** Where the runtime has read each account's broker updates up to (§8.5). */
export const brokerSyncs = pgTable(
  'broker_sync',
  {
    accountId: uuid('account_id').primaryKey(),
    userId: uuid('user_id').notNull(),
    cursor: text('cursor'),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
    /** Last periodic reconciliation of this account (§8.5), on the runtime's clock. */
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
  ],
);

/**
 * Daily equity per account (Design v1.0 §10.2; ADR 0020): one row per NYSE
 * session, rewritten during it, provisional from its 4:00 pm close and final
 * from the broker's official close the next morning (ADR 0149).
 */
export const accountValuations = pgTable(
  'account_valuation',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    sessionDate: date('session_date').notNull(),
    asOf: timestamp('as_of', { withTimezone: true }).notNull(),
    final: boolean('final').notNull().default(false),
    startingEquity: numeric('starting_equity'),
    appEquity: numeric('app_equity'),
    brokerEquity: numeric('broker_equity'),
    brokerCash: numeric('broker_cash'),
    /** The broker's other figures at this valuation (N467, ADR 0139). */
    brokerBuyingPower: numeric('broker_buying_power'),
    brokerOptionsBuyingPower: numeric('broker_options_buying_power'),
    brokerRegtBuyingPower: numeric('broker_regt_buying_power'),
    brokerLongMarketValue: numeric('broker_long_market_value'),
    brokerShortMarketValue: numeric('broker_short_market_value'),
    /**
     * At the close (N469): the part of `difference` explained by options the
     * valuation holds at cost for want of a price; then no drift is raised.
     */
    explainedByOptions: numeric('explained_by_options'),
    realized: numeric('realized').notNull(),
    unrealized: numeric('unrealized').notNull(),
    fees: numeric('fees').notNull(),
    marketValue: numeric('market_value').notNull(),
    /** Open books valued at a stale or missing price. */
    staleMarks: integer('stale_marks').notNull().default(0),
    /** Broker equity less app equity; null when the broker reports none. */
    difference: numeric('difference'),
    positionDifferences: jsonb('position_differences').notNull().default([]),
    flagged: boolean('flagged').notNull().default(false),
    /**
     * The close (O-013, N538, ADR 0149): null during the session; `provisional`
     * from the first read after the 4:00 pm close; `final` once valued from the
     * broker's official close the next morning (or kept, see `closeSource`).
     * `final` (above) is true exactly when this is `final`.
     */
    closeStatus: text('close_status'),
    /**
     * Where a final close came from: `official` (the broker's official close:
     * its last equity and each holding's last-day price), `provisional_kept`
     * (the official close was missed; the provisional read stands),
     * `at_close` (a broker without an official close, such as the simulator),
     * `caught_up` (the 4:00 pm read itself was missed; valued afterwards at the
     * day's closing prices, N624) or `missed` (missed and no closing prices to
     * be had: the day's last intraday valuation stands, N624).
     */
    closeSource: text('close_source'),
    /** The provisional read kept once the close is final: { asOf, appEquity, brokerEquity, difference }. */
    provisional: jsonb('provisional'),
    /** The app's account-level cash at this valuation: app equity less what its holdings are worth (N540). */
    appCash: numeric('app_cash'),
    /**
     * At an official close (N539): per instrument, the app's and the broker's
     * quantity, close price and value, and the value difference (broker less
     * app); with the cash difference they sum to `difference`.
     */
    closeLines: jsonb('close_lines').notNull().default([]),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    unique('account_valuation_session_uq').on(t.accountId, t.sessionDate),
    check(
      'account_valuation_close_status',
      sql`${t.closeStatus} is null or ${t.closeStatus} in ('provisional', 'final')`,
    ),
    index('account_valuation_user_idx').on(t.userId, t.sessionDate),
  ],
);

/**
 * A fee the broker charged an account (O-013, N541, ADR 0149), read from its
 * activity record: Alpaca's REG (SEC) and CAT fees, one per trade date. It is
 * the app's when the app traded on the account that day, and is then shared
 * out over the app's fills of that day (`broker_fee_share`); otherwise it
 * came from trading outside the app and is kept for the record only.
 */
export const brokerFees = pgTable(
  'broker_fee',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    /** The broker's id for the activity. */
    externalId: text('external_id').notNull(),
    /** The trade date the fee is for (New York). */
    tradeDate: date('trade_date').notNull(),
    /** `reg`, `cat`, `taf` or `other`. */
    kind: text('kind').notNull(),
    /** What was charged, positive. */
    amount: numeric('amount').notNull(),
    description: text('description').notNull(),
    /** Whether it was shared out over the app's fills; false: outside the app. */
    attributed: boolean('attributed').notNull(),
    /** Recorded more than a trading day after its trade date (the O-013 catch-up). */
    catchUp: boolean('catch_up').notNull().default(false),
    bookedAt: timestamp('booked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    unique('broker_fee_external_uq').on(t.accountId, t.externalId),
    index('broker_fee_account_date_idx').on(t.accountId, t.tradeDate),
    check('broker_fee_amount', sql`${t.amount} >= 0`),
    check('broker_fee_kind', sql`${t.kind} in ('reg', 'cat', 'taf', 'other')`),
  ],
);

/** A broker fee's part charged to one of the app's fills, and so to its run (N541). */
export const brokerFeeShares = pgTable(
  'broker_fee_share',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    feeId: uuid('fee_id')
      .notNull()
      .references(() => brokerFees.id, { onDelete: 'cascade' }),
    fillId: uuid('fill_id')
      .notNull()
      .references(() => fills.id, { onDelete: 'cascade' }),
    runtimeId: uuid('runtime_id').notNull(),
    amount: numeric('amount').notNull(),
  },
  (t) => [
    unique('broker_fee_share_uq').on(t.feeId, t.fillId),
    index('broker_fee_share_fill_idx').on(t.fillId),
    check('broker_fee_share_amount', sql`${t.amount} >= 0`),
  ],
);

/**
 * A recorded, dated correction to an account's starting figure (O-013, N542):
 * money that moved at the broker outside the app's ledger, such as holdings
 * the account had before the app's first valuation. Never silent: each one is
 * listed with its label on the account.
 */
export const accountAdjustments = pgTable(
  'account_adjustment',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    /** The session from which it counts. */
    effectiveDate: date('effective_date').notNull(),
    /** Signed: negative takes money off the starting figure. */
    amount: numeric('amount').notNull(),
    label: text('label').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    index('account_adjustment_account_idx').on(t.accountId, t.effectiveDate),
  ],
);

/** Daily value per book: strategy runtime, account and instrument (ADR 0020). */
export const bookValuations = pgTable(
  'book_valuation',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    runtimeId: uuid('runtime_id').notNull(),
    accountId: uuid('account_id').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    sessionDate: date('session_date').notNull(),
    asOf: timestamp('as_of', { withTimezone: true }).notNull(),
    quantity: numeric('quantity').notNull(),
    costBasis: numeric('cost_basis').notNull(),
    mark: numeric('mark'),
    markAt: timestamp('mark_at', { withTimezone: true }),
    markStale: boolean('mark_stale').notNull().default(false),
    marketValue: numeric('market_value').notNull(),
    unrealized: numeric('unrealized').notNull(),
    realized: numeric('realized').notNull(),
    realizedGross: numeric('realized_gross').notNull(),
    fees: numeric('fees').notNull(),
    openFees: numeric('open_fees').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.runtimeId, t.userId],
      foreignColumns: [strategyRuntimes.id, strategyRuntimes.userId],
    }).onDelete('cascade'),
    unique('book_valuation_session_uq').on(t.runtimeId, t.accountId, t.instrumentId, t.sessionDate),
    index('book_valuation_user_idx').on(t.userId, t.sessionDate),
  ],
);

/** The per-user kill switch (§8.1): while set, no new orders are submitted. */
export const executionControls = pgTable('execution_control', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  haltedAt: timestamp('halted_at', { withTimezone: true }),
  haltedBy: uuid('halted_by'),
  reason: text('reason'),
  ...timestamps(),
});

// ---------------------------------------------------------------------------
// The simulated paper broker's own books (ADR 0011). Kept apart from the app's
// orders, as a real broker's would be, so reconciliation has two sides.
// ---------------------------------------------------------------------------

export const paperOrders = pgTable(
  'paper_order',
  {
    brokerOrderId: text('broker_order_id').primaryKey(),
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    clientOrderId: text('client_order_id').notNull(),
    /** The `BrokerOrderRequest` as received. */
    request: jsonb('request').notNull(),
    status: text('status').notNull(),
    filled: numeric('filled').notNull().default('0'),
    triggered: boolean('triggered').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull(),
    updateCount: integer('update_count').notNull().default(0),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    unique('paper_order_client_uq').on(t.accountId, t.clientOrderId),
    index('paper_order_working_idx')
      .on(t.userId)
      .where(sql`${t.status} = 'working'`),
    check(
      'paper_order_status',
      sql`${t.status} in ('working', 'filled', 'canceled', 'expired', 'rejected')`,
    ),
  ],
);

export const paperUpdates = pgTable(
  'paper_update',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    brokerOrderId: text('broker_order_id').notNull(),
    /** The `BrokerOrderUpdate` as published. */
    update: jsonb('update').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    index('paper_update_account_idx').on(t.accountId, t.seq),
    index('paper_update_order_idx').on(t.brokerOrderId, t.seq),
  ],
);

export const paperPositions = pgTable(
  'paper_position',
  {
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
    instrumentId: uuid('instrument_id').notNull(),
    quantity: numeric('quantity').notNull(),
    averageCost: numeric('average_cost'),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [tradingAccounts.id, tradingAccounts.userId],
    }).onDelete('cascade'),
    unique('paper_position_uq').on(t.accountId, t.instrumentId),
  ],
);

// ---------------------------------------------------------------------------
// Incidents and notifications (Design v1.0 §8.5, §8.6, §16.3; ADR 0014)
// ---------------------------------------------------------------------------

export const INCIDENT_KINDS = [
  'reconciliation_mismatch',
  'repeated_rejects',
  'stale_data',
  'feed_loss',
  'broker_disconnected',
  'safety_close',
  'account_daily_loss',
  // N781: the account fell past its maximum drawdown; new entries held until released.
  'account_drawdown',
  'account_feed',
  // Account monitoring (N469, ADR 0139): one open per account and kind; they pause nothing.
  'account_shortfall',
  'account_buying_power',
  'account_oversubscribed',
  'account_drift',
  // Error & notification rules (N605, ADR 0159): an incident a configured rule opened.
  'rule_alert',
  // N608: a run's own daily loss or drawdown stopped its entries (logged, pauses nothing).
  'strategy_loss_stop',
  // N608: prices moved to a backup feed; closes when they are back on the primary.
  'feed_failover',
  // N667 (ADR 0184): an option close that used up its tries for the session.
  'close_blocked',
  // N685 (ADR 0188): an Entry the run decided that the broker refused at send.
  'entry_not_taken',
  'open_batch_miss',
] as const;

/** Something that made execution unsafe or uncertain; open until resolved. */
export const executionIncidents = pgTable(
  'execution_incident',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    /** The runtime it concerns, if one; account-wide incidents have none. */
    runtimeId: uuid('runtime_id'),
    accountId: uuid('account_id'),
    summary: text('summary').notNull(),
    details: jsonb('details').notNull().default({}),
    /** Runtimes it paused, so the banner can say what stopped. */
    pausedRuntimes: integer('paused_runtimes').notNull().default(0),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: text('resolved_by'),
    resolution: text('resolution'),
    /** The rule that opened it (N605); null for the built-in kinds. */
    ruleId: uuid('rule_id'),
    /** A rule incident's band: notification or hard (N605). */
    band: text('band'),
    /** An open Hard error holding its account's new entries (N606). */
    holdsEntries: boolean('holds_entries').notNull().default(false),
    /**
     * A rule incident's subject (N613): the account, run, platform or feed the
     * rule judged, or the person for a system rule. Null for the built-in kinds.
     */
    subjectId: uuid('subject_id'),
    ...timestamps(),
  },
  (t) => [
    unique('execution_incident_id_user_uq').on(t.id, t.userId),
    // One open incident per kind, rule and subject, so a recurring problem is not repeated.
    uniqueIndex('execution_incident_open_uq')
      .on(
        t.userId,
        t.kind,
        sql`coalesce(${t.runtimeId}::text, '')`,
        sql`coalesce(${t.accountId}::text, '')`,
        sql`coalesce(${t.ruleId}::text, '')`,
        sql`coalesce(${t.subjectId}::text, '')`,
      )
      .where(sql`${t.resolvedAt} is null`),
    index('execution_incident_hold_idx')
      .on(t.accountId)
      .where(sql`${t.holdsEntries} and ${t.resolvedAt} is null`),
    check(
      'execution_incident_band',
      sql`${t.band} is null or ${t.band} in ('notification', 'hard')`,
    ),
    index('execution_incident_user_idx').on(t.userId, t.openedAt),
    check(
      'execution_incident_kind',
      sql`${t.kind} in ('reconciliation_mismatch', 'repeated_rejects', 'stale_data', 'feed_loss', 'broker_disconnected', 'safety_close', 'account_daily_loss', 'account_drawdown', 'account_feed', 'account_shortfall', 'account_buying_power', 'account_oversubscribed', 'account_drift', 'rule_alert', 'strategy_loss_stop', 'feed_failover', 'close_blocked', 'entry_not_taken', 'open_batch_miss')`,
    ),
    check('execution_incident_summary_length', sql`char_length(${t.summary}) <= 500`),
    check('execution_incident_resolution_length', sql`char_length(${t.resolution}) <= 500`),
    check(
      'execution_incident_resolved',
      sql`(${t.resolvedAt} is null) = (${t.resolvedBy} is null)`,
    ),
  ],
);

/**
 * A configured error/notification rule (brief v0.2 §3; N605, ADR 0159): its
 * Notification and Hard-error condition sets, consequence and auto-close.
 * Seeded per person with the default thresholds; each person edits their own.
 */
export const alertRules = pgTable(
  'alert_rule',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The seed's key, e.g. books_over_account; one rule per key per person. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    scope: text('scope').notNull(),
    /** `ConditionSet` from @tm/domain, or null for a band the rule never enters. */
    notifySet: jsonb('notify_set'),
    hardSet: jsonb('hard_set'),
    consequence: text('consequence').notNull().default('hold_entries'),
    autoClose: boolean('auto_close').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('alert_rule_key_uq').on(t.userId, t.key),
    check('alert_rule_scope', sql`${t.scope} in ('account', 'run', 'system')`),
    check('alert_rule_consequence', sql`${t.consequence} in ('hold_entries', 'pause_runs')`),
    check('alert_rule_name', sql`char_length(${t.name}) between 1 and 80`),
    check('alert_rule_description', sql`char_length(${t.description}) <= 500`),
  ],
);

/** The engine's memory per rule and subject (§3): band, last readings, dismissal. */
export const alertRuleStates = pgTable(
  'alert_rule_state',
  {
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => alertRules.id, { onDelete: 'cascade' }),
    /** The account, run, or the person's own id for a system rule. */
    subjectId: uuid('subject_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    band: text('band').notNull().default('none'),
    /** `RuleState` from @tm/domain, without the band. */
    state: jsonb('state').notNull().default({}),
    readings: jsonb('readings').notNull().default({}),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }),
    /** The last evaluation that skipped for unknown readings, and why. */
    skippedAt: timestamp('skipped_at', { withTimezone: true }),
    skipReason: text('skip_reason'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ columns: [t.ruleId, t.subjectId] }),
    check('alert_rule_state_band', sql`${t.band} in ('none', 'notification', 'hard')`),
  ],
);

/** One step in an incident's history (§5): opened, escalated, resolved, and so on. */
export const incidentEvents = pgTable(
  'incident_event',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => executionIncidents.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    actor: text('actor').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    readings: jsonb('readings'),
    note: text('note'),
    /** Folds repeats, e.g. one "entries held" line per run per day. */
    dedupeKey: text('dedupe_key'),
  },
  (t) => [
    index('incident_event_incident_idx').on(t.incidentId, t.at),
    uniqueIndex('incident_event_dedupe_uq')
      .on(t.incidentId, t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
    check('incident_event_actor', sql`${t.actor} in ('system', 'user')`),
    check(
      'incident_event_kind',
      sql`${t.kind} in ('opened', 'escalated', 'dismissed', 'resolve_refused', 'resolved', 'reopened', 'auto_closed', 'closed_by_upgrade', 'paused', 'auto_resumed', 'retry_scheduled', 'gave_up', 'entries_held', 'note')`,
    ),
    check('incident_event_note_length', sql`char_length(${t.note}) <= 500`),
  ],
);

export const NOTIFICATION_KINDS = [
  'strategy_started',
  'strategy_stopped',
  'triggered',
  'order_rejected',
  // An order the app canceled itself, e.g. the price collar at the open (N287).
  'order_canceled',
  'partial_fill',
  'filled',
  'disconnect',
  'stale_data',
  'risk_pause',
  'reconciliation_mismatch',
  'billing',
  // Strategy sharing (ADR 0056).
  'share_received',
  'share_accepted',
  'share_declined',
  // A database past 80% of its volume, to the platform admin (ADR 0115).
  'storage_alert',
  // A Wheel's put assigned or call called away, once per sale (N407, ADR 0126).
  'option_assigned',
  'option_called_away',
  // An options process moved a unit to another block, or ended (N422, ADR 0127).
  'process_moved',
  // An account-level alert (N469, ADR 0139): short of buying power, a refusal for it, books over the account, drift.
  'account_alert',
  // N510 (ADR 0145): an options process sat out its third day or more as too wide to trade.
  'option_sit_outs',
  // N662 (ADR 0181): a split, merger, spin-off or other corporate action on a symbol the member holds.
  'corporate_action',
  // N762 (ADR 0210): the ML feature store's newest day dropped more than 5% of its rows.
  'lab_alert',
] as const;

/** In-app notifications (§16.3). Email and push come with Phase 4 preferences. */
export const notifications = pgTable(
  'notification',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    /** An in-app path to what it is about, e.g. /orders?strategy=… */
    link: text('link'),
    resourceType: text('resource_type'),
    resourceId: uuid('resource_id'),
    /** Repeats of the same event are stored once. */
    dedupeKey: text('dedupe_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [
    unique('notification_dedupe_uq').on(t.userId, t.dedupeKey),
    index('notification_user_idx').on(t.userId, t.createdAt),
    index('notification_unread_idx')
      .on(t.userId)
      .where(sql`${t.readAt} is null`),
    check(
      'notification_kind',
      sql`${t.kind} in ('strategy_started', 'strategy_stopped', 'triggered', 'order_rejected', 'order_canceled', 'partial_fill', 'filled', 'disconnect', 'stale_data', 'risk_pause', 'reconciliation_mismatch', 'billing', 'share_received', 'share_accepted', 'share_declined', 'storage_alert', 'option_assigned', 'option_called_away', 'process_moved', 'account_alert', 'option_sit_outs', 'corporate_action', 'lab_alert')`,
    ),
    check('notification_title_length', sql`char_length(${t.title}) <= 200`),
    check('notification_body_length', sql`char_length(${t.body}) <= 1500`),
    check('notification_link_relative', sql`${t.link} like '/%' and ${t.link} not like '//%'`),
  ],
);

/**
 * Point-in-time fundamentals (Design v1.2 item 6, ADR 0043): one row per
 * value a company's filings made known, from the filing's acceptance time.
 * Filings are public, so the rows are kept once for every tenant; only the
 * worker (tm_secrets) reads and writes them. A restatement is a new row.
 */
export const fundamentalCompanies = pgTable(
  'fundamental_company',
  {
    cik: integer('cik').primaryKey(),
    symbol: text('symbol').notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull(),
    /** 'ok', or 'missing' when EDGAR has no company facts for it. */
    status: text('status').notNull(),
  },
  (t) => [
    index('fundamental_company_symbol_idx').on(t.symbol),
    check('fundamental_company_status', sql`${t.status} in ('ok', 'missing')`),
  ],
);

export const fundamentalObservations = pgTable(
  'fundamental_observation',
  {
    cik: integer('cik')
      .notNull()
      .references(() => fundamentalCompanies.cik, { onDelete: 'cascade' }),
    field: text('field').notNull(),
    value: numeric('value').notNull(),
    periodEnd: date('period_end').notNull(),
    availableFrom: timestamp('available_from', { withTimezone: true }).notNull(),
    accession: text('accession').notNull(),
    form: text('form').notNull(),
  },
  (t) => [
    primaryKey({ name: 'fundamental_observation_pk', columns: [t.cik, t.field, t.accession] }),
    index('fundamental_observation_lookup_idx').on(t.cik, t.availableFrom),
  ],
);

/**
 * Options data (options data brief v2 §2–§3, ADR 0047): option chains are
 * condition inputs only. An underlying stays a stock or ETF instrument and its
 * options data hangs off it. All of it is public market data kept once for
 * every tenant; only the worker (tm_secrets) writes it. People never see a
 * chain (CBOE's terms, brief §8): the app login reads the universe and the
 * derived signals alone.
 */
export const optionUniverse = pgTable(
  'option_universe',
  {
    underlyingId: uuid('underlying_id')
      .primaryKey()
      .references(() => instruments.id),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    active: boolean('active').notNull().default(true),
    /** 'seed' (the starting list) or 'strategy' (added to a strategy, the auto-add rule). */
    addedBy: text('added_by').notNull(),
    /** The latest trading day whose snapshot was stored. */
    lastSnapshotDate: date('last_snapshot_date', { mode: 'string' }),
    /** The latest trading day whose signal row was derived. */
    lastSignalDate: date('last_signal_date', { mode: 'string' }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    /** The trading day being recorded and how many fetches it has had (one retry, brief §5.1). */
    attemptDate: date('attempt_date', { mode: 'string' }),
    attemptCount: integer('attempt_count').notNull().default(0),
    /** Why the last fetch failed, short and secret-free; null after a success. */
    lastError: text('last_error'),
    /** Rows of the last stored file left out as malformed or impossible. */
    lastSkipped: integer('last_skipped'),
    /** The history rebuild: pending, running, done, waiting (no Alpaca key or no bars) or failed. */
    rebuildStatus: text('rebuild_status').notNull().default('pending'),
    rebuildNote: text('rebuild_note'),
    rebuiltAt: timestamp('rebuilt_at', { withTimezone: true }),
  },
  (t) => [
    check('option_universe_added_by', sql`${t.addedBy} in ('seed', 'strategy')`),
    check(
      'option_universe_rebuild_status',
      sql`${t.rebuildStatus} in ('pending', 'running', 'done', 'waiting', 'failed')`,
    ),
  ],
);

/** One row per listed option contract; it never holds prices (brief §3.1). */
export const optionContracts = pgTable(
  'option_contract',
  {
    id: id(),
    underlyingId: uuid('underlying_id')
      .notNull()
      .references(() => instruments.id),
    expiry: date('expiry', { mode: 'string' }).notNull(),
    strike: numeric('strike', { mode: 'string' }).notNull(),
    right: optionRight('right').notNull(),
    occSymbol: text('occ_symbol').unique('option_contract_occ_uq'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('option_contract_uq').on(t.underlyingId, t.expiry, t.strike, t.right),
    check('option_contract_strike_positive', sql`${t.strike} > 0`),
  ],
);

/**
 * One row per contract per trading day (brief §3.2): the source's quote and
 * reported greeks as given, and the app's own IV, delta and gamma from the
 * mid. The underlying is repeated from the contract so a day's chain is read
 * and replaced by one index.
 */
export const optionChainSnapshots = pgTable(
  'option_chain_snapshot',
  {
    id: id(),
    contractId: uuid('contract_id')
      .notNull()
      .references(() => optionContracts.id),
    underlyingId: uuid('underlying_id')
      .notNull()
      .references(() => instruments.id),
    asOfDate: date('as_of_date', { mode: 'string' }).notNull(),
    underlyingClose: numeric('underlying_close', { mode: 'string' }),
    bid: numeric('bid', { mode: 'string' }),
    ask: numeric('ask', { mode: 'string' }),
    last: numeric('last', { mode: 'string' }),
    volume: integer('volume'),
    openInterest: integer('open_interest'),
    /** The session the open interest is as of (ADR 0134); null when the source doesn't say. */
    openInterestDate: date('open_interest_date', { mode: 'string' }),
    iv: numeric('iv', { mode: 'string' }),
    delta: numeric('delta', { mode: 'string' }),
    gamma: numeric('gamma', { mode: 'string' }),
    vega: numeric('vega', { mode: 'string' }),
    theta: numeric('theta', { mode: 'string' }),
    rho: numeric('rho', { mode: 'string' }),
    theo: numeric('theo', { mode: 'string' }),
    ivCalc: numeric('iv_calc', { mode: 'string' }),
    deltaCalc: numeric('delta_calc', { mode: 'string' }),
    gammaCalc: numeric('gamma_calc', { mode: 'string' }),
    source: text('source').notNull(),
    feed: text('feed').notNull(),
    fileTimestamp: timestamp('file_timestamp', { withTimezone: true }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
    dataVersion: text('data_version').notNull(),
  },
  (t) => [
    unique('option_chain_snapshot_uq').on(t.contractId, t.asOfDate),
    index('option_chain_snapshot_day_idx').on(t.underlyingId, t.asOfDate),
    // N622: the options and volume loops ask, every minute, which days since a
    // date have snapshots (any underlying). Leading with the date lets them read
    // the recent days from this index alone instead of scanning the whole table.
    index('option_chain_snapshot_date_idx').on(t.asOfDate, t.underlyingId, t.fetchedAt),
    check('option_chain_snapshot_feed', sql`${t.feed} in ('cboe', 'opra', 'alpaca_indicative')`),
  ],
);

const signalValue = (name: string) => numeric(name, { mode: 'string' });

/** The derived signals, one row per underlying per day (brief §3.3). */
export const optionDailySignals = pgTable(
  'option_daily_signal',
  {
    id: id(),
    underlyingId: uuid('underlying_id')
      .notNull()
      .references(() => instruments.id),
    asOfDate: date('as_of_date', { mode: 'string' }).notNull(),
    iv30: signalValue('iv30'),
    atmIv: signalValue('atm_iv'),
    expectedMove1dPct: signalValue('expected_move_1d_pct'),
    expectedMove1dUsd: signalValue('expected_move_1d_usd'),
    expectedMove5dPct: signalValue('expected_move_5d_pct'),
    expectedMove5dUsd: signalValue('expected_move_5d_usd'),
    straddleMovePct: signalValue('straddle_move_pct'),
    ivRank252d: signalValue('iv_rank_252d'),
    ivPercentile252d: signalValue('iv_percentile_252d'),
    ivRvRatio: signalValue('iv_rv_ratio'),
    skew30d: signalValue('skew_30d'),
    termStructure: signalValue('term_structure'),
    putCallVolume: signalValue('put_call_volume'),
    putCallOi: signalValue('put_call_oi'),
    netGex: signalValue('net_gex'),
    callGex: signalValue('call_gex'),
    putGex: signalValue('put_gex'),
    callWall: signalValue('call_wall'),
    putWall: signalValue('put_wall'),
    maxPain: signalValue('max_pain'),
    ivHistoryDays: integer('iv_history_days').notNull().default(0),
    /** The inputs the day was computed with, for checking by hand. */
    underlyingClose: signalValue('underlying_close'),
    riskFreeRate: signalValue('risk_free_rate'),
    dividendYield: signalValue('dividend_yield'),
    /**
     * Where the ATM IVs behind IV30 and the term structure came from (N651):
     * 'primary' (ATM strikes) or 'fallback' (the smile at the forward from
     * neighbouring strikes); null when IV30 is missing or the row predates it.
     */
    ivBasis: text('iv_basis'),
    source: text('source').notNull(),
    feed: text('feed').notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    unique('option_daily_signal_uq').on(t.underlyingId, t.asOfDate),
    check('option_daily_signal_iv_basis', sql`${t.ivBasis} in ('primary', 'fallback')`),
    check('option_daily_signal_source', sql`${t.source} in ('recorded', 'rebuilt')`),
    check(
      'option_daily_signal_feed',
      sql`${t.feed} in ('cboe', 'opra', 'alpaca_bars', 'alpaca_indicative')`,
    ),
  ],
);

/**
 * The IV/RV premium-selling screen's daily output (brief v0.1, N644, ADR 0172):
 * one row per screen per scan day, written by the worker after the evening
 * options recording; scanning a day again replaces its row. Research data:
 * it lives in the Research Store, is never copied to the companion, and is
 * absent under the production profile. The output carries the thresholds it
 * used, the limitation lines and every list (qualifiers, near misses,
 * unranked, no reading), so a stored day reads the same later.
 */
export const optionScreenRuns = pgTable(
  'option_screen_run',
  {
    id: id(),
    /** Which screen, e.g. 'iv_rv_v1'. */
    screen: text('screen').notNull(),
    /** The trading day scanned (its stored signal rows and snapshots). */
    scanDate: date('scan_date', { mode: 'string' }).notNull(),
    output: jsonb('output').notNull(),
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
  },
  (t) => [unique('option_screen_run_uq').on(t.screen, t.scanDate)],
);

/** Per-expiry values behind the term-structure and skew charts (brief §3.4). */
export const optionExpirySignals = pgTable(
  'option_expiry_signal',
  {
    underlyingId: uuid('underlying_id')
      .notNull()
      .references(() => instruments.id),
    asOfDate: date('as_of_date', { mode: 'string' }).notNull(),
    expiry: date('expiry', { mode: 'string' }).notNull(),
    daysToExpiry: integer('days_to_expiry').notNull(),
    atmIv: signalValue('atm_iv'),
    putIv25d: signalValue('put_iv_25d'),
    callIv25d: signalValue('call_iv_25d'),
    putVolume: integer('put_volume'),
    callVolume: integer('call_volume'),
    putOi: integer('put_oi'),
    callOi: integer('call_oi'),
    /** 'primary' or 'fallback' (N651); null without an ATM IV. */
    atmIvBasis: text('atm_iv_basis'),
    source: text('source').notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('option_expiry_signal_atm_iv_basis', sql`${t.atmIvBasis} in ('primary', 'fallback')`),
    primaryKey({
      name: 'option_expiry_signal_pk',
      columns: [t.underlyingId, t.asOfDate, t.expiry],
    }),
    check('option_expiry_signal_source', sql`${t.source} in ('recorded', 'rebuilt')`),
  ],
);

/**
 * Each underlying's options volume for a trading day (N555, ADR 0151): the
 * day's stored chain snapshot summed across all contracts, split into calls
 * and puts, with the contract count and the stock's own volume that day.
 * Capture only, for later research; nothing reads it yet. `source` is the
 * chain feed the snapshot came from (`alpaca_indicative` is never OPRA).
 * One row per underlying per day; a re-run replaces the day's rows, and a
 * day is only ever taken from its own snapshot.
 */
export const optionVolumeDaily = pgTable(
  'option_volume_daily',
  {
    underlyingId: uuid('underlying_id')
      .notNull()
      .references(() => instruments.id),
    date: date('date', { mode: 'string' }).notNull(),
    callVolume: bigint('call_volume', { mode: 'number' }).notNull(),
    putVolume: bigint('put_volume', { mode: 'number' }).notNull(),
    totalVolume: bigint('total_volume', { mode: 'number' }).notNull(),
    contractCount: integer('contract_count').notNull(),
    /** Contracts in the snapshot with no volume field at all (counted as 0 in the sums). */
    contractsWithoutVolume: integer('contracts_without_volume').notNull(),
    /** The stock's own volume that day; null when no daily bar was had. */
    stockVolume: bigint('stock_volume', { mode: 'number' }),
    /** Where the stock volume came from: Alpaca's consolidated (SIP) or IEX-only bar. */
    stockVolumeSource: text('stock_volume_source'),
    source: text('source').notNull(),
    /** The snapshot's quote time and when it was fetched. */
    chainAsOf: timestamp('chain_as_of', { withTimezone: true }).notNull(),
    chainFetchedAt: timestamp('chain_fetched_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.underlyingId, t.date] }),
    index('option_volume_daily_date_idx').on(t.date),
    check('option_volume_daily_source', sql`${t.source} in ('cboe', 'opra', 'alpaca_indicative')`),
    check(
      'option_volume_daily_stock_source',
      sql`${t.stockVolumeSource} is null or ${t.stockVolumeSource} in ('alpaca_sip', 'alpaca_iex')`,
    ),
    check('option_volume_daily_total', sql`${t.totalVolume} = ${t.callVolume} + ${t.putVolume}`),
  ],
);

/**
 * The live chain for Research › Options (brief §10 item 8, ADR 0048): one row
 * per symbol, kept for 15 minutes. The app asks for it through
 * `request_option_chain` (it can't write here), the worker fetches the chain,
 * computes IV and greeks and stores the view: computed values, open interest
 * and volume only, never a source quote or greek. Public data, no tenant.
 */
export const optionLiveChains = pgTable(
  'option_live_chain',
  {
    symbol: text('symbol').primaryKey(),
    /** pending (asked for), ready (view stored) or failed (message says why). */
    status: text('status').notNull().default('pending'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    /** When the worker stored the view or gave up. */
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** The chain file's own time. */
    chainTime: timestamp('chain_time', { withTimezone: true }),
    view: jsonb('view'),
    message: text('message'),
  },
  (t) => [
    check('option_live_chain_status', sql`${t.status} in ('pending', 'ready', 'failed')`),
    check('option_live_chain_symbol', sql`${t.symbol} ~ '^[A-Z][A-Z0-9.]{0,9}$'`),
  ],
);

// ---------------------------------------------------------------------------
// Strategy Library (ADR 0051). A shared catalogue, not tenant data: every
// signed-in user reads it and may register; registrant and editors are kept.
// ---------------------------------------------------------------------------

/**
 * One row per convention version: its label, the day it takes effect and the
 * three code tables in force. Rows are never edited or deleted (trigger).
 */
export const conventionVersions = pgTable(
  'convention_versions',
  {
    label: text('label').primaryKey(),
    effectiveFrom: date('effective_from').notNull(),
    /** `{ recordType, timeframe, assetClass }`: arrays of `{ code, meaning, note? }`. */
    tables: jsonb('tables').notNull(),
    /** How the version lays out a number (ADR 0055): v1 letters-first, v2 sequence-first. */
    layout: text('layout').notNull().default('letters-first'),
    /** Minimum digits in the sequence part (v1: 4, v2: 5); longer sequences are never re-padded. */
    sequenceDigits: integer('sequence_digits').notNull().default(4),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('convention_versions_label', sql`${t.label} ~ '^v[1-9][0-9]*$'`),
    check('convention_versions_layout', sql`${t.layout} in ('letters-first', 'sequence-first')`),
    check('convention_versions_digits', sql`${t.sequenceDigits} between 1 and 9`),
  ],
);

/** The single global sequence (D3). Only the registration trigger moves it. */
export const strategyLibrarySequence = pgTable(
  'strategy_library_sequence',
  {
    id: integer('id').primaryKey(),
    lastIssued: integer('last_issued').notNull(),
  },
  (t) => [
    check('strategy_library_sequence_single', sql`${t.id} = 1`),
    check('strategy_library_sequence_nonnegative', sql`${t.lastIssued} >= 0`),
  ],
);

/** The Strategy Lab's own number counter (ADR 0065): one row, never decreases. */
export const strategyLabSequence = pgTable(
  'strategy_lab_sequence',
  {
    id: integer('id').primaryKey(),
    lastIssued: integer('last_issued').notNull(),
  },
  (t) => [
    check('strategy_lab_sequence_single', sql`${t.id} = 1`),
    check('strategy_lab_sequence_nonnegative', sql`${t.lastIssued} >= 0`),
  ],
);

export const strategyLibraryEntries = pgTable(
  'strategy_library_entries',
  {
    id: id(),
    /** Set by the insert trigger from the codes and the global sequence; immutable. */
    registrationNumber: text('registration_number').notNull(),
    sequenceNo: integer('sequence_no').notNull(),
    /** The version that issued the number; reads its letters for ever. */
    conventionVersion: text('convention_version')
      .notNull()
      .references(() => conventionVersions.label),
    recordTypeCode: char('record_type_code', { length: 1 }).notNull(),
    timeframeCode: char('timeframe_code', { length: 1 }).notNull(),
    assetClassCode: char('asset_class_code', { length: 1 }).notNull(),
    name: text('name').notNull(),
    category: text('category').notNull(),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: text('status').notNull().default('registered'),
    shortDescription: text('short_description').notNull(),
    longDescription: text('long_description').notNull(),
    assets: text('assets').notNull(),
    dataRequirements: text('data_requirements'),
    entry: text('entry').notNull(),
    exit: text('exit').notNull(),
    /** Structured durations (`LibraryDuration` in @tm/domain). */
    frequency: jsonb('frequency').notNull(),
    turnaround: jsonb('turnaround').notNull(),
    usedBy: jsonb('used_by')
      .notNull()
      .default(sql`'[]'::jsonb`),
    trackRecord: text('track_record'),
    backtestSummary: text('backtest_summary'),
    sources: jsonb('sources')
      .notNull()
      .default(sql`'[]'::jsonb`),
    relatedEntries: text('related_entries')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * Numbers this entry was known by before a renumbering (ADR 0055), oldest
     * first. They still resolve to the entry; one belongs to one entry only.
     */
    formerNumbers: text('former_numbers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // The fuller record (ADR 0055, `libraryV2Fields` in @tm/domain).
    direction: text('direction'),
    /** `[{ name, value, unit? }]`, at most 10. */
    parameters: jsonb('parameters')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** `{ method, detail? }` */
    positionSizing: jsonb('position_sizing'),
    /** `{ method, detail? }` */
    stopLoss: jsonb('stop_loss'),
    /** `{ schedule, detail? }` */
    rebalanceSchedule: jsonb('rebalance_schedule'),
    maturity: text('maturity').notNull().default('researched'),
    keyRisks: text('key_risks'),
    dataNeeds: text('data_needs')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** `{ kind, detail? }` */
    universe: jsonb('universe'),
    /** A Strategy Lab strategy in the linking person's workspace; no FK across tenants. */
    builtStrategyId: uuid('built_strategy_id'),
    /** Who linked it, so only that workspace resolves the link. */
    builtStrategyOwner: uuid('built_strategy_owner'),
    /** The share this record was copied from (ADR 0056); never changes once set. */
    receivedShareId: uuid('received_share_id').references((): AnyPgColumn => strategyShares.id),
    /** The number of the record a shared copy was made from; shown to every member. */
    copiedFrom: text('copied_from'),
    retiredReason: text('retired_reason'),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    retiredBy: uuid('retired_by').references(() => users.id, { onDelete: 'set null' }),
    /** Stable key of a seed entry, so seeding is idempotent. Null for registrations. */
    seedKey: text('seed_key'),
    /** Null for the seed catalogue. */
    registeredBy: uuid('registered_by').references(() => users.id, { onDelete: 'set null' }),
    registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    rowVersion: rowVersion(),
  },
  (t) => [
    uniqueIndex('strategy_library_entries_number_uq').on(t.registrationNumber),
    uniqueIndex('strategy_library_entries_sequence_uq').on(t.sequenceNo),
    uniqueIndex('strategy_library_entries_seed_uq').on(t.seedKey),
    check('strategy_library_entries_status', sql`${t.status} in ('registered', 'retired')`),
    check(
      'strategy_library_entries_retired',
      sql`(${t.status} = 'retired') = (${t.retiredAt} is not null and ${t.retiredReason} is not null)`,
    ),
    // Either layout, always built from the entry's own codes and sequence; the
    // issuing version's layout is enforced by the triggers (ADR 0055).
    check(
      'strategy_library_entries_number_shape',
      sql`${t.registrationNumber} = ${t.recordTypeCode} || ${t.timeframeCode} || ${t.assetClassCode} || '-' || lpad(${t.sequenceNo}::text, greatest(4, length(${t.sequenceNo}::text)), '0') or ${t.registrationNumber} = ${t.recordTypeCode} || lpad(${t.sequenceNo}::text, greatest(5, length(${t.sequenceNo}::text)), '0') || '-' || ${t.assetClassCode} || ${t.timeframeCode}`,
    ),
    check(
      'strategy_library_entries_direction',
      sql`${t.direction} is null or ${t.direction} in ('long_only', 'short_only', 'long_short', 'market_neutral')`,
    ),
    check(
      'strategy_library_entries_maturity',
      sql`${t.maturity} in ('researched', 'backtested', 'paper_trading', 'live')`,
    ),
    check(
      'strategy_library_entries_data_needs',
      sql`${t.dataNeeds} <@ array['daily_bars', 'intraday_bars', 'fundamentals', 'options_chains', 'earnings_consensus', 'news', 'level2_tick', 'short_borrow', 'index_data']::text[]`,
    ),
    check(
      'strategy_library_entries_parameters',
      sql`jsonb_typeof(${t.parameters}) = 'array' and jsonb_array_length(${t.parameters}) <= 10`,
    ),
    check(
      'strategy_library_entries_key_risks',
      sql`${t.keyRisks} is null or char_length(${t.keyRisks}) <= 4000`,
    ),
    index('strategy_library_entries_former_idx').using('gin', t.formerNumbers),
    check('strategy_library_entries_name_length', sql`char_length(${t.name}) between 1 and 120`),
    check(
      'strategy_library_entries_short_length',
      sql`char_length(${t.shortDescription}) between 1 and 280`,
    ),
    check(
      'strategy_library_entries_prose',
      sql`char_length(btrim(${t.entry})) > 0 and char_length(btrim(${t.exit})) > 0 and char_length(btrim(${t.assets})) > 0 and char_length(btrim(${t.longDescription})) > 0`,
    ),
    check(
      'strategy_library_entries_built_link',
      sql`(${t.builtStrategyId} is null) = (${t.builtStrategyOwner} is null)`,
    ),
    check(
      'strategy_library_entries_tags_count',
      sql`coalesce(array_length(${t.tags}, 1), 0) <= 20`,
    ),
  ],
);

/** Append-only history: one row per edit or retirement, with its note. */
export const strategyLibraryRevisions = pgTable(
  'strategy_library_revisions',
  {
    id: id(),
    entryId: uuid('entry_id')
      .notNull()
      .references(() => strategyLibraryEntries.id),
    action: text('action').notNull(),
    note: text('note').notNull(),
    /** Names of the fields the edit changed. */
    changedFields: text('changed_fields')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    editedBy: uuid('edited_by').references(() => users.id, { onDelete: 'set null' }),
    editedAt: timestamp('edited_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('strategy_library_revisions_entry_idx').on(t.entryId, t.editedAt),
    check('strategy_library_revisions_action', sql`${t.action} in ('create', 'edit', 'retire')`),
    check('strategy_library_revisions_note', sql`char_length(btrim(${t.note})) between 1 and 500`),
  ],
);

// ---------------------------------------------------------------------------
// Strategy sharing (ADR 0056)

export const SHARE_KINDS = ['library', 'lab'] as const;
export const SHARE_STATUSES = ['pending', 'accepted', 'declined', 'withdrawn', 'expired'] as const;

/**
 * One offer of one strategy from one member to another (ADR 0056). The
 * snapshot is taken when the share is made, so the preview and the copy read
 * from here and the recipient never reads the sender's workspace. Readable by
 * its sender and recipient only; written only by the share_* functions.
 */
export const strategyShares = pgTable(
  'strategy_share',
  {
    id: id(),
    kind: text('kind').notNull(),
    senderId: uuid('sender_id').references(() => users.id, { onDelete: 'set null' }),
    recipientId: uuid('recipient_id').references(() => users.id, { onDelete: 'set null' }),
    /** At share time, so the line survives renames; cleared when the account is purged. */
    senderName: text('sender_name'),
    senderCode: text('sender_code').notNull(),
    senderIsAdmin: boolean('sender_is_admin').notNull().default(false),
    recipientName: text('recipient_name'),
    recipientCode: text('recipient_code').notNull(),
    /** The Library record shared, or the theory the shared strategy refers to (null: none). */
    sourceEntryId: uuid('source_entry_id').references(() => strategyLibraryEntries.id),
    sourceNumber: text('source_number').notNull(),
    sourceName: text('source_name').notNull(),
    /** A strategy in the sender's workspace (no FK across workspaces). */
    sourceStrategyId: uuid('source_strategy_id'),
    snapshot: jsonb('snapshot').notNull(),
    note: text('note'),
    status: text('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    resultStrategyId: uuid('result_strategy_id'),
    resultEntryId: uuid('result_entry_id').references(() => strategyLibraryEntries.id),
    resultNumber: text('result_number'),
  },
  (t) => [
    check('strategy_share_kind', sql`${t.kind} in ('library', 'lab')`),
    check(
      'strategy_share_status',
      sql`${t.status} in ('pending', 'accepted', 'declined', 'withdrawn', 'expired')`,
    ),
    check(
      'strategy_share_lab_source',
      sql`(${t.kind} = 'lab') = (${t.sourceStrategyId} is not null)`,
    ),
    check('strategy_share_note_length', sql`char_length(${t.note}) <= 500`),
    check('strategy_share_not_self', sql`${t.senderId} is distinct from ${t.recipientId}`),
    check('strategy_share_decided', sql`(${t.status} = 'pending') = (${t.decidedAt} is null)`),
    check(
      'strategy_share_library_source',
      sql`${t.kind} <> 'library' or ${t.sourceEntryId} is not null`,
    ),
    // One pending share of one source (a record, or a strategy) from one person to another.
    uniqueIndex('strategy_share_pending_uq')
      .on(t.senderId, t.recipientId, sql`coalesce(${t.sourceStrategyId}, ${t.sourceEntryId})`)
      .where(sql`${t.status} = 'pending'`),
    index('strategy_share_recipient_idx').on(t.recipientId, t.createdAt),
    index('strategy_share_sender_idx').on(t.senderId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// Earnings, deals and rates (free data feeds brief v1, ADR 0058). Public data
// kept once for every tenant, like the options signals: only the worker
// (tm_secrets) writes it; the app login reads it.
// ---------------------------------------------------------------------------

const eventValue = (name: string) => numeric(name, { mode: 'string' });

/** One reported earnings release: an 8-K with Item 2.02 on EDGAR (brief §3). */
export const earningsReleases = pgTable(
  'earnings_release',
  {
    id: id(),
    symbol: text('symbol').notNull(),
    cik: text('cik').notNull(),
    fiscalQuarterEnd: date('fiscal_quarter_end', { mode: 'string' }).notNull(),
    /** The 8-K's acceptance time; 17:30 New York on the filing date when EDGAR gave none. */
    announcedAt: timestamp('announced_at', { withTimezone: true }).notNull(),
    announcedDate: date('announced_date', { mode: 'string' }).notNull(),
    timeKnown: boolean('time_known').notNull().default(true),
    /** Diluted EPS as filed for the quarter; null until the 10-Q or 10-K is on EDGAR. */
    reportedEps: eventValue('reported_eps'),
    estimatedEps: eventValue('estimated_eps'),
    /** The calendar feed that supplied the estimate, when there is one. */
    estimateSource: text('estimate_source'),
    surprisePct: eventValue('surprise_pct'),
    source: text('source').notNull().default('edgar'),
    accession: text('accession').notNull(),
    filingUrl: text('filing_url').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('earnings_release_quarter_uq').on(t.symbol, t.fiscalQuarterEnd),
    unique('earnings_release_accession_uq').on(t.symbol, t.accession),
    check('earnings_release_source', sql`${t.source} = 'edgar'`),
    check(
      'earnings_release_estimate_source',
      sql`${t.estimateSource} is null or ${t.estimateSource} in ('fmp', 'finnhub')`,
    ),
    index('earnings_release_symbol_idx').on(t.symbol, t.announcedAt),
  ],
);

/** The time-series earnings surprise of each release (brief §3, §7.1). */
export const earningsSue = pgTable(
  'earnings_sue',
  {
    symbol: text('symbol').notNull(),
    fiscalQuarterEnd: date('fiscal_quarter_end', { mode: 'string' }).notNull(),
    announcedAt: timestamp('announced_at', { withTimezone: true }).notNull(),
    epsQ: eventValue('eps_q').notNull(),
    epsQMinus4: eventValue('eps_q_minus_4').notNull(),
    diffSd: eventValue('diff_sd'),
    sue: eventValue('sue'),
    source: text('source').notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'earnings_sue_pk', columns: [t.symbol, t.fiscalQuarterEnd] }),
    check('earnings_sue_source', sql`${t.source} in ('rebuilt', 'recorded')`),
  ],
);

/** Scheduled release dates from a calendar feed (FMP or Finnhub free), convenience data only. */
export const earningsCalendar = pgTable(
  'earnings_calendar',
  {
    symbol: text('symbol').notNull(),
    scheduledDate: date('scheduled_date', { mode: 'string' }).notNull(),
    provider: text('provider').notNull(),
    /** 'bmo' (before the open), 'amc' (after the close), or null. */
    timeHint: text('time_hint'),
    estimatedEps: eventValue('estimated_eps'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'earnings_calendar_pk', columns: [t.symbol, t.scheduledDate] }),
    check('earnings_calendar_provider', sql`${t.provider} in ('fmp', 'finnhub')`),
  ],
);

/** One merger deal from the app's EDGAR tracker, updated as its status changes (brief §3). */
export const dealEvents = pgTable(
  'deal_event',
  {
    /** D00001, D00002 … gapless in the order deals are recorded. */
    dealId: text('deal_id').primaryKey(),
    seq: integer('seq').notNull(),
    targetSymbol: text('target_symbol'),
    targetCik: text('target_cik'),
    targetName: text('target_name').notNull(),
    acquirerName: text('acquirer_name'),
    announcedDate: date('announced_date', { mode: 'string' }).notNull(),
    announcedAt: timestamp('announced_at', { withTimezone: true }).notNull(),
    offerPrice: eventValue('offer_price'),
    consideration: text('consideration').notNull(),
    status: text('status').notNull(),
    sourceFilingUrl: text('source_filing_url').notNull(),
    accession: text('accession').notNull(),
    confidence: text('confidence').notNull(),
    /** What the parser could not pin down, for the Deals list. */
    parseNote: text('parse_note'),
    source: text('source').notNull(),
    lastUpdated: timestamp('last_updated', { withTimezone: true }).notNull().defaultNow(),
    /** When the tracker last re-scanned the target's filings for a status change. */
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    /**
     * The target's latest daily close from Alpaca bars, the close back tests
     * read, for the Deals list's Close and Spread (N151); null when there are no bars.
     */
    lastClose: eventValue('last_close'),
    lastCloseDate: date('last_close_date', { mode: 'string' }),
    /**
     * Set when this row turned out to repeat another deal (same target,
     * announcement date and offer price, N152): the row keeps its id but is
     * hidden, and its filing and status history live on the kept deal.
     */
    mergedInto: text('merged_into'),
  },
  (t) => [
    unique('deal_event_seq_uq').on(t.seq),
    unique('deal_event_accession_uq').on(t.accession),
    check('deal_event_id_format', sql`${t.dealId} ~ '^D[0-9]{5,}$'`),
    check(
      'deal_event_consideration',
      sql`${t.consideration} in ('cash', 'stock', 'mixed', 'unknown')`,
    ),
    check('deal_event_status', sql`${t.status} in ('announced', 'pending', 'closed', 'withdrawn')`),
    check('deal_event_confidence', sql`${t.confidence} in ('high', 'low')`),
    check('deal_event_source', sql`${t.source} in ('rebuilt', 'recorded')`),
    check('deal_event_offer_positive', sql`${t.offerPrice} is null or ${t.offerPrice} > 0`),
    check('deal_event_close_positive', sql`${t.lastClose} is null or ${t.lastClose} > 0`),
    check(
      'deal_event_not_merged_into_self',
      sql`${t.mergedInto} is null or ${t.mergedInto} <> ${t.dealId}`,
    ),
    index('deal_event_target_idx').on(t.targetSymbol, t.announcedDate),
  ],
);

/**
 * Every announcing filing of a deal beyond its first (N152): the target and
 * the acquirer often both file the same merger agreement. Each filing belongs
 * to one deal, so a re-scan finds it already read.
 */
export const dealFilings = pgTable(
  'deal_filing',
  {
    accession: text('accession').primaryKey(),
    dealId: text('deal_id')
      .notNull()
      .references(() => dealEvents.dealId),
    filingUrl: text('filing_url').notNull(),
    filedDate: date('filed_date', { mode: 'string' }).notNull(),
    /** The deal row this filing first made, when it was merged into this one. */
    mergedFrom: text('merged_from'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('deal_filing_deal_idx').on(t.dealId)],
);

/** Each status change of a deal, append-only (brief §3). */
export const dealStatusHistory = pgTable(
  'deal_status_history',
  {
    id: id(),
    dealId: text('deal_id')
      .notNull()
      .references(() => dealEvents.dealId),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull(),
    changedDate: date('changed_date', { mode: 'string' }).notNull(),
    oldStatus: text('old_status').notNull(),
    newStatus: text('new_status').notNull(),
    sourceFilingUrl: text('source_filing_url').notNull(),
    accession: text('accession').notNull(),
  },
  (t) => [
    unique('deal_status_history_uq').on(t.dealId, t.accession),
    index('deal_status_history_deal_idx').on(t.dealId, t.changedAt),
  ],
);

/**
 * The one-time correction of stored SEC acceptance times (N797, migration
 * 0188): EDGAR's `acceptanceDateTime` is UTC but was read as New York wall
 * time, so stored times were 4–5 hours late. One row per stored time the
 * correction looked at, with the value before and after; `applied` is false
 * when the corrected time fell outside EDGAR's hours and the row was left as
 * it was. Undo: set each row's column back to `old_at`. Owner only.
 */
export const secTimeCorrection = pgTable(
  'sec_time_correction',
  {
    tableName: text('table_name').notNull(),
    rowKey: text('row_key').notNull(),
    oldAt: timestamp('old_at', { withTimezone: true }).notNull(),
    newAt: timestamp('new_at', { withTimezone: true }).notNull(),
    applied: boolean('applied').notNull(),
    correctedAt: timestamp('corrected_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'sec_time_correction_pk', columns: [t.tableName, t.rowKey] })],
);

/**
 * FRED rates per day, as fractions (brief §3, §5.4): the 3-month T-bill and,
 * from N322 (ADR 0110), five market-regime series. Each column is null on a
 * day its series has no value (holidays, and before the series is kept).
 */
export const ratesDaily = pgTable(
  'rates_daily',
  {
    date: date('date', { mode: 'string' }).primaryKey(),
    tbill3m: eventValue('tbill_3m'),
    creditSpreadIg: eventValue('credit_spread_ig'),
    creditSpreadHy: eventValue('credit_spread_hy'),
    termSpread10y2y: eventValue('term_spread_10y2y'),
    ust10y: eventValue('ust_10y'),
    ust2y: eventValue('ust_2y'),
    source: text('source').notNull().default('fred'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('rates_daily_source', sql`${t.source} = 'fred'`)],
);

/**
 * Sentiment series the app stores once for everyone (Fear & Greed brief v0.2,
 * N498, ADR 0140): CNN's Fear & Greed Index first. One row per NYSE trading
 * day, written once when the day is final and never rewritten (a later fetch
 * that disagrees is only counted and logged). `known_at` is when the value
 * became known: 18:00 New York on its day, or later when a poll stored it
 * later; the index's daily bars end then, so nothing reads it earlier.
 */
export const sentimentDays = pgTable(
  'sentiment_day',
  {
    series: text('series').notNull(),
    date: date('date', { mode: 'string' }).notNull(),
    score: numeric('score', { mode: 'string' }).notNull(),
    rating: text('rating').notNull(),
    /** The components' scores as of this day, from polls only (CNN's history has raw inputs). */
    components: jsonb('components'),
    knownAt: timestamp('known_at', { withTimezone: true }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
    /** 'backfill' or 'poll'. */
    via: text('via').notNull(),
    source: text('source').notNull().default('cnn'),
  },
  (t) => [
    primaryKey({ columns: [t.series, t.date] }),
    check('sentiment_day_source', sql`${t.source} = 'cnn'`),
    check('sentiment_day_via', sql`${t.via} in ('backfill', 'poll')`),
    check('sentiment_day_score', sql`${t.score} >= 0 and ${t.score} <= 100`),
  ],
);

/** A series' latest headline reading and comparisons, for the Sentiment tab only, never a bar. */
export const sentimentReadings = pgTable('sentiment_reading', {
  series: text('series').primaryKey(),
  reading: jsonb('reading').notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
});

/**
 * The indices strip (ADR 0146): per index, the last delayed quote from Cboe and
 * its daily figures (last close, 52-week range), one row each, replaced in place
 * by the worker's poll. Display only: no strategy reads it.
 */
/**
 * Alpaca's screener lists (N665, ADR 0181): the day's most active stocks by
 * volume and by trades, and the top gainers and losers. One row per list,
 * replaced in place by the worker during the session; the app only reads.
 */
export const marketLists = pgTable(
  'market_list',
  {
    kind: text('kind').primaryKey(),
    rows: jsonb('rows').notNull(),
    /** When Alpaca last updated the list. */
    asOf: timestamp('as_of', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      'market_list_kind',
      sql`${t.kind} in ('most_active_volume', 'most_active_trades', 'gainers', 'losers')`,
    ),
  ],
);

/**
 * Alpaca's corporate actions beyond cash dividends (N662, ADR 0181) for the
 * symbols members hold: splits, spin-offs, mergers, redemptions, name changes
 * and delistings. Public data kept once for everyone; the worker writes it
 * and tells each holder once per action.
 */
export const corporateActions = pgTable(
  'corporate_action',
  {
    /** Alpaca's id for the action. */
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    symbol: text('symbol').notNull(),
    otherSymbol: text('other_symbol'),
    processDate: date('process_date', { mode: 'string' }),
    effectiveDate: date('effective_date', { mode: 'string' }),
    oldRate: numeric('old_rate'),
    newRate: numeric('new_rate'),
    cashRate: numeric('cash_rate'),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('corporate_action_symbol_idx').on(t.symbol, t.processDate),
    check(
      'corporate_action_kind',
      sql`${t.kind} in ('forward_split', 'reverse_split', 'unit_split', 'spin_off', 'cash_merger', 'stock_merger', 'stock_and_cash_merger', 'redemption', 'name_change', 'worthless_removal')`,
    ),
  ],
);

export const indexSnapshots = pgTable('index_snapshot', {
  symbol: text('symbol').primaryKey(),
  snapshot: jsonb('snapshot').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

/**
 * The raw answer of the last good and the last failed fetch per series (brief
 * v0.2 §2), so a change in CNN's payload can be diagnosed from the database.
 */
export const sentimentPayloads = pgTable(
  'sentiment_payload',
  {
    series: text('series').notNull(),
    kind: text('kind').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
    status: integer('status'),
    error: text('error'),
    body: text('body'),
  },
  (t) => [
    primaryKey({ columns: [t.series, t.kind] }),
    check('sentiment_payload_kind', sql`${t.kind} in ('good', 'failed')`),
  ],
);

/**
 * FINRA consolidated short interest per instrument and settlement date (data
 * inputs part 2, item B, N323, ADR 0111), the published fields only. A row is
 * readable from `available_date` (FINRA's publication date); a later
 * retrieval of a revised row replaces the figures but keeps that date.
 */
export const shortInterest = pgTable(
  'short_interest',
  {
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    settlementDate: date('settlement_date', { mode: 'string' }).notNull(),
    availableDate: date('available_date', { mode: 'string' }).notNull(),
    /** The symbol as FINRA printed it. */
    symbol: text('symbol').notNull(),
    shortShares: numeric('short_shares', { mode: 'string' }).notNull(),
    previousShortShares: numeric('previous_short_shares', { mode: 'string' }),
    changeShares: numeric('change_shares', { mode: 'string' }),
    avgDailyVolume: numeric('avg_daily_volume', { mode: 'string' }),
    daysToCover: numeric('days_to_cover', { mode: 'string' }),
    /** FINRA's 'R' when the prior cycle's position was revised. */
    revisionFlag: text('revision_flag'),
    source: text('source').notNull().default('finra'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'short_interest_pk', columns: [t.instrumentId, t.settlementDate] }),
    index('short_interest_settlement_idx').on(t.settlementDate),
    check('short_interest_source', sql`${t.source} = 'finra'`),
    check('short_interest_available', sql`${t.availableDate} > ${t.settlementDate}`),
  ],
);

/**
 * One FINRA settlement date as the short interest job read it (N323): when
 * it became public, how many rows FINRA published, how many were stored, and
 * the symbols that matched no instrument (counted and listed, never dropped
 * silently). The job resumes from here.
 */
export const shortInterestSettlement = pgTable('short_interest_settlement', {
  settlementDate: date('settlement_date', { mode: 'string' }).primaryKey(),
  availableDate: date('available_date', { mode: 'string' }).notNull(),
  published: integer('published').notNull(),
  stored: integer('stored').notNull(),
  unresolved: integer('unresolved').notNull(),
  /** Every unmatched symbol of that settlement. */
  unresolvedSymbols: text('unresolved_symbols').array().notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Point-in-time index membership (data inputs part 2, item C, N324, ADR 0112):
 * a symbol is a member of `group_id` from `from_date` until the day before
 * `to_date` (null while still a member). Imported from a file a person
 * downloaded (fja05680/sp500 for the S&P 500); `instrument_id` is null when
 * the symbol matches no instrument or the period has no bars, never dropped.
 */
export const groupMembershipPeriod = pgTable(
  'group_membership_period',
  {
    groupId: text('group_id').notNull(),
    symbol: text('symbol').notNull(),
    instrumentId: uuid('instrument_id').references(() => instruments.id),
    fromDate: date('from_date', { mode: 'string' }).notNull(),
    toDate: date('to_date', { mode: 'string' }),
    source: text('source').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'group_membership_period_pk', columns: [t.groupId, t.symbol, t.fromDate] }),
    index('group_membership_period_dates_idx').on(t.groupId, t.fromDate, t.toDate),
    index('group_membership_period_instrument_idx').on(t.instrumentId),
    check('group_membership_period_group', sql`${t.groupId} in ('sp500', 'ndx')`),
    check('group_membership_period_dates', sql`${t.toDate} is null or ${t.toDate} > ${t.fromDate}`),
  ],
);

/**
 * The periods of `group_membership_period` that the correction of N880 changed, as they were before
 * it, for the readers that keep the old list until the owner adopts the corrected one: the Local
 * Companion's Pattern Lab and index outlook (Yong, 2026-12-26). `served` false marks a period that
 * only the corrected list has, which those readers must not see. Written once, by migration 0202.
 */
export const groupMembershipHeld = pgTable(
  'group_membership_held',
  {
    groupId: text('group_id').notNull(),
    symbol: text('symbol').notNull(),
    fromDate: date('from_date', { mode: 'string' }).notNull(),
    toDate: date('to_date', { mode: 'string' }),
    instrumentId: uuid('instrument_id').references(() => instruments.id),
    served: boolean('served').notNull(),
  },
  (t) => [
    primaryKey({ name: 'group_membership_held_pk', columns: [t.groupId, t.symbol, t.fromDate] }),
  ],
);

/**
 * The contract list of an underlying, cached in Core (options brief v0.2
 * §6.3, ADR 0123): read from the broker once a day for every underlying an
 * options run references, filtered to the expiry window and strike band the
 * runs need. The resolver picks from it; execution never reads Research.
 */
export const optionContractLists = pgTable('option_contract_list', {
  underlyingId: uuid('underlying_id')
    .primaryKey()
    .references(() => instruments.id),
  /** New York date of the fetch. */
  fetchedOn: date('fetched_on', { mode: 'string' }).notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
  /** `contractListVersion`, recorded on each order resolved from it. */
  version: text('version').notNull(),
  /** The window it was read for: expiries up to this date, strikes in this band. */
  expiryTo: date('expiry_to', { mode: 'string' }).notNull(),
  strikeFrom: numeric('strike_from').notNull(),
  strikeTo: numeric('strike_to').notNull(),
  /** `ContractListEntry[]`. */
  contracts: jsonb('contracts').notNull(),
});

/**
 * The ex-dividend calendar of options underlyings (options brief v0.2 §7.5,
 * ADR 0123 Phase O2), from Alpaca's corporate-actions announcements: read by
 * the worker for underlyings where a run holds a short call, so it can close
 * one at risk of early assignment before the ex-date. Written and read by the
 * worker only.
 */
export const optionDividends = pgTable(
  'option_dividend',
  {
    underlyingId: uuid('underlying_id')
      .notNull()
      .references(() => instruments.id),
    exDate: date('ex_date', { mode: 'string' }).notNull(),
    /** Cash per share. */
    cashAmount: numeric('cash_amount').notNull(),
    /** New York date the announcements were last read for this underlying. */
    fetchedOn: date('fetched_on', { mode: 'string' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.underlyingId, t.exDate] })],
);

/** Where each event job has got to: covered dates, last run and last error. */
export const eventScanState = pgTable(
  'event_scan_state',
  {
    job: text('job').primaryKey(),
    coveredFrom: date('covered_from', { mode: 'string' }),
    coveredTo: date('covered_to', { mode: 'string' }),
    status: text('status').notNull().default('pending'),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
    lastError: text('last_error'),
    note: text('note'),
  },
  (t) => [
    check(
      'event_scan_state_job',
      sql`${t.job} in ('earnings_scan', 'earnings_rebuild', 'earnings_backfill', 'deals_scan', 'deals_rebuild', 'calendar', 'deal_closes', 'fng_poll', 'fng_backfill', 'index_quotes', 'market_lists', 'corporate_actions')`,
    ),
    check(
      'event_scan_state_status',
      sql`${t.status} in ('pending', 'running', 'done', 'skipped', 'failed')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Machine-learning prediction signals (ML brief v1 §4, ADR 0086). Global data
// kept once for every tenant, like options signals: the worker (tm_secrets)
// writes snapshots and labels, the trainer (same login) writes runs,
// predictions and evaluations; the app login reads what strategies need.

/** One row per model series (brief §4). */
export const mlModels = pgTable(
  'ml_model',
  {
    id: id(),
    modelKey: text('model_key').notNull().unique(),
    name: text('name').notNull(),
    /** The Theory Library entry it implements, if any (N205: theory, model, strategy stay separate). */
    theoryNumber: text('theory_number'),
    /** A built-in stock group id (Phase 1: `sp500`). */
    universe: text('universe').notNull(),
    featureSet: jsonb('feature_set').notNull(),
    featureSetVersion: integer('feature_set_version').notNull(),
    label: jsonb('label').notNull(),
    algorithm: text('algorithm').notNull(),
    status: text('status').notNull().default('registered'),
    /**
     * Where the series is made (ADR 0212): `registry` = ADR 0086's snapshot
     * pipeline (worker snapshots, cloud or companion ridge trainer); `lab` =
     * Pattern Lab on the ML host, from the ml_v1 Parquet store. Only registry
     * models get snapshots, labels and ridge runs.
     */
    source: text('source').notNull().default('registry'),
    /** `experimental` series are read by key but kept out of the builder's picker (ADR 0212). */
    stage: text('stage').notNull().default('promoted'),
    /** The feature store version a lab series trains on, e.g. `ml_v1` (ADR 0210). */
    featureVersion: text('feature_version'),
    /** The first prediction date the snapshot job covers. */
    snapshotsFrom: date('snapshots_from', { mode: 'string' }).notNull(),
    /** Per feature, the earliest date ≥ 90% of members had a value (brief §5); null until reported. */
    availability: jsonb('availability'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('ml_model_status', sql`${t.status} in ('registered', 'retired')`),
    check('ml_model_key', sql`${t.modelKey} ~ '^[a-z0-9_]+(-[a-z0-9_]+)*$'`),
    check('ml_model_source', sql`${t.source} in ('registry', 'lab')`),
    check('ml_model_stage', sql`${t.stage} in ('experimental', 'promoted', 'not_promoted')`),
  ],
);

/** One row per refit (brief §4): each serves one prediction date. */
export const mlModelRuns = pgTable(
  'ml_model_run',
  {
    id: id(),
    modelId: uuid('model_id')
      .notNull()
      .references(() => mlModels.id),
    runNo: integer('run_no').notNull(),
    /** The (first) prediction date this run serves. */
    predictionDate: date('prediction_date', { mode: 'string' }).notNull(),
    /**
     * The last date the run serves (ADR 0212): a lab run is one fitted model
     * scoring every day from its refit to the next. Null = the prediction date only.
     */
    servesTo: date('serves_to', { mode: 'string' }),
    trainingStart: date('training_start', { mode: 'string' }).notNull(),
    /** The last date whose features were used. */
    trainingEnd: date('training_end', { mode: 'string' }).notNull(),
    /** The last date any training label finished realising: always before the prediction date (§7). */
    maxLabelEnd: date('max_label_end', { mode: 'string' }).notNull(),
    rowsTrained: integer('rows_trained').notNull(),
    crossSections: integer('cross_sections').notNull(),
    hyperparams: jsonb('hyperparams').notNull(),
    /** The learned coefficient per feature, so a wrong-way feature is visible (§6). */
    coefficients: jsonb('coefficients').notNull(),
    codeVersion: text('code_version').notNull(),
    /** Where the run was made (ADR 0117): the cloud trainer or a paired Local Companion. */
    source: text('source').notNull().default('cloud'),
    /** For a companion run: which companion, e.g. "Local companion 0.2.0 (darwin-arm64)". */
    sourceDetail: text('source_detail'),
    status: text('status').notNull().default('active'),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('ml_model_run_no_uq').on(t.modelId, t.runNo),
    uniqueIndex('ml_model_run_active_uq')
      .on(t.modelId, t.predictionDate)
      .where(sql`${t.status} = 'active'`),
    check('ml_model_run_status', sql`${t.status} in ('active', 'superseded')`),
    check('ml_model_run_embargo', sql`${t.maxLabelEnd} < ${t.predictionDate}`),
    check('ml_model_run_source', sql`${t.source} in ('cloud', 'companion')`),
    check('ml_model_run_window', sql`${t.trainingStart} <= ${t.trainingEnd}`),
    check(
      'ml_model_run_serves',
      sql`${t.servesTo} is null or ${t.servesTo} >= ${t.predictionDate}`,
    ),
  ],
);

/** One row per (model, member, prediction date) (brief §4): raw values and their z-scores. */
export const mlFeatureSnapshots = pgTable(
  'ml_feature_snapshot',
  {
    modelId: uuid('model_id')
      .notNull()
      .references(() => mlModels.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    /** Feature name → cross-sectional z-score, or null (what the model reads). */
    features: jsonb('features').notNull(),
    /** Feature name → value before the transform, or null. */
    raw: jsonb('raw').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.modelId, t.instrumentId, t.asOf] })],
);

/**
 * A member's realised forward return from a prediction date (brief §7): the
 * worker records it once the 21 trading days have passed, from the same
 * adjusted daily closes the features read. The trainer subtracts the
 * universe median to get the label.
 */
export const mlLabels = pgTable(
  'ml_label',
  {
    modelId: uuid('model_id')
      .notNull()
      .references(() => mlModels.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    /** The trading day the return window ends: 21 trading days after `as_of`. */
    labelEnd: date('label_end', { mode: 'string' }).notNull(),
    forwardReturn: doublePrecision('forward_return').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.modelId, t.instrumentId, t.asOf] }),
    check('ml_label_window', sql`${t.labelEnd} > ${t.asOf}`),
  ],
);

/**
 * Dates whose predictions exist, kept beside the feature snapshots so the
 * Research Store can freeze them without reading Core (ADR 0115). Written by
 * the trainer with each run's predictions. Lives in the Research Store.
 */
export const mlFrozenAsOf = pgTable(
  'ml_frozen_as_of',
  {
    modelId: uuid('model_id').notNull(),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'ml_frozen_as_of_pkey', columns: [t.modelId, t.asOf] })],
);

/** One row per (model run, member, date) (brief §4). Immutable: no update path. */
export const mlPredictions = pgTable(
  'ml_prediction',
  {
    modelRunId: uuid('model_run_id')
      .notNull()
      .references(() => mlModelRuns.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    score: doublePrecision('score').notNull(),
    generatedAt: timestamp('generated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.modelRunId, t.instrumentId, t.asOf] }),
    index('ml_prediction_instrument_idx').on(t.instrumentId, t.asOf),
  ],
);

/** One row per (model run, prediction date) once labels realise (brief §4, §11). */
export const mlEvaluations = pgTable(
  'ml_evaluation',
  {
    modelRunId: uuid('model_run_id')
      .notNull()
      .references(() => mlModelRuns.id),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    /** Spearman rank correlation of the scores with the realised labels. */
    ic: doublePrecision('ic'),
    /** Members in the universe that date (snapshot rows). */
    universeSize: integer('universe_size').notNull(),
    /** Members with a prediction. */
    predicted: integer('predicted').notNull(),
    /** Members with both a prediction and a realised label. */
    labelled: integer('labelled').notNull(),
    /** Mean label of the top decile by score minus that of the bottom decile. */
    decileSpread: doublePrecision('decile_spread'),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.modelRunId, t.asOf] })],
);

/** The evaluation report per model series (brief §11), kept as written. */
export const mlReports = pgTable('ml_report', {
  id: id(),
  modelId: uuid('model_id')
    .notNull()
    .references(() => mlModels.id),
  markdown: text('markdown').notNull(),
  summary: jsonb('summary').notNull(),
  codeVersion: text('code_version').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Pattern discovery (pattern brief 2026-11-13, ADR 0091)

/**
 * The point-in-time factor store (brief §3, N261): one row per instrument and
 * trading day with that day's raw factor values as of its close (factor id →
 * value; an unknown factor is left out, never 0) and the day's bar as ratios
 * to the previous adjusted close, which the miner labels outcomes from and
 * the event study reads. Global market data, like the options signals: only
 * the worker writes it, insert-only (a row is never rewritten).
 */
export const factorSnapshots = pgTable(
  'factor_snapshot',
  {
    asOf: date('as_of', { mode: 'string' }).notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    values: jsonb('values').notNull(),
    /** Close ÷ previous close − 1 (adjusted); null on an instrument's first bar. */
    closeRet: doublePrecision('close_ret'),
    /** High ÷ previous close − 1. */
    highRel: doublePrecision('high_rel'),
    /** Low ÷ previous close − 1. */
    lowRel: doublePrecision('low_rel'),
    catalogueVersion: integer('catalogue_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.asOf, t.instrumentId] }),
    index('factor_snapshot_instrument_idx').on(t.instrumentId, t.asOf),
  ],
);

/**
 * Each stock's 52-week low and high with the trading days since each (N290,
 * ADR 0099): worked out by the worker after every close from a year of
 * split-adjusted daily bars, one row per instrument, replaced as each new
 * session closes. The tail columns are the latest 251 sessions' low and
 * high, so the screener and Price charts can roll the figures forward with
 * today's live prices. Global market data: only the worker writes it.
 */
export const priceRanges52w = pgTable(
  'price_range_52w',
  {
    instrumentId: uuid('instrument_id')
      .primaryKey()
      .references(() => instruments.id),
    /** The session the figures are as of (the last one closed when worked out). */
    asOf: date('as_of', { mode: 'string' }).notNull(),
    close: doublePrecision('close').notNull(),
    low: doublePrecision('low').notNull(),
    lowOn: date('low_on', { mode: 'string' }).notNull(),
    lowDays: integer('low_days').notNull(),
    high: doublePrecision('high').notNull(),
    highOn: date('high_on', { mode: 'string' }).notNull(),
    highDays: integer('high_days').notNull(),
    tailLow: doublePrecision('tail_low').notNull(),
    tailLowOn: date('tail_low_on', { mode: 'string' }).notNull(),
    tailLowDays: integer('tail_low_days').notNull(),
    tailHigh: doublePrecision('tail_high').notNull(),
    tailHighOn: date('tail_high_on', { mode: 'string' }).notNull(),
    tailHighDays: integer('tail_high_days').notNull(),
    /** Closes 49, 50, 199 and 200 sessions before the as-of one, for the 50- and 200-day change (N463). */
    close49: doublePrecision('close_49'),
    close50: doublePrecision('close_50'),
    close199: doublePrecision('close_199'),
    close200: doublePrecision('close_200'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('price_range_52w_order', sql`${t.low} > 0 AND ${t.low} <= ${t.high}`),
    check('price_range_52w_days', sql`${t.lowDays} >= 0 AND ${t.highDays} >= 0`),
  ],
);

/**
 * Known values per factor and day (brief §3 coverage report), kept as the
 * snapshot job writes rows: the report and every scan's effective range per
 * category read this instead of counting millions of snapshot rows. The
 * factor `_rows` counts the day's snapshot rows.
 */
export const factorCoverage = pgTable(
  'factor_coverage',
  {
    factor: text('factor').notNull(),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    known: integer('known').notNull(),
  },
  (t) => [primaryKey({ columns: [t.factor, t.asOf] })],
);

/**
 * The factor store's coverage report as the Local Companion made it (N499):
 * with research on the companion the factor store lives there, so the
 * Patterns page shows this report instead of reading the cloud's copy. One
 * row, replaced by each push.
 */
export const factorCoverageReports = pgTable(
  'factor_coverage_report',
  {
    id: smallint('id').primaryKey().default(1),
    report: jsonb('report').notNull(),
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
    /** Who made it, e.g. "Local companion 0.2.0 (darwin-arm64)". */
    source: text('source').notNull(),
  },
  (t) => [check('factor_coverage_report_one', sql`${t.id} = 1`)],
);

/**
 * Study records (brief v0.2, N568, ADR 0156): one permanent record per
 * hypothesis test with a pre-registered pass bar. Written only by the two
 * companion uploads ("register", "results"); the app only reads them. The
 * registration (hypothesis, test, bar) and its cloud timestamp never change
 * once written (a trigger refuses it). Cloud-resident only: never part of the
 * companion's data move (§6.3, `STUDY_TABLES` in research.ts).
 */
export const studies = pgTable(
  'study',
  {
    id: id(),
    /** STUDY-n, in registration order. */
    number: integer('number').notNull().unique('study_number_uq'),
    /** The study's own stable name, from its register upload. */
    key: text('key').notNull().unique('study_key_uq'),
    title: text('title').notNull(),
    status: text('status').notNull().default('registered'),
    /** The register upload as accepted (locked). */
    registration: jsonb('registration').notNull(),
    /** The pass bar (locked), kept apart so it is the one thing the verdict reads. */
    bar: jsonb('bar').notNull(),
    /** The cloud's own registration time (§6.1). */
    registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
    /** Who registered it, e.g. "Local companion 0.2.0 (darwin-arm64)". */
    source: text('source').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('study_status', sql`${t.status} in ('registered', 'running', 'completed', 'not_run')`),
  ],
);

/**
 * A study's results uploads. The newest one is current; an earlier one is
 * kept with `superseded_at` set, so a correction shows in provenance.
 * `verdict` is the cloud's recomputation at upload (the page recomputes again).
 */
export const studyResults = pgTable(
  'study_result',
  {
    id: id(),
    studyId: uuid('study_id')
      .notNull()
      .references(() => studies.id, { onDelete: 'cascade' }),
    payload: jsonb('payload').notNull(),
    verdict: text('verdict'),
    source: text('source').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
  },
  (t) => [
    index('study_result_study_idx').on(t.studyId, t.receivedAt),
    uniqueIndex('study_result_current_uq')
      .on(t.studyId)
      .where(sql`${t.supersededAt} is null`),
    check('study_result_verdict', sql`${t.verdict} is null or ${t.verdict} in ('met', 'not_met')`),
  ],
);

// ---------------------------------------------------------------------------
// Agent connections (Bring your own AI agent brief, ADR 0092)
// ---------------------------------------------------------------------------

/** How an agent proves who it acts for: a pasted agent token, or an OAuth 2.1 sign-in. */
export const agentAuthMethod = pgEnum('agent_auth_method', ['token', 'oauth']);
/** What a connection's calls may do: read only, or read and the operate tools (brief §4). */
/** research_sync: a Local Companion's pairing (ADR 0116); it reaches only the companion API. */
export const agentScope = pgEnum('agent_scope', ['read', 'operate', 'research_sync']);

/**
 * OAuth clients that registered themselves (RFC 7591) to reach the MCP
 * endpoint, such as Claude's or ChatGPT's connector. Holds no user data.
 */
export const agentOAuthClients = pgTable(
  'agent_oauth_client',
  {
    id: id(),
    /** The public client id the agent sends; random, not the row id. */
    clientId: text('client_id').notNull().unique(),
    clientName: text('client_name').notNull(),
    redirectUris: text('redirect_uris').array().notNull(),
    /** SHA-256 of the client secret, for clients that asked for one; null for public clients. */
    secretHash: char('secret_hash', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('agent_oauth_client_name', sql`char_length(${t.clientName}) BETWEEN 1 AND 200`),
    check('agent_oauth_client_redirects', sql`cardinality(${t.redirectUris}) BETWEEN 1 AND 10`),
  ],
);

/**
 * One AI agent the person connected (brief §2b): a minted agent token, or an
 * approved OAuth sign-in. Revoking it refuses every credential it issued.
 */
export const agentConnections = pgTable(
  'agent_connection',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The agent profile it was made for (apps/web/lib/agents/profiles.ts). */
    profileId: text('profile_id').notNull(),
    name: text('name').notNull(),
    authMethod: agentAuthMethod('auth_method').notNull(),
    scope: agentScope('scope').notNull().default('read'),
    oauthClientId: uuid('oauth_client_id').references(() => agentOAuthClients.id, {
      onDelete: 'set null',
    }),
    /** The token's prefix and last four characters, to tell tokens apart; never the token. */
    tokenHint: text('token_hint'),
    /** A token's expiry chosen at minting; null for none. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    index('agent_connection_user_idx').on(t.userId, t.createdAt),
    check('agent_connection_profile', sql`${t.profileId} ~ '^[a-z0-9-]{1,40}$'`),
    check('agent_connection_name', sql`char_length(${t.name}) BETWEEN 1 AND 80`),
  ],
);

/**
 * A paired Local Companion (S2, ADR 0116): one row per research_sync
 * connection, refreshed each time the companion says hello. The cloud reads it
 * to say whether local research storage is connected; nothing waits on it.
 */
export const researchCompanions = pgTable(
  'research_companion',
  {
    connectionId: uuid('connection_id')
      .primaryKey()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    platform: text('platform').notNull(),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull(),
    lastPushAt: timestamp('last_push_at', { withTimezone: true }),
    lastPushKind: text('last_push_kind'),
    /** N817: the code commit the companion runs, from its hello; null when it isn't known. */
    commit: text('commit'),
    /** N909: what the hello last said for Patterns › Setup (SetupReport in @tm/domain). */
    setup: jsonb('setup'),
    setupAt: timestamp('setup_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('research_companion_user_idx').on(t.userId, t.seenAt),
    check('research_companion_commit', sql`char_length(${t.commit}) <= 64`),
    check('research_companion_version', sql`char_length(${t.version}) BETWEEN 1 AND 40`),
    check('research_companion_platform', sql`char_length(${t.platform}) BETWEEN 1 AND 40`),
  ],
);

/**
 * Patterns › Setup v2 (N911): the last runs of each scheduled job, whichever host ran it (the
 * Studio through its hello, Railway's worker, backup and trainer themselves). Kept to the newest
 * 14 a job (`recordSetupRuns`). Times and one plain line, nothing private.
 */
export const setupRuns = pgTable(
  'setup_run',
  {
    jobId: text('job_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** null while it runs. */
    ok: boolean('ok'),
    result: text('result'),
    host: text('host').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.startedAt] }),
    check('setup_run_job', sql`char_length(${t.jobId}) BETWEEN 1 AND 60`),
    check('setup_run_result', sql`char_length(${t.result}) <= 240`),
    check('setup_run_host', sql`${t.host} in ('studio', 'railway', 'store')`),
  ],
);

/**
 * Patterns › Setup v2 (N911): restarts, installs and switches, newest first on the page. Written
 * when a host's report shows a commit, a store version or a switch other than the one before.
 */
export const setupChanges = pgTable(
  'setup_change',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    kind: text('kind').notNull(),
    /** A switch's registry id, or the host for a restart or an install. */
    what: text('what').notNull(),
    fromValue: text('from_value'),
    toValue: text('to_value'),
  },
  (t) => [
    index('setup_change_at_idx').on(t.at),
    uniqueIndex('setup_change_once').on(t.kind, t.what, t.at),
    check('setup_change_kind', sql`${t.kind} in ('restart', 'install', 'switch')`),
    check('setup_change_what', sql`char_length(${t.what}) BETWEEN 1 AND 60`),
    check('setup_change_from', sql`char_length(${t.fromValue}) <= 120`),
    check('setup_change_to', sql`char_length(${t.toValue}) <= 120`),
  ],
);

/**
 * The Local Companion's inbox (ADR 0117): each Frozen Output a companion
 * pushes (an ML run with its predictions, an evaluation, a report) lands here
 * first, written by the web app as the person who paired it. The worker
 * applies it to Core and the Research Store with its own login, after checking
 * the pairing still stands and belongs to the producer (O216). The web app
 * itself never writes model runs or predictions.
 */
export const companionPushes = pgTable(
  'companion_push',
  {
    id: id(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** What the payload is: `ml_run`, `ml_evaluation`, `ml_report`, `pattern_scan_result`, `pattern_decay` or `factor_coverage_report`. */
    kind: text('kind').notNull(),
    /** The companion's own id for the item, so a repeated push is a no-op. */
    clientKey: text('client_key').notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    /** What applying did, e.g. `{"runNo": 12}` or `{"skipped": "already served"}`. */
    result: jsonb('result'),
    error: text('error'),
  },
  (t) => [
    unique('companion_push_key_uq').on(t.connectionId, t.clientKey),
    index('companion_push_pending_idx')
      .on(t.receivedAt)
      .where(sql`${t.appliedAt} is null and ${t.error} is null`),
    index('companion_push_user_idx').on(t.userId, t.receivedAt),
    check(
      'companion_push_kind',
      sql`${t.kind} in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status', 'lab_run_state', 'lab_run_result', 'lab_lockbox_result', 'index_outlook_snapshot', 'index_outlook_outcome', 'market_store_coverage', 'lab_event_update')`,
    ),
    check('companion_push_key', sql`char_length(${t.clientKey}) BETWEEN 1 AND 120`),
  ],
);

/**
 * Data the Local Companion asks the cloud for (ADR 0118): a model universe's
 * members, daily bars, filings or earnings, answered by the worker through the
 * person's feeds (or the sharing admin's) with the code the cloud's own jobs
 * use. An answer is read once and then deleted; nothing here is kept.
 */
export const companionFetches = pgTable(
  'companion_fetch',
  {
    id: id(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `members`, `bars`, `filings`, `events`, `pattern_members`, `option_signals`, `pattern_scan`, `pattern_decay_due`, `research_export`, `trackb_sip`, `lab_runs` or `lab_symbol_bars`. */
    kind: text('kind').notNull(),
    request: jsonb('request').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    /** While the worker is answering it; a lapsed claim is taken again. */
    claimedUntil: timestamp('claimed_until', { withTimezone: true }),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answer: jsonb('answer'),
    error: text('error'),
  },
  (t) => [
    index('companion_fetch_pending_idx')
      .on(t.requestedAt)
      .where(sql`${t.answeredAt} is null and ${t.error} is null`),
    index('companion_fetch_connection_idx').on(t.connectionId, t.requestedAt),
    check(
      'companion_fetch_kind',
      sql`${t.kind} in ('members', 'bars', 'filings', 'events', 'pattern_members', 'option_signals', 'pattern_scan', 'pattern_decay_due', 'research_export', 'trackb_sip', 'lab_runs', 'lab_symbol_bars', 'index_outlook_calls', 'index_quotes', 'alpaca_probe', 'core_mirror', 'backtest_claim')`,
    ),
  ],
);

/**
 * The Mac Studio market-data store's coverage summaries (ADR 0223, spec rule
 * L4, N816), as the store pushed them through its companion pairing: the
 * latest per pairing and a short history (MARKET_STORE_COVERAGE_KEEP), shown
 * read-only on Admin › Market data store. Figures only, never prices.
 */
export const marketStoreCoverage = pgTable(
  'market_store_coverage',
  {
    id: id(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    /** The companion as it named itself, e.g. "Local companion 0.9.0 (darwin-arm64)". */
    source: text('source').notNull(),
    /** The store's clock when it made the summary. */
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
    /** The server's clock when the push arrived. */
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    storeVersion: text('store_version').notNull(),
    dataThrough: date('data_through', { mode: 'string' }),
    /** MarketStoreCoveragePush in @tm/domain. */
    payload: jsonb('payload').notNull(),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('market_store_coverage_latest_idx').on(t.connectionId, t.receivedAt),
    check('market_store_coverage_version', sql`char_length(${t.storeVersion}) BETWEEN 1 AND 80`),
  ],
);

/**
 * Pattern Lab (requirements v0.1, N740, ADR 0205): which paired companion is
 * the ML host. One row; the host's status pushes are accepted only from this
 * connection, so moving to another computer (MacBook to Mac Studio, §9 M1) is
 * one change here. Empty until the first host pushes, which then claims it.
 */
export const labHost = pgTable(
  'lab_host',
  {
    id: smallint('id').primaryKey().default(1),
    connectionId: uuid('connection_id').references(() => agentConnections.id, {
      onDelete: 'set null',
    }),
    chosenAt: timestamp('chosen_at', { withTimezone: true }).notNull().defaultNow(),
    /** The admin who chose it; null when the first host claimed it. */
    chosenBy: uuid('chosen_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [check('lab_host_one', sql`${t.id} = 1`)],
);

/**
 * N817 (ADR 0223, decision 9): where back tests run, the owner's one setting: `railway` (the
 * worker, the default) or `studio` (the Mac Studio, the ML host, through its companion). One
 * row; no row reads as `railway`. Changed only by a platform admin through
 * `set_backtest_runs_on`; nothing switches it by itself.
 */
export const backtestRunnerSetting = pgTable(
  'backtest_runner_setting',
  {
    id: smallint('id').primaryKey().default(1),
    runsOn: text('runs_on').notNull().default('railway'),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    changedBy: uuid('changed_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    check('backtest_runner_setting_one', sql`${t.id} = 1`),
    check('backtest_runner_setting_runs_on', sql`${t.runsOn} in ('railway', 'studio')`),
  ],
);

/**
 * The Studio's job times the owner sets on Patterns › Setup (N949, ADR 0239): one row, the
 * setting as JSON in @tm/domain's StudioTiming shape. No row reads as the defaults. tm_app reads
 * it (the companion's hello hands it on); only `set_studio_timing`, by a platform admin, changes it.
 */
export const studioTiming = pgTable(
  'studio_timing',
  {
    id: smallint('id').primaryKey().default(1),
    timing: jsonb('timing').notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    changedBy: uuid('changed_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [check('studio_timing_one', sql`${t.id} = 1`)],
);

/**
 * Pattern Lab objectives (P1, N744, ADR 0208): the only human input to a
 * discovery run, with its lockbox. The row is the lockbox commitment: written
 * once with the server's time (a trigger refuses changes and deletes), so
 * "the search never saw the lockbox" can be shown, not trusted (Yong's
 * condition, 2026-12-17).
 */
export const labObjectives = pgTable(
  'lab_objective',
  {
    id: id(),
    /** The objective as the form gave it (LabObjective in @tm/domain). */
    definition: jsonb('definition').notNull(),
    searchFrom: date('search_from').notNull(),
    searchTo: date('search_to').notNull(),
    lockboxFrom: date('lockbox_from').notNull(),
    lockboxTo: date('lockbox_to').notNull(),
    /** The commitment's time: the server's clock when the row was written. */
    committedAt: timestamp('committed_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    check(
      'lab_objective_periods',
      sql`${t.searchFrom} < ${t.searchTo} and ${t.searchTo} < ${t.lockboxFrom} and ${t.lockboxFrom} <= ${t.lockboxTo}`,
    ),
  ],
);

/**
 * Pattern Lab discovery runs (P1, N744, ADR 0208): requested in the app by an
 * admin (O318), picked up by the ML host on its next check-in (it asks; it
 * never accepts connections, A2), and moved along by the host's pushes.
 */
export const labRuns = pgTable(
  'lab_run',
  {
    id: id(),
    runNo: integer('run_no').notNull(),
    objectiveId: uuid('objective_id')
      .notNull()
      .references(() => labObjectives.id, { onDelete: 'restrict' }),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    seed: integer('seed').notNull(),
    trialCap: integer('trial_cap').notNull(),
    maxConditions: smallint('max_conditions').notNull(),
    /** requested, received, running, done, failed or cancelled. */
    status: text('status').notNull().default('requested'),
    stage: text('stage'),
    progress: jsonb('progress'),
    message: text('message'),
    error: text('error'),
    /** The ML host that took it. */
    hostConnectionId: uuid('host_connection_id').references(() => agentConnections.id, {
      onDelete: 'set null',
    }),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** When the host last reported on it. */
    stateAt: timestamp('state_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
    /** The finished run this one repeats to time or check the ML host (N807); null for a discovery run. */
    benchmarkOf: uuid('benchmark_of').references((): AnyPgColumn => labRuns.id, {
      onDelete: 'restrict',
    }),
  },
  (t) => [
    uniqueIndex('lab_run_no_uq').on(t.runNo),
    index('lab_run_status_idx').on(t.status, t.requestedAt),
    check(
      'lab_run_status',
      sql`${t.status} in ('requested', 'received', 'running', 'done', 'failed', 'cancelled')`,
    ),
  ],
);

/**
 * The owner's pre-open call on the daily index outlook (ML spec v1.4 §6b,
 * N793, ADR 0214): direction and confidence for SPX or NDX on one session,
 * entered before that session's 09:30 New York open. Frozen at entry: the
 * server stamps the time and refuses one at or after the open, and a trigger
 * refuses changes and deletes, so the call can be scored like a prediction.
 * A call may be replaced until the open (N794): each entry is its own row,
 * every one is kept, and the last one for a session and index is the one scored.
 */
export const indexOutlookCalls = pgTable(
  'index_outlook_call',
  {
    id: id(),
    /** The session the call is for (New York date). */
    day: date('day').notNull(),
    /** spx or ndx. */
    indexId: text('index_id').notNull(),
    direction: text('direction').notNull(),
    /** 55, 60, 65, 70, 75 or 80 (percent). */
    confidence: smallint('confidence').notNull(),
    reason: text('reason'),
    /** The server's clock when the call was entered. */
    enteredAt: timestamp('entered_at', { withTimezone: true }).notNull().defaultNow(),
    enteredBy: uuid('entered_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('index_outlook_call_day_idx').on(t.day, t.indexId, t.enteredAt),
    check('index_outlook_call_index', sql`${t.indexId} in ('spx', 'ndx')`),
    check('index_outlook_call_direction', sql`${t.direction} in ('up', 'down')`),
    check('index_outlook_call_confidence', sql`${t.confidence} in (55, 60, 65, 70, 75, 80)`),
    check('index_outlook_call_reason', sql`char_length(${t.reason}) <= 500`),
  ],
);

/**
 * A frozen snapshot of the daily index outlook (ML spec v1.4 §4, N794,
 * ADR 0215): the ML host's numbers for one session, as they arrived. One row
 * per session and snapshot; `received_at` is the server's clock when the push
 * came in, which alone decides whether the numbers count (reading 12). A
 * trigger refuses changes and deletes.
 */
export const indexOutlookSnapshots = pgTable(
  'index_outlook_snapshot',
  {
    id: id(),
    /** The session predicted (New York date). */
    day: date('day').notNull(),
    /** preclose (15:50 the session before, N811), close (that evening) or preopen (09:10 on the day). */
    snapshot: text('snapshot').notNull(),
    /** The server's clock when the snapshot arrived. */
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    /** The ML host's own clock (information only). */
    frozenAt: timestamp('frozen_at', { withTimezone: true }).notNull(),
    version: text('version').notNull(),
    codeVersion: text('code_version').notNull(),
    /** Per index: probabilities by label and source, setups fired, VIX, implied move. */
    indexes: jsonb('indexes').notNull(),
  },
  (t) => [
    uniqueIndex('index_outlook_snapshot_day_uq').on(t.day, t.snapshot),
    check('index_outlook_snapshot_kind', sql`${t.snapshot} in ('preclose', 'close', 'preopen')`),
  ],
);

/**
 * What a session did, per index (N794, ADR 0215): derived returns only, sent
 * by the ML host after the close, so the app scores the frozen numbers and the
 * owner's calls itself. A row is written once; one made from the rebuilt close
 * may be replaced once by the official one, and nothing else changes.
 */
export const indexOutlookOutcomes = pgTable(
  'index_outlook_outcome',
  {
    id: id(),
    day: date('day').notNull(),
    indexId: text('index_id').notNull(),
    /** Close against the prior close. */
    cc: doublePrecision('cc').notNull(),
    /** Prior close to the rebuilt 09:35 level; null when too little weight had a 09:35 price. */
    co: doublePrecision('co'),
    /** Rebuilt 09:35 level to the close. */
    oc: doublePrecision('oc'),
    /** The close-to-close return is from the member rebuild, not yet the official close. */
    rebuiltClose: boolean('rebuilt_close').notNull().default(false),
    /**
     * Members without the session's bar when the outcome was recorded late (owner,
     * 2026-12-21): { members, weight }; null when every member was in.
     */
    leftOut: jsonb('left_out').$type<{ members: number; weight: number }>(),
    codeVersion: text('code_version').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('index_outlook_outcome_day_uq').on(t.day, t.indexId),
    check('index_outlook_outcome_index', sql`${t.indexId} in ('spx', 'ndx')`),
  ],
);

/**
 * Lockbox openings (V2, N748, ADR 0209): an admin opens the lockbox once per
 * frozen candidate of a finished run; Railway records who and when, refuses a
 * second opening, and the ML host sends the candidate's lockbox result once.
 */
export const labLockboxOpenings = pgTable(
  'lab_lockbox_opening',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => labRuns.id, { onDelete: 'restrict' }),
    candidateKey: text('candidate_key').notNull(),
    /** The frozen rule as the run's result gave it. */
    candidate: jsonb('candidate').notNull(),
    openedBy: uuid('opened_by').references(() => users.id, { onDelete: 'set null' }),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    /** requested, done or failed. */
    status: text('status').notNull().default('requested'),
    result: jsonb('result'),
    error: text('error'),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('lab_lockbox_opening_uq').on(t.runId, t.candidateKey),
    check('lab_lockbox_opening_status', sql`${t.status} in ('requested', 'done', 'failed')`),
  ],
);

/**
 * Saved events of "After an event I choose" (design v3 §7, step 4, N974, ADR 0248): frozen with
 * the server's time, the event's definition and the code version that judged it. Written once
 * (a trigger refuses changes and removals); one per run.
 */
export const labSavedEvents = pgTable(
  'lab_saved_event',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => labRuns.id, { onDelete: 'restrict' }),
    /** The family key (@tm/domain labEventFamily): neighbouring settings share it. */
    family: text('family').notNull(),
    definition: jsonb('definition').notNull(),
    engine: text('engine').notNull(),
    savedBy: uuid('saved_by').references(() => users.id, { onDelete: 'set null' }),
    savedAt: timestamp('saved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('lab_saved_event_run_uq').on(t.runId),
    index('lab_saved_event_family_idx').using('btree', sql`md5(${t.family})`),
  ],
);

/** The ML host's counts of a saved event's lockbox events, kept as sent (N974). */
export const labEventLockboxCounts = pgTable(
  'lab_event_lockbox_count',
  {
    id: id(),
    savedEventId: uuid('saved_event_id')
      .notNull()
      .references(() => labSavedEvents.id, { onDelete: 'restrict' }),
    events: integer('events').notNull(),
    apart: integer('apart').notNull(),
    years: integer('years').notNull(),
    engine: text('engine').notNull(),
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('lab_event_lockbox_count_idx').on(t.savedEventId, t.madeAt)],
);

/**
 * The lockbox opening of a family of events (v3 §6, N974): once per family, recorded once and
 * answered once.
 */
export const labEventLockboxes = pgTable(
  'lab_event_lockbox',
  {
    id: id(),
    savedEventId: uuid('saved_event_id')
      .notNull()
      .references(() => labSavedEvents.id, { onDelete: 'restrict' }),
    family: text('family').notNull(),
    /** The lockbox's count when it was opened. */
    events: integer('events').notNull(),
    openedBy: uuid('opened_by').references(() => users.id, { onDelete: 'set null' }),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    status: text('status').notNull().default('requested'),
    result: jsonb('result'),
    error: text('error'),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('lab_event_lockbox_family_uq').using('btree', sql`md5(${t.family})`),
    check('lab_event_lockbox_status', sql`${t.status} in ('requested', 'done', 'failed')`),
  ],
);

/**
 * A saved event's forward record (v3 §7, N974): each night's events on the new bars, as first
 * seen, their outcome once known, and any later correction, each line kept as sent with the code
 * that worked it out.
 */
export const labEventForward = pgTable(
  'lab_event_forward',
  {
    id: id(),
    savedEventId: uuid('saved_event_id')
      .notNull()
      .references(() => labSavedEvents.id, { onDelete: 'restrict' }),
    symbol: text('symbol').notNull(),
    day: text('day').notNull(),
    /** seen, outcome or gone. */
    kind: text('kind').notNull(),
    move: doublePrecision('move'),
    engine: text('engine').notNull(),
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('lab_event_forward_idx').on(t.savedEventId, t.day),
    check('lab_event_forward_kind', sql`${t.kind} in ('seen', 'outcome', 'gone')`),
  ],
);

/** When each saved event's forward record was last brought up to date, and on which bars. */
export const labEventForwardPasses = pgTable(
  'lab_event_forward_pass',
  {
    id: id(),
    savedEventId: uuid('saved_event_id')
      .notNull()
      .references(() => labSavedEvents.id, { onDelete: 'restrict' }),
    fromDay: text('from_day').notNull(),
    toDay: text('to_day').notNull(),
    rows: integer('rows').notNull(),
    engine: text('engine').notNull(),
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('lab_event_forward_pass_idx').on(t.savedEventId, t.madeAt)],
);

/**
 * Pattern Lab artifacts (N740, ADR 0205): every versioned output the ML host
 * pushes (P0: its status; P1 on: discovery runs and their evidence), kept as
 * sent so the Pattern Lab page works with the host asleep (A4). Lives in the
 * Research Store; cloud-resident only (never part of the companion's data
 * move). Written once (a trigger refuses changes).
 */
export const labArtifacts = pgTable(
  'lab_artifact',
  {
    id: id(),
    kind: text('kind').notNull(),
    /** The pairing that pushed it (not a foreign key: the Research Store has no connections). */
    connectionId: uuid('connection_id').notNull(),
    /** e.g. "Local companion 0.4.0 (darwin-arm64)". */
    source: text('source').notNull(),
    /** When the host made it. */
    madeAt: timestamp('made_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    payload: jsonb('payload').notNull(),
  },
  (t) => [
    index('lab_artifact_kind_idx').on(t.kind, t.madeAt),
    check('lab_artifact_kind', sql`${t.kind} in ('status', 'run_result', 'ml_summary')`),
  ],
);

/**
 * The secrets a connection accepts, by SHA-256 only: an agent token, or an
 * OAuth access or refresh token. The secrets themselves are never stored.
 */
export const agentCredentials = pgTable(
  'agent_credential',
  {
    hash: char('hash', { length: 64 }).primaryKey(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('agent_credential_connection_idx').on(t.connectionId),
    check('agent_credential_kind', sql`${t.kind} IN ('token', 'access', 'refresh')`),
  ],
);

/** OAuth authorization codes from the consent screen; single use, ten minutes. */
export const agentOAuthCodes = pgTable(
  'agent_oauth_code',
  {
    hash: char('hash', { length: 64 }).primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientId: uuid('client_id')
      .notNull()
      .references(() => agentOAuthClients.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    /** PKCE S256 challenge. */
    codeChallenge: text('code_challenge').notNull(),
    scope: agentScope('scope').notNull(),
    profileId: text('profile_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    /** The connection the code made, so a replayed code can revoke it. */
    connectionId: uuid('connection_id').references(() => agentConnections.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('agent_oauth_code_profile', sql`${t.profileId} ~ '^[a-z0-9-]{1,40}$'`)],
);

/**
 * Every MCP tool call an agent made, refused ones included (brief §5): the
 * person's provenance record. Arguments are summarized, secrets left out.
 * Kept 90 days.
 */
export const agentCallLog = pgTable(
  'agent_call_log',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id').references(() => agentConnections.id, {
      onDelete: 'set null',
    }),
    tool: text('tool').notNull(),
    args: jsonb('args').notNull().default({}),
    outcome: text('outcome').notNull(),
    errorClass: text('error_class'),
    durationMs: integer('duration_ms').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('agent_call_log_user_idx').on(t.userId, t.createdAt),
    index('agent_call_log_created_idx').on(t.createdAt),
    check('agent_call_log_outcome', sql`${t.outcome} IN ('ok', 'error', 'refused')`),
    check('agent_call_log_tool', sql`char_length(${t.tool}) BETWEEN 1 AND 80`),
  ],
);

/**
 * A pattern scan (pattern brief §6, N266): one search over a universe for one
 * outcome, queued from Research › Patterns and run by the miner in the batch
 * service. The owner's, like a strategy. `config` is `PatternScanConfig` from
 * @tm/domain with the universe's instrument ids resolved when queued;
 * `effective` records what the miner actually used (windows per category,
 * the discovery/holdout split, base rates).
 */
export const patternScans = pgTable(
  'pattern_scan',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    config: jsonb('config').notNull(),
    /** The config in plain words, for the scan list. */
    summary: text('summary').notNull(),
    status: text('status').notNull().default('queued'),
    candidatesTested: integer('candidates_tested'),
    finalists: integer('finalists'),
    verified: integer('verified'),
    effective: jsonb('effective'),
    error: text('error'),
    codeVersion: text('code_version'),
    seconds: doublePrecision('seconds'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('pattern_scan_user_idx').on(t.userId, t.createdAt),
    check('pattern_scan_status', sql`${t.status} in ('queued', 'running', 'done', 'failed')`),
  ],
);

/**
 * A finalist rule of a scan (brief §7): Verified when it passed the holdout
 * gate, otherwise Candidate. `rule` is an ordered list of atoms {factor,
 * mode, bucket}; `stats` holds both windows' counts and rates. Decay (§10)
 * re-scores Verified patterns weekly on data after the holdout.
 */
export const patterns = pgTable(
  'pattern',
  {
    id: id(),
    scanId: uuid('scan_id')
      .notNull()
      .references(() => patternScans.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Rank among the scan's finalists by discovery Wilson lower bound, from 1. */
    rank: integer('rank').notNull(),
    rule: jsonb('rule').notNull(),
    stats: jsonb('stats').notNull(),
    status: text('status').notNull(),
    decayState: text('decay_state'),
    decayStats: jsonb('decay_stats'),
    lastScored: date('last_scored', { mode: 'string' }),
    promotedTheoryId: uuid('promoted_theory_id').references(() => strategyLibraryEntries.id, {
      onDelete: 'set null',
    }),
    /** The status when promoted (Candidate or Verified), recorded on the theory too. */
    promotedStatus: text('promoted_status'),
    promotedAt: timestamp('promoted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('pattern_scan_idx').on(t.scanId, t.rank),
    index('pattern_user_idx').on(t.userId),
    check('pattern_status', sql`${t.status} in ('candidate', 'verified')`),
    check(
      'pattern_decay_state',
      sql`${t.decayState} is null or ${t.decayState} in ('holding', 'weakening', 'broken')`,
    ),
  ],
);

/** Every occurrence of a finalist (brief §6, §8): what happened after it, per window. */
export const patternOccurrences = pgTable(
  'pattern_occurrence',
  {
    patternId: uuid('pattern_id')
      .notNull()
      .references(() => patterns.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    /** discovery, holdout, or fresh (decay monitoring's data after the holdout). */
    window: text('window').notNull(),
    hit: boolean('hit').notNull(),
    maxRunup: doublePrecision('max_runup').notNull(),
    maxDrawdown: doublePrecision('max_drawdown').notNull(),
    forwardReturn: doublePrecision('forward_return').notNull(),
    /**
     * The event study's daily returns around this occurrence (N499), from
     * offset −9 to the scan's horizon + 5; null until filled, empty when the
     * factor store had no row for the occurrence day.
     */
    path: real('path').array(),
  },
  (t) => [
    primaryKey({ columns: [t.patternId, t.instrumentId, t.asOf] }),
    check('pattern_occurrence_window', sql`${t.window} in ('discovery', 'holdout', 'fresh')`),
  ],
);

/**
 * What the Ask AI panel saw on a screen (N272, ADR 0093): saved when the
 * person asks an agent about the page, so the agent can read the whole
 * snapshot through the get_screen_context tool from a short code in the
 * prompt. The owner's only; kept a day.
 */
export const screenSnapshots = pgTable(
  'screen_snapshot',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Short code given to the agent, e.g. K7Q2MX9A. Unique per person. */
    code: text('code').notNull(),
    /** The person's question, as typed in the panel. */
    question: text('question').notNull(),
    /** Page title, path, focus items and the page text the person chose to share. */
    content: jsonb('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('screen_snapshot_code_idx').on(t.userId, t.code),
    index('screen_snapshot_user_idx').on(t.userId, t.createdAt),
    check('screen_snapshot_code', sql`${t.code} ~ '^[A-Z0-9]{8}$'`),
    check('screen_snapshot_question', sql`char_length(${t.question}) <= 4000`),
  ],
);

/**
 * The one AI agent a person chats with in the Ask AI panel (N274, ADR 0094).
 * API-key agents answer inside the panel; Muse has no API, so choosing it
 * opens Muse with the question filled in. The key is sealed with a key only
 * the web app holds (like invite codes, ADR 0085) and is never shown again.
 */
export const aiAssistants = pgTable(
  'ai_assistant',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** muse, claude_ai, anthropic, openai or openai_compatible. */
    provider: text('provider').notNull(),
    model: text('model'),
    /** OpenAI-compatible services only: the API's base URL. */
    baseUrl: text('base_url'),
    /** `v1.` + AES-256-GCM sealed API key; null for Muse. */
    keySealed: text('key_sealed'),
    /** The key's last four characters, to tell keys apart. */
    keyHint: text('key_hint'),
    ...timestamps(),
  },
  (t) => [
    check(
      'ai_assistant_provider',
      sql`${t.provider} in ('muse', 'claude_ai', 'anthropic', 'openai', 'openai_compatible')`,
    ),
    check(
      'ai_assistant_model',
      sql`${t.model} is null or char_length(${t.model}) between 1 and 120`,
    ),
    check(
      'ai_assistant_base_url',
      sql`${t.baseUrl} is null or char_length(${t.baseUrl}) between 8 and 500`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Watch list (N292, ADR 0101)
// ---------------------------------------------------------------------------

/**
 * A person's watch list groups, such as "Indices" and "Stocks" (N292): named,
 * ordered and folded open or shut. Each person's own (row-level security).
 */
export const watchListGroups = pgTable(
  'watch_list_group',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    collapsed: boolean('collapsed').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    index('watch_list_group_user_idx').on(t.userId, t.position),
    check('watch_list_group_name', sql`char_length(${t.name}) between 1 and 40`),
  ],
);

/**
 * One symbol in a watch list group (N292). The symbol is kept as typed (upper
 * case) so a list can hold a stock before it is registered; the instrument is
 * filled in once the person's data feed has found it.
 */
export const watchListItems = pgTable(
  'watch_list_item',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id')
      .notNull()
      .references(() => watchListGroups.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    instrumentId: uuid('instrument_id').references(() => instruments.id),
    /** The name shown under the symbol, e.g. "Apple Inc.". */
    displayName: text('display_name'),
    position: integer('position').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('watch_list_item_symbol_idx').on(t.groupId, t.symbol),
    index('watch_list_item_user_idx').on(t.userId),
    check('watch_list_item_symbol', sql`${t.symbol} ~ '^[A-Z][A-Z0-9.]{0,9}$'`),
  ],
);

/** When each person last had their watch list open: the worker prices only lists being watched. */
export const watchListViews = pgTable('watch_list_view', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  viewedAt: timestamp('viewed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * When each person last had Orders open (N330): while it is open, the worker
 * also prices the instruments of their orders, so order tables can show a
 * Last price. Apart from `watch_list_view`, whose first row starts the
 * default watch list.
 */
export const orderPriceViews = pgTable('order_price_view', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  viewedAt: timestamp('viewed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The latest price of each watched symbol (N292): public market data kept once
 * for every tenant, like the 52-week ranges. Only the worker writes it.
 */
export const watchQuotes = pgTable(
  'watch_quote',
  {
    symbol: text('symbol').primaryKey(),
    last: doublePrecision('last').notNull(),
    /** The previous session's close, which Chg and Chg% are measured from. */
    prevClose: doublePrecision('prev_close'),
    /** When the price was traded or published. */
    priceAt: timestamp('price_at', { withTimezone: true }).notNull(),
    /** A daily close rather than a live trade, such as the VIX from Cboe's history. */
    daily: boolean('daily').notNull().default(false),
    source: text('source').notNull(),
    /**
     * The latest pre-market or after-hours trade, when it came after the
     * regular close in `last` (N298); null during the regular session.
     */
    extLast: doublePrecision('ext_last'),
    extAt: timestamp('ext_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('watch_quote_last', sql`${t.last} > 0`)],
);

/** One column in a saved list layout: shown or not, and a width once dragged. */
export interface ListLayoutColumn {
  id: string;
  visible: boolean;
  width?: number;
}

/** One sort key in a saved layout: a column id and a direction. */
export interface ListLayoutSort {
  col: string;
  dir: 'asc' | 'desc';
}

/**
 * A person's saved arrangement of one list (N590, list layouts brief v0.2 §4):
 * which columns show, left to right, and their widths. Private to its owner;
 * at most one default per (person, list, scope). `scope` is `any` now and
 * leaves room for a phone default later without a migration. System default
 * is not stored: it is the list's own registry.
 */
export const listLayouts = pgTable(
  'list_layout',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    listId: text('list_id').notNull(),
    name: text('name').notNull(),
    columns: jsonb('columns').$type<ListLayoutColumn[]>().notNull(),
    /** First and second sort, by column id (N592). */
    sort: jsonb('sort').$type<ListLayoutSort[]>().notNull().default([]),
    /** Column filters kept with the layout, or null when it keeps none (N592). */
    filters: jsonb('filters').$type<Record<string, unknown>>(),
    isDefault: boolean('is_default').notNull().default(false),
    scope: text('scope').notNull().default('any'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('list_layout_name_idx').on(t.userId, t.listId, t.name),
    uniqueIndex('list_layout_default_idx')
      .on(t.userId, t.listId, t.scope)
      .where(sql`${t.isDefault}`),
    check('list_layout_name', sql`char_length(${t.name}) between 1 and 40`),
    check('list_layout_list', sql`${t.listId} ~ '^[a-z][a-z0-9.-]{0,63}$'`),
    check('list_layout_scope', sql`${t.scope} in ('any', 'phone', 'desktop')`),
  ],
);

/**
 * N962 (ADR 0245, v5 decision 8): a hold on live orders after the live
 * service starts on new code. Railway redeploys the live service only when a
 * live-path file changed, so each new commit it starts on opens one row. Live
 * orders wait until the simulator check passes and, in the first 20 trading
 * days of live, the owner releases the hold with his password.
 */
export const liveDeployHolds = pgTable(
  'live_deploy_hold',
  {
    commit: text('commit').primaryKey(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    releasedBy: uuid('released_by').references(() => users.id, { onDelete: 'set null' }),
  },
  // char_length(commit) between 1 and 64: checked in migration 0214.
);

/**
 * N962 (ADR 0245, v5 decision 10): the live switch as the live service last
 * saw it. When it goes from off to on, live runs started or resumed before
 * then stay held until the owner resumes them with his password.
 */
export const liveSwitch = pgTable('live_switch', {
  id: smallint('id').primaryKey().default(1),
  enabled: boolean('enabled').notNull(),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * N965 (ADR 0247): one run of the simulator test checklist (v5 section 6,
 * item 2) on a TradeStation SIM platform. The owner asks for it; the worker
 * runs it in the regular session with one-share orders on SIM accounts only,
 * ends flat, and stores what TradeStation did for each item.
 *
 * state: waiting, running, done (every item ran), failed (stopped early; the
 * message says why). results: [{ item, outcome, detail }].
 */
export const simChecklistRuns = pgTable(
  'sim_checklist_run',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    platformId: uuid('platform_id').notNull(),
    state: text('state').notNull().default('waiting'),
    results: jsonb('results').notNull().default([]),
    message: text('message'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'sim_checklist_run_platform_fk',
      columns: [t.platformId, t.userId],
      foreignColumns: [brokerConnections.id, brokerConnections.userId],
    }).onDelete('cascade'),
    uniqueIndex('sim_checklist_run_open_uq')
      .on(t.platformId)
      .where(sql`${t.state} in ('waiting', 'running')`),
    check('sim_checklist_run_state', sql`${t.state} in ('waiting', 'running', 'done', 'failed')`),
  ],
);
