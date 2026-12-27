import {
  adminAlpacaFeeds,
  openCredential,
  withTenant,
  type CredentialKey,
  type Database,
} from '@tm/db';
import { setupRuns } from '../setup-runs';

/**
 * The Alpaca key behind the options recording (ADR 0047, fallback ADR 0050):
 * closes, the history rebuild and seed lookups. The worker's own
 * `OPTIONS_ALPACA_KEY_ID` / `OPTIONS_ALPACA_SECRET_KEY` win; without them it
 * uses the oldest platform admin's active Alpaca paper feed, so a one-person
 * install needs no second copy of the key. Looked up again every minute
 * (N826, `startAppKeyReload`): a replaced feed key takes effect without a
 * restart. The key stays in memory only.
 */
export interface OptionsAlpacaKey {
  keyId: string;
  secretKey: string;
  source: 'env' | 'admin_feed';
}

export async function resolveOptionsAlpacaKey(options: {
  db: Database;
  env: { keyId?: string | undefined; secretKey?: string | undefined };
  privateKey: CredentialKey | undefined;
  logger: { warn: (obj: object, msg: string) => void };
}): Promise<OptionsAlpacaKey | undefined> {
  const { keyId, secretKey } = options.env;
  if (keyId && secretKey) return { keyId, secretKey, source: 'env' };
  if (!options.privateKey) return undefined;
  let feeds: Awaited<ReturnType<typeof adminAlpacaFeeds>>;
  try {
    feeds = await adminAlpacaFeeds(options.db);
  } catch (e) {
    options.logger.warn({ err: { name: (e as Error).name } }, 'admin Alpaca feeds unreadable');
    return undefined;
  }
  for (const feed of feeds) {
    try {
      const opened = await withTenant(options.db, { userId: feed.userId }, (tx) =>
        openCredential(tx, {
          userId: feed.userId,
          id: feed.credentialId,
          privateKey: options.privateKey,
        }),
      );
      const id = opened.fields.keyId;
      const secret = opened.fields.secretKey;
      if (opened.provider === 'alpaca' && id && secret)
        return { keyId: id, secretKey: secret, source: 'admin_feed' };
    } catch (e) {
      options.logger.warn(
        { feedId: feed.feedId, err: { name: (e as Error).name } },
        "an admin's Alpaca feed key could not be opened",
      );
    }
  }
  return undefined;
}

/**
 * N826: the app key, looked up again every minute. When the stored key it came from is
 * replaced (a key regenerated at Alpaca and saved in the app), every client built on
 * `current()` uses the new one from its next request: no restart. Only the last four
 * characters are logged.
 */
export interface AppKeyHolder {
  current(): { keyId: string; secretKey: string };
  stop(): void;
  /** Tests: one look now. */
  check(): Promise<boolean>;
}

export function startAppKeyReload(options: {
  initial: OptionsAlpacaKey;
  resolve: () => Promise<OptionsAlpacaKey | undefined>;
  logger: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
  everyMs?: number;
}): AppKeyHolder {
  let key = options.initial;
  let running = false;
  const check = async (): Promise<boolean> => {
    if (running) return false;
    running = true;
    try {
      const next = await options.resolve();
      // No key found this time (the store unreadable, the feed removed): keep the one in use.
      if (!next || (next.keyId === key.keyId && next.secretKey === key.secretKey)) return false;
      options.logger.info(
        { from: key.keyId.slice(-4), to: next.keyId.slice(-4), source: next.source },
        'app Alpaca key changed; using the new one',
      );
      key = next;
      return true;
    } catch (e) {
      options.logger.warn({ err: { name: (e as Error).name } }, 'app Alpaca key not looked up');
      return false;
    } finally {
      running = false;
    }
  };
  const timer = setInterval(
    () => void setupRuns.time('railway.key-reload', check),
    options.everyMs ?? 60_000,
  );

  timer.unref?.();
  return {
    current: () => ({ keyId: key.keyId, secretKey: key.secretKey }),
    stop: () => clearInterval(timer),
    check,
  };
}
