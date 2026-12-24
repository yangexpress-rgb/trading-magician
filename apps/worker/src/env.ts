import { logLevel, nodeEnv, parseEnv, pemKey } from '@tm/config';
import { z } from 'zod';

/** A blank value means unset, so a switched-off setting can be left empty. */
const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema);

const pgUrl = z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL');

export function loadWorkerEnv(source: Record<string, string | undefined> = process.env) {
  const env = parseEnv(
    {
      NODE_ENV: nodeEnv,
      LOG_LEVEL: logLevel,
      WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4001),
      /**
       * The worker's login: tm_app plus tm_secrets, so it can read sealed
       * credentials (ADR 0015). Falls back to DATABASE_APP_URL, in which case
       * strategies using a stored credential cannot connect.
       */
      DATABASE_WORKER_URL: pgUrl.optional(),
      /** The tm_app login. Without either URL the worker serves health checks only. */
      DATABASE_APP_URL: pgUrl.optional(),
      /**
       * The Research Store (ADR 0115): the worker's login on the research
       * database. Unset, research data stays in the Core database.
       */
      RESEARCH_DATABASE_WORKER_URL: pgUrl.optional(),
      /** Volume sizes in MB for the 80% storage alert (A3); 0 turns that check off. */
      CORE_VOLUME_MB: z.coerce.number().int().min(0).default(10_000),
      RESEARCH_VOLUME_MB: z.coerce.number().int().min(0).default(10_000),
      /**
       * DEVELOPMENT ONLY: opens sealed provider credentials with a private key
       * held in the environment. Refused on Railway; staging and production use
       * CREDENTIALS_KMS_KEY_ID instead (ADR 0035).
       */
      CREDENTIALS_PRIVATE_KEY: pemKey('PRIVATE KEY').optional(),
      /**
       * The AWS KMS key (ARN) whose private half unwraps sealed credentials
       * (ADR 0035). The key never leaves KMS; the worker's AWS credentials need
       * only kms:Decrypt and kms:GetPublicKey on this one key.
       */
      CREDENTIALS_KMS_KEY_ID: z
        .string()
        .regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/, 'must be a KMS key ARN')
        .optional(),
      AWS_REGION: z.string().max(40).optional(),
      BACKTEST_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
      /**
       * Back tests run side by side (N711, ADR 0197). 1 on Railway and under
       * the production profile; the local install may raise it, within the
       * heap (`backtestSlots`).
       */
      BACKTEST_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
      /** How often running paper strategies are claimed and stepped. */
      RUNTIME_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
      /** Least time between two passes over one paper runtime (ADR 0087). */
      RUNTIME_PASS_EVERY_MS: z.coerce.number().int().min(0).max(60_000).default(5000),
      /** How often due data-feed checks are looked for. */
      FEED_CHECK_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(2000),
      /** How often each trading account is valued (ADR 0020). */
      VALUATION_EVERY_SEC: z.coerce.number().int().min(10).max(3600).default(300),
      /**
       * Development and tests only: the paper runtimes' clock starts at this
       * instant and then runs in real time, so the simulated market can be open
       * whenever a test runs. Never set in production.
       */
      PAPER_CLOCK_START: z.iso.datetime({ offset: true }).optional(),
      /**
       * Stripe, test mode only (ADR 0023): with it the worker re-reads each
       * subscription hourly in case a webhook was missed.
       */
      STRIPE_SECRET_KEY: z
        .string()
        .regex(/^(sk|rk)_test_[A-Za-z0-9]+$/, 'must be a Stripe test-mode key')
        .optional(),
      /** Sends worker errors to Sentry (ADR 0025). Optional. */
      SENTRY_DSN: z.string().url().optional(),
      /** Names the environment in error reports; Railway sets RAILWAY_ENVIRONMENT_NAME. */
      SENTRY_ENVIRONMENT: z.string().max(40).optional(),
      RAILWAY_ENVIRONMENT_NAME: z.string().max(40).optional(),
      RAILWAY_GIT_COMMIT_SHA: z.string().max(64).optional(),
      /**
       * N812: this worker's name on every back test it runs ("ran on"), such as "Railway
       * staging worker". Set it explicitly; without it the worker names itself from Railway's
       * service and environment, or "Unnamed worker", and logs a warning. Never the hostname:
       * in Docker that is a container id, and on Railway it changes with each deploy.
       */
      RUNNER_NAME: blankAsUnset(z.string().trim().min(1).max(100).optional()),
      RAILWAY_SERVICE_NAME: z.string().max(100).optional(),
      /** How often the worker marks itself alive for the system health check. */
      HEARTBEAT_MS: z.coerce.number().int().min(1000).max(60_000).default(30_000),
      /** Tests only: plans' prices are the billing stand-in's made-up ones (ADR 0023). */
      BILLING_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** Tests only: SEC EDGAR calls go to an in-process fake with made-up companies. */
      SEC_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** Tests only: custom REST feeds reach an in-process fake JSON API (ADR 0041). */
      CUSTOM_REST_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** CBOE's index history folder (v1.2 item 5); the public CDN when unset. */
      CBOE_HISTORY_URL: z.string().url().startsWith('https://').optional(),
      /** FRED's CSV download, the VIX fallback (VIXCLS); FRED's own when unset. */
      FRED_CSV_URL: z.string().url().startsWith('https://').optional(),
      /** CBOE's delayed options quotes folder (ADR 0047); the public CDN when unset. */
      CBOE_OPTIONS_URL: z.string().url().startsWith('https://').optional(),
      /** Tests only: CBOE's options files come from an in-process fake (ADR 0047). */
      CBOE_OPTIONS_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** Records option chains daily (ADR 0047); 'off' stops the recording and rebuild. */
      OPTIONS_RECORDING: z.enum(['on', 'off']).default('on'),
      /**
       * Where option chains come from (ADR 0134): Alpaca's free indicative
       * feed through the app's key, or CBOE's delayed file (blocked since
       * 2026-11-20; kept for tests and in case CBOE reopens).
       */
      OPTIONS_CHAIN_SOURCE: z.enum(['alpaca', 'cboe']).default('alpaca'),
      /** Days of options history kept (brief §3.5). */
      OPTIONS_HISTORY_DAYS: z.coerce.number().int().min(5).max(3650).default(400),
      /**
       * The app's own Alpaca paper key for options data (ADR 0047): the
       * underlying's daily close and the history rebuild from option bars. The
       * recording is shared by every tenant, so it can't use anyone's own key.
       */
      /**
       * The undefined-risk brief's broker test (P0b, N561, ADR 0154): the options
       * paper account to try one naked SPY call on, and the only day it may go.
       * Unset after the test.
       */
      UNCOVERED_PROBE_ACCOUNT: blankAsUnset(z.uuid().optional()),
      UNCOVERED_PROBE_DATE: blankAsUnset(
        z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      ),
      OPTIONS_ALPACA_KEY_ID: z.string().min(8).max(100).optional(),
      OPTIONS_ALPACA_SECRET_KEY: z.string().min(8).max(200).optional(),
      /**
       * Earnings, deals and rates (free data feeds brief v1, ADR 0058): 'off'
       * stops the EDGAR scans, the deal tracker, the calendar fetch and the rebuild.
       */
      EVENTS_RECORDING: z.enum(['on', 'off']).default('on'),
      /**
       * ML feature snapshots and realised labels (ML brief v1 §5, ADR 0086):
       * 'off' stops the job. Training is the separate trainer service's, behind
       * its own ML_TRAINER_ENABLED switch.
       */
      ML_SNAPSHOTS: z.enum(['on', 'off']).default('on'),
      /**
       * Where research runs (ADR 0121, S2 step 4): 'companion' hands the ML
       * feature snapshots and the pattern factor store to the research
       * producer's Local Companion, so the worker stops writing them, and puts
       * pattern scans a companion left running two days back in the queue.
       * 'cloud' (the default) is as before. Set with the web app's and the
       * trainer's switch of the same name.
       */
      RESEARCH_MODE: z.enum(['cloud', 'companion']).default('cloud'),
      /** How often the ML snapshot job looks for dates to do; each pass does one chunk. */
      ML_SNAPSHOT_POLL_MS: z.coerce.number().int().min(1000).default(600_000),
      /**
       * Pattern discovery's factor snapshots (pattern brief §3, ADR 0091): the
       * kill switch. Unset, it is on in the Railway staging environment only
       * (so the backfill and its coverage report can run there) and off
       * everywhere else, production included.
       */
      PATTERN_SNAPSHOT_ENABLED: z.enum(['on', 'off']).optional(),
      /** The first day a factor backfill snapshots; coverage starts where the feeds' data does. */
      PATTERN_SNAPSHOT_FROM: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .default('2016-01-04'),
      /**
       * Point-in-time S&P 500 membership (N324, ADR 0112): store the imported
       * history when the worker starts and daily. 'off' leaves the table as it is.
       */
      GROUP_MEMBERSHIP_SYNC: z.enum(['on', 'off']).default('on'),
      /** The stock groups whose members are snapshotted (comma-separated), plus the options universe. */
      PATTERN_SNAPSHOT_GROUPS: z.string().max(200).default('sp500,ndx,dji,sp400,sp600'),
      PATTERN_SNAPSHOT_POLL_MS: z.coerce.number().int().min(1000).default(300_000),
      /**
       * Stored 52-week lows and highs (N290, ADR 0099): 'off' stops the job
       * that works them out after each close for every registered US stock and ETF.
       */
      PRICE_RANGES: z.enum(['on', 'off']).default('on'),
      PRICE_RANGE_POLL_MS: z.coerce.number().int().min(1000).default(300_000),
      /**
       * The contact the SEC asks automated clients to name, for the global
       * EDGAR scans. Without it the worker uses the oldest platform admin's SEC
       * EDGAR feed contact; with neither, the scans wait.
       */
      SEC_CONTACT_EMAIL: z.string().email().max(254).optional(),
      /**
       * The earnings calendar's kill switch (brief §9): which free-tier vendor
       * the forward calendar comes from, or 'none' for EDGAR-only mode.
       */
      EARNINGS_CALENDAR_PROVIDER: z.enum(['fmp', 'finnhub', 'none']).default('fmp'),
      /** Free-tier calendar keys; without them the admin's calendar feed key, else EDGAR-only. */
      FMP_API_KEY: z.string().min(8).max(200).optional(),
      FINNHUB_API_KEY: z.string().min(8).max(200).optional(),
      /**
       * FINRA short interest (data inputs part 2, item B, N323): the kill switch,
       * on by default; without FINRA_CLIENT_ID and FINRA_CLIENT_SECRET the job
       * logs "not configured" once and does nothing.
       */
      SHORT_INTEREST_ENABLED: z.enum(['on', 'off']).default('on'),
      /**
       * FINRA API client credentials (scope data.public.read). Any text is
       * accepted here so a bad value never stops the worker's boot; FINRA
       * refusing it is logged by the job instead.
       */
      FINRA_CLIENT_ID: z.string().max(500).optional(),
      FINRA_CLIENT_SECRET: z.string().max(500).optional(),
      /** FINRA's API and token endpoint; FINRA's own when unset. */
      FINRA_API_URL: z.string().url().startsWith('https://').optional(),
      FINRA_TOKEN_URL: z.string().url().startsWith('https://').optional(),
      /** Tests only: FINRA's API comes from an in-process fake. */
      SHORT_INTEREST_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /**
       * Alpaca's live stock stream for keys on a paid data plan (N660, ADR
       * 0179): the kill switch, on by default. Off keeps every price on REST.
       */
      ALPACA_STREAM: z.enum(['on', 'off']).default('on'),
      /** Alpaca's most-active and movers lists (N665, ADR 0181): the kill switch, on by default. */
      MARKET_LISTS: z.enum(['on', 'off']).default('on'),
      /** Corporate actions on held symbols (N662, ADR 0181): the kill switch, on by default. */
      CORPORATE_ACTIONS: z.enum(['on', 'off']).default('on'),
      /**
       * The indices strip's Cboe delayed quotes (ADR 0146): the kill switch, on
       * by default. Off stops every quote request; daily figures still show.
       */
      INDEX_QUOTES: z.enum(['on', 'off']).default('on'),
      /** Live SPX/NDX estimates from SPY/QQQ on the app's Alpaca key (N687): `off` sends no request. */
      INDEX_ESTIMATES: z.enum(['on', 'off']).default('on'),
      /** Cboe's delayed-quote folder; Cboe's own when unset. */
      INDEX_QUOTE_URL: z.string().url().startsWith('https://').optional(),
      /** Tests only: runs the Fear & Greed job against an in-process fake; CNN itself is never read. */
      FNG_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** Tests only: EDGAR's filings and the calendar vendors come from an in-process fake. */
      EVENTS_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** Tests only: CBOE's index history comes from an in-process fake (v1.2 item 5). */
      CBOE_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
      /** Tests only: Alpaca calls go to an in-process fake with made-up symbols. */
      ALPACA_FAKE: z
        .enum(['true', 'false'])
        .default('false')
        .transform((v) => v === 'true'),
    },
    source,
  );
  if (env.CREDENTIALS_PRIVATE_KEY && env.CREDENTIALS_KMS_KEY_ID) {
    throw new Error('Set CREDENTIALS_KMS_KEY_ID or CREDENTIALS_PRIVATE_KEY, not both');
  }
  if (env.CREDENTIALS_PRIVATE_KEY && env.RAILWAY_ENVIRONMENT_NAME) {
    throw new Error(
      'CREDENTIALS_PRIVATE_KEY is for local development only; deployments use CREDENTIALS_KMS_KEY_ID (ADR 0035)',
    );
  }
  if (env.NODE_ENV === 'production' && env.PAPER_CLOCK_START && !source.E2E_TEST) {
    throw new Error('PAPER_CLOCK_START is for development and tests only');
  }
  if (env.NODE_ENV === 'production' && env.BILLING_FAKE && !source.E2E_TEST) {
    throw new Error('BILLING_FAKE is for tests only');
  }
  if (env.NODE_ENV === 'production' && env.ALPACA_FAKE && !source.E2E_TEST) {
    throw new Error('ALPACA_FAKE is for tests only');
  }
  if (env.NODE_ENV === 'production' && env.CUSTOM_REST_FAKE && !source.E2E_TEST) {
    throw new Error('CUSTOM_REST_FAKE is for tests only');
  }
  if (env.NODE_ENV === 'production' && env.CBOE_OPTIONS_FAKE && !source.E2E_TEST) {
    throw new Error('CBOE_OPTIONS_FAKE is for tests only');
  }
  if (!env.OPTIONS_ALPACA_KEY_ID !== !env.OPTIONS_ALPACA_SECRET_KEY) {
    throw new Error('Set both OPTIONS_ALPACA_KEY_ID and OPTIONS_ALPACA_SECRET_KEY, or neither');
  }
  if (env.NODE_ENV === 'production' && env.CBOE_FAKE && !source.E2E_TEST) {
    throw new Error('CBOE_FAKE is for tests only');
  }
  if (env.NODE_ENV === 'production' && env.EVENTS_FAKE && !source.E2E_TEST) {
    throw new Error('EVENTS_FAKE is for tests only');
  }
  if (env.NODE_ENV === 'production' && env.SHORT_INTEREST_FAKE && !source.E2E_TEST) {
    throw new Error('SHORT_INTEREST_FAKE is for tests only');
  }
  if (env.NODE_ENV === 'production' && env.SEC_FAKE && !source.E2E_TEST) {
    throw new Error('SEC_FAKE is for tests only');
  }
  return env;
}

