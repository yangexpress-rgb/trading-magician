import { encodeWorkPackage, needsOptionsHistory, studioMaxBars } from '@tm/backtest';
import {
  claimStudioBacktestRun,
  failRun,
  finishCanceled,
  isShortRun,
  loadRunWork,
  recordRunner,
  recordStudioStore,
  releaseRun,
  renewLease,
  STUDIO_OPTIONS,
  STUDIO_LEASE_SECONDS,
  STUDIO_MAX_ATTEMPTS,
  STUDIO_RUNNER_NAME,
  studioWorkerId,
  withTenant,
  type BacktestClaimAnswer,
  type Database,
  type FetchRequest,
} from '@tm/db';
import type { Logger } from 'pino';
import { buildWorkPackage, type WorkPackageCore } from './backtest-package';
import { userMessage } from './backtests';

/**
 * The Mac Studio's back tests (N817, ADR 0223): its companion asks through the fetch queue
 * (kind `backtest_claim`), and this answers with the next run waiting for the Studio and the
 * run's work package, built from Core by the same `buildWorkPackage` the worker's own loop
 * uses. The Studio then loads the bars from its market store and runs the package through
 * the same `runWorkPackage`. Nothing here runs a back test, and Railway's own claim is
 * unchanged: `claim_backtest_run` itself refuses while the setting is the Studio.
 */

export interface StudioClaimDeps {
  db: Database;
  resolveUniverse?: WorkPackageCore['resolveUniverse'];
  fundamentals?: WorkPackageCore['fundamentals'];
  maxBars?: number;
  logger?: Pick<Logger, 'info' | 'warn'>;
}

/** Runs looked at in one ask: ended for a data problem or handed back for options legs. */
const MAX_LOOKS = 5;
/** How often a long package build (hundreds of members' filings) renews the lease. */
const RENEW_EVERY_MS = 60_000;

export async function claimForStudio(
  deps: StudioClaimDeps,
  connectionId: string,
  request: FetchRequest<'backtest_claim'>,
): Promise<BacktestClaimAnswer> {
  const worker = studioWorkerId(connectionId);
  const skipped: BacktestClaimAnswer['skipped'] = [];
  for (let look = 0; look < MAX_LOOKS; look++) {
    const claim = await claimStudioBacktestRun(deps.db, connectionId, {
      leaseSeconds: STUDIO_LEASE_SECONDS,
      maxAttempts: STUDIO_MAX_ATTEMPTS,
      shortOnly: request.shortOnly ?? false,
    });
    if (!claim) return { run: null, skipped };
    const { runId, userId } = claim;
    const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
      withTenant(deps.db, { userId }, fn);
    try {
      const work = await inTenant((tx) => loadRunWork(tx, runId, worker));
      if (!work) continue;
      if (work.cancelRequested) {
        await inTenant((tx) => finishCanceled(tx, runId, worker));
        continue;
      }
      // While options runs are Railway's (`STUDIO_OPTIONS` false), the Studio takes one only when it
      // is pinned there (N846); one that reaches it otherwise goes back to the queue marked for
      // Railway's worker (N836).
      const options = needsOptionsHistory({
        definition: work.definition,
        ...(work.machine ? { machine: work.machine } : {}),
      });
      if (!STUDIO_OPTIONS && work.pinnedRunner !== 'studio' && options) {
        await inTenant((tx) => releaseRun(tx, runId, worker, { optionsLegs: true }));
        skipped.push({ runId, outcome: 'options_wait' });
        continue;
      }
      // N947: near the afternoon outlook runs the Studio takes short back tests only; a longer
      // one goes back to the queue marked, for its next claim without `shortOnly`.
      if (request.shortOnly && !isShortRun({ ...work, options })) {
        await inTenant((tx) => releaseRun(tx, runId, worker, { long: true }));
        skipped.push({ runId, outcome: 'long_wait' });
        continue;
      }
      await inTenant(async (tx) => {
        await recordRunner(tx, runId, worker, {
          name: STUDIO_RUNNER_NAME,
          commit: request.commit,
          runnerCommit: request.runnerCommit ?? null,
        });
        await recordStudioStore(tx, runId, worker, request.store);
      });
      let renewed = Date.now();
      const keep = async () => {
        if (Date.now() - renewed < RENEW_EVERY_MS) return;
        renewed = Date.now();
        await inTenant((tx) => renewLease(tx, runId, worker, STUDIO_LEASE_SECONDS));
      };
      const pkg = await buildWorkPackage(
        {
          db: deps.db,
          userId,
          inTenant,
          ...(deps.resolveUniverse ? { resolveUniverse: deps.resolveUniverse } : {}),
          ...(deps.fundamentals ? { fundamentals: deps.fundamentals } : {}),
          // N1003: an hourly workload may hold STUDIO_HOURLY_MAX_BARS here; Railway keeps its own.
          maxBars: deps.maxBars ?? studioMaxBars,
          stage: () => () => undefined,
          onProgress: keep,
        },
        runId,
        work,
      );
      // The lease starts again from the hand-over, so the Studio gets all of it.
      const lease = await inTenant((tx) => renewLease(tx, runId, worker, STUDIO_LEASE_SECONDS));
      if (!lease) continue;
      deps.logger?.info({ runId, ranOn: STUDIO_RUNNER_NAME }, 'back test handed to the Mac Studio');
      return {
        run: { runId, leaseSeconds: STUDIO_LEASE_SECONDS, package: encodeWorkPackage(pkg) },
        skipped,
      };
    } catch (error) {
      // A problem found before the bars (an unresolvable group, too many bars) ends the run
      // with the same words the worker's own loop stores.
      deps.logger?.warn(
        { runId, err: { name: (error as Error).name, message: (error as Error).message } },
        'back test for the Mac Studio failed before its bars',
      );
      const failed = await inTenant((tx) => failRun(tx, runId, worker, userMessage(error)));
      if (failed) skipped.push({ runId, outcome: 'failed' });
    }
  }
  return { run: null, skipped };
}
