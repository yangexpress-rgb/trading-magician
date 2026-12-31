import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { createDb, openDeployHold, recordLiveSwitch } from '@tm/db';
import { isLiveService, liveTradingEnabled } from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import { AccountSyncGate } from './account-sync';
import { alpacaBrokerProvider, alpacaProvider } from './alpaca';
import { startBrokerCheckLoop, type BrokerCheckLoop } from './broker-checks';
import type { BrokerRegistry } from './brokers';
import { credentialPublicKeyPem, loadCredentialKey } from './credential-key';
import { loadWorkerEnv } from './env';
import { createHealthServer } from './health';
import { startHeartbeatLoop, type HeartbeatLoop } from './heartbeat';
import { createErrorReporter, createLogger } from './logger';
import { demoProvider, type ProviderRegistry } from './providers';
import { startRuntimeLoop, type RuntimeLoop } from './runtime';
import { tradeStationBrokerProvider, TradeStationSessions } from './tradestation';

/**
 * The live service (N958, ADR 0241): a small process beside the worker, on
 * the same database, that alone leases live runs and checks live platforms.
 * Everything else (research, discovery, paper, back tests) stays in the
 * worker and never waits for it.
 *
 * Live runs in their dry run send nothing: their orders go to the app's
 * simulator. A real live order also needs LIVE_TRADING_ENABLED, which only
 * this service is ever given, and only once the owner turns it on. Prices
 * come from Alpaca by REST: this service opens no Alpaca stream, so the
 * worker's stream is never displaced.
 */

const env = loadWorkerEnv();
if (!isLiveService()) {
  // A wrong start command must not turn the worker into a second live service, or this into a worker.
  throw new Error('live-main runs only with TM_SERVICE=live');
}
const reporter = createErrorReporter({
  dsn: env.SENTRY_DSN,
  service: 'live',
  environment: env.SENTRY_ENVIRONMENT ?? env.RAILWAY_ENVIRONMENT_NAME ?? env.NODE_ENV,
  release: env.RAILWAY_GIT_COMMIT_SHA,
});
const logger = createLogger(env.LOG_LEVEL, { reporter });
const crash = (kind: string, reason: unknown) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  logger.fatal({ err, kind }, 'live service crashed');
  void reporter.flush().finally(() => process.exit(1));
};
process.on('uncaughtException', (error) => crash('uncaught exception', error));
process.on('unhandledRejection', (reason) => crash('unhandled rejection', reason));

const databaseUrl = env.DATABASE_WORKER_URL;
if (!databaseUrl) throw new Error('The live service needs DATABASE_WORKER_URL');
const credentialKey = await loadCredentialKey(env);
if (!credentialKey) throw new Error('The live service needs the credential key');
// Its own small pool (v5): it never competes with the worker's connections.
const handle = createDb(databaseUrl, { max: 3 });
const closeDb = handle.close;
const db = handle.db;
const workerId = `live:${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

// Prices by REST only (no stream). The demo feed stays for tests' demo accounts.
const providers: ProviderRegistry = {
  demo: demoProvider(
    (clock) => createDemoLiveFeed({ now: clock }),
    (clock) => createDemoHistoryProvider({ now: clock }),
  ),
  alpaca: alpacaProvider({}),
};
const brokers: BrokerRegistry = {
  alpaca: alpacaBrokerProvider({}),
  // Its own share of the owner's TradeStation limits; the worker keeps the other half.
  tradestation: tradeStationBrokerProvider({ budgetShare: 0.5, db }),
};
const signIns = new TradeStationSessions({
  db,
  privateKey: credentialKey,
  publicKeyPem: credentialPublicKeyPem(credentialKey, env.CREDENTIALS_PRIVATE_KEY),
});

// N962 (ADR 0245): new code holds live orders until the simulator check and the owner's release.
const commit = env.RAILWAY_GIT_COMMIT_SHA;
if (commit) await openDeployHold(db, commit, new Date());
// N962: the switch as this start sees it; off to on holds the live runs until resumed.
await recordLiveSwitch(db, liveTradingEnabled(), new Date());

logger.info(
  { workerId, liveTrading: liveTradingEnabled(), commit },
  liveTradingEnabled()
    ? 'live service started: live switch ON, past-dry-run runs may send'
    : 'live service started: live switch off, dry runs only',
);

const runtimes: RuntimeLoop = startRuntimeLoop({
  db,
  workerId,
  mode: 'live',
  history: (clock) => createDemoHistoryProvider({ now: clock }),
  quotes: (clock) => createDemoLiveFeed({ now: clock }),
  providers,
  brokers,
  privateKey: credentialKey,
  signIns,
  logger,
  pollMs: env.RUNTIME_POLL_MS,
  passEveryMs: env.RUNTIME_PASS_EVERY_MS,
  accountSync: new AccountSyncGate(env.RUNTIME_PASS_EVERY_MS),
});
const brokerChecks: BrokerCheckLoop = startBrokerCheckLoop({
  db,
  brokers,
  privateKey: credentialKey,
  logger,
  signIns,
  environment: 'live',
  pollMs: env.FEED_CHECK_POLL_MS,
});
const heartbeat: HeartbeatLoop = startHeartbeatLoop({
  db,
  instance: workerId,
  logger,
  everyMs: env.HEARTBEAT_MS,
});

const server = createHealthServer('none');
server.listen(env.WORKER_HEALTH_PORT, () => {
  logger.info({ port: env.WORKER_HEALTH_PORT }, 'live service health endpoint listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logger.info({ signal }, 'live service shutting down');
    void (async () => {
      await Promise.all([runtimes.stop(), brokerChecks.stop(), heartbeat.stop()]);
      await Promise.all([closeDb(), reporter.flush()]);
      server.close(() => process.exit(0));
    })();
  });
}
