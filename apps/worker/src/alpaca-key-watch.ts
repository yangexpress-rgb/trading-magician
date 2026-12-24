import type { KeyTraffic } from '@tm/alpaca';
import { checkAlpacaKeys, type Database } from '@tm/db';
import type { Logger } from 'pino';

/**
 * The refused-key alert (N826): each minute's per-key counts from the traffic log are judged
 * by the admin's "Alpaca key refused" rule. A key that was refused and then sees no requests
 * (replaced in the app) is judged once more with nothing refused, so its incident closes.
 */
export interface AlpacaKeyWatch {
  /** Called by the traffic log with each minute's counts. */
  minute(keys: readonly KeyTraffic[]): void;
  /** Tests and shutdown: the judging in flight. */
  settle(): Promise<void>;
}

export function startAlpacaKeyWatch(options: {
  core: Database;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** The app key's last four characters now, for the label. */
  appKey?: (() => string | undefined) | undefined;
  now?: () => Date;
}): AlpacaKeyWatch {
  const refusedBefore = new Set<string>();
  let running: Promise<void> = Promise.resolve();
  const judge = async (keys: readonly KeyTraffic[]) => {
    const seen = new Set(keys.map((k) => k.key));
    const minute = [
      ...keys.map((k) => ({
        key: k.key,
        requests: k.requests,
        refused: k.refused ?? 0,
        routes: k.routes,
      })),
      // A refused key that went quiet: judged once with nothing refused.
      ...[...refusedBefore]
        .filter((k) => !seen.has(k))
        .map((key) => ({ key, requests: 0, refused: 0, routes: [] })),
    ];
    for (const k of minute) {
      if (k.refused > 0) refusedBefore.add(k.key);
      else refusedBefore.delete(k.key);
    }
    try {
      const judged = await checkAlpacaKeys(
        options.core,
        minute,
        (options.now ?? (() => new Date()))(),
        { appKey: options.appKey?.() },
      );
      for (const j of judged)
        if (j.band && j.band !== 'none')
          options.logger.warn({ key: j.key, band: j.band }, 'Alpaca is refusing a key');
    } catch (err) {
      options.logger.error({ err }, 'Alpaca key watch failed');
    }
  };
  return {
    minute(keys) {
      running = running.then(() => judge(keys));
    },
    settle: () => running,
  };
}