/**
 * Whether the FINRA short interest job runs (N323): 'off' by the kill switch,
 * 'not_configured' without both credentials (the job then does nothing), else 'on'.
 */
export function shortInterestMode(env: {
  SHORT_INTEREST_ENABLED: 'on' | 'off';
  FINRA_CLIENT_ID?: string | undefined;
  FINRA_CLIENT_SECRET?: string | undefined;
  SHORT_INTEREST_FAKE?: boolean;
}): 'off' | 'not_configured' | 'on' {
  if (env.SHORT_INTEREST_ENABLED === 'off') return 'off';
  if (env.SHORT_INTEREST_FAKE) return 'on';
  return env.FINRA_CLIENT_ID?.trim() && env.FINRA_CLIENT_SECRET?.trim() ? 'on' : 'not_configured';
}

/** Whether the pattern snapshot job runs: the switch, or by default only on Railway staging. */
export function patternSnapshotsOn(env: {
  PATTERN_SNAPSHOT_ENABLED?: 'on' | 'off' | undefined;
  RAILWAY_ENVIRONMENT_NAME?: string | undefined;
}): boolean {
  if (env.PATTERN_SNAPSHOT_ENABLED) return env.PATTERN_SNAPSHOT_ENABLED === 'on';
  return env.RAILWAY_ENVIRONMENT_NAME === 'staging';
}

/** A clock that starts at `start` and advances with real time. */
export function shiftedClock(start: string, real: () => number = Date.now): () => Date {
  const offset = new Date(start).getTime() - real();
  return () => new Date(real() + offset);
}
