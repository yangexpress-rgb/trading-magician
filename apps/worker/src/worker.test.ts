import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkerEnv, shiftedClock } from './env';
import { createHealthServer } from './health';
import { createLogger } from './logger';

describe('worker health endpoint', () => {
  const server = createHealthServer();
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('reports ok on /healthz and 404 elsewhere', async () => {
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const ok = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'ok', service: 'worker', jobs: 'none' });
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
  });
});

describe('worker env', () => {
  it('applies defaults', () => {
    expect(loadWorkerEnv({})).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      WORKER_HEALTH_PORT: 4001,
      BACKTEST_POLL_MS: 1000,
      BACKTEST_CONCURRENCY: 1,
      RUNTIME_POLL_MS: 1000,
      RUNTIME_PASS_EVERY_MS: 5000,
      FEED_CHECK_POLL_MS: 2000,
      FNG_FAKE: false,
      FNG_POLL: 'on',
      ALPACA_STREAM: 'on',
      MARKET_LISTS: 'on',
      CORPORATE_ACTIONS: 'on',
      INDEX_QUOTES: 'on',
      INDEX_ESTIMATES: 'on',
      VALUATION_EVERY_SEC: 300,
      HEARTBEAT_MS: 30_000,
      BILLING_FAKE: false,
      SEC_FAKE: false,
      CUSTOM_REST_FAKE: false,
      CORE_VOLUME_MB: 10000,
      RESEARCH_VOLUME_MB: 10000,
      CBOE_FAKE: false,
      ALPACA_FAKE: false,
      CBOE_OPTIONS_FAKE: false,
      OPTIONS_CHAIN_SOURCE: 'alpaca',
      OPTIONS_RECORDING: 'on',
      OPTIONS_HISTORY_DAYS: 400,
      EVENTS_RECORDING: 'on',
      EVENTS_FAKE: false,
      ML_SNAPSHOTS: 'on',
      RESEARCH_MODE: 'cloud',
      ML_SNAPSHOT_POLL_MS: 600000,
      GROUP_MEMBERSHIP_SYNC: 'on',
      PATTERN_SNAPSHOT_FROM: '2016-01-04',
      PATTERN_SNAPSHOT_GROUPS: 'sp500,ndx,dji,sp400,sp600',
      PATTERN_SNAPSHOT_POLL_MS: 300000,
      PRICE_RANGES: 'on',
      PRICE_RANGE_POLL_MS: 300000,
      EARNINGS_CALENDAR_PROVIDER: 'fmp',
      SHORT_INTEREST_ENABLED: 'on',
      SHORT_INTEREST_FAKE: false,
    });
  });

  it('takes Stripe test-mode keys only, and the billing stand-in outside production only', () => {
    expect(loadWorkerEnv({ STRIPE_SECRET_KEY: 'sk_test_abc123' }).STRIPE_SECRET_KEY).toBe(
      'sk_test_abc123',
    );
    expect(() => loadWorkerEnv({ STRIPE_SECRET_KEY: 'sk_live_abc123' })).toThrow();
    expect(() => loadWorkerEnv({ NODE_ENV: 'production', BILLING_FAKE: 'true' })).toThrow(
      /tests only/,
    );
    expect(() => loadWorkerEnv({ NODE_ENV: 'production', CUSTOM_REST_FAKE: 'true' })).toThrow(
      /tests only/,
    );
  });

  it('allows the fake Alpaca outside production only', () => {
    expect(loadWorkerEnv({ ALPACA_FAKE: 'true' }).ALPACA_FAKE).toBe(true);
    expect(() => loadWorkerEnv({ NODE_ENV: 'production', ALPACA_FAKE: 'true' })).toThrow(
      /tests only/,
    );
  });

  it('allows a shifted paper clock outside production only', () => {
    const start = '2026-10-06T14:31:00Z';
    expect(loadWorkerEnv({ PAPER_CLOCK_START: start }).PAPER_CLOCK_START).toBe(start);
    expect(() => loadWorkerEnv({ NODE_ENV: 'production', PAPER_CLOCK_START: start })).toThrow(
      /development and tests only/,
    );
    let real = 1_000_000;
    const clock = shiftedClock(start, () => real);
    expect(clock().toISOString()).toBe('2026-10-06T14:31:00.000Z');
    real += 90_000;
    expect(clock().toISOString()).toBe('2026-10-06T14:32:30.000Z');
  });
});

describe('worker logger', () => {
  it('redacts secret-looking fields', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, done) {
        lines.push(String(chunk));
        done();
      },
    });
    createLogger('info', { destination: sink }).info(
      {
        credentials: { token: 'abc123', apiKey: 'k-999' },
        headers: { authorization: 'Bearer x' },
        opened: { fields: { keyId: 'PK1', secretKey: 's-777' } },
      },
      'connecting',
    );
    const out = lines.join('');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('k-999');
    expect(out).not.toContain('Bearer x');
    expect(out).not.toContain('s-777');
    expect(out).toContain('[redacted]');
  });
});

describe('events env (ADR 0058)', () => {
  it('refuses the EDGAR events stand-in in production and takes the calendar kill switch', () => {
    expect(() => loadWorkerEnv({ NODE_ENV: 'production', EVENTS_FAKE: 'true' })).toThrow();
    expect(loadWorkerEnv({ EARNINGS_CALENDAR_PROVIDER: 'none' }).EARNINGS_CALENDAR_PROVIDER).toBe(
      'none',
    );
    expect(() => loadWorkerEnv({ EARNINGS_CALENDAR_PROVIDER: 'paid' })).toThrow();
  });
});

describe('pattern snapshot switch (O161)', () => {
  it('is on by default in Railway staging only; the variable wins', async () => {
    const { patternSnapshotsOn } = await import('./env');
    expect(patternSnapshotsOn({})).toBe(false);
    expect(patternSnapshotsOn({ RAILWAY_ENVIRONMENT_NAME: 'production' })).toBe(false);
    expect(patternSnapshotsOn({ RAILWAY_ENVIRONMENT_NAME: 'staging' })).toBe(true);
    expect(
      patternSnapshotsOn({ RAILWAY_ENVIRONMENT_NAME: 'staging', PATTERN_SNAPSHOT_ENABLED: 'off' }),
    ).toBe(false);
    expect(patternSnapshotsOn({ PATTERN_SNAPSHOT_ENABLED: 'on' })).toBe(true);
  });
});
