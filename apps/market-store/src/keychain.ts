import { execFile } from 'node:child_process';
import type { AlpacaCredentials } from '@tm/alpaca';

/**
 * The Alpaca key lives in the macOS Keychain only (ADR 0223: the owner types
 * it on the Studio himself). It is read with `security find-generic-password
 * -s <service> -w`, whose only argument is the service name; the secret comes
 * back on the child's stdout, is trimmed and held in memory. It is never
 * written to a file, an environment variable, a log or an argument.
 *
 * The owner stores it once (each command prompts without echo):
 *
 *   security add-generic-password -U -a "$USER" -s tm-market-store-alpaca-key-id -w
 *   security add-generic-password -U -a "$USER" -s tm-market-store-alpaca-secret -w
 */

export const KEY_ID_SERVICE = 'tm-market-store-alpaca-key-id';
export const SECRET_SERVICE = 'tm-market-store-alpaca-secret';

export class KeychainError extends Error {
  override name = 'KeychainError';
}

/**
 * Runs `security` and returns stdout; tests swap it out. `input` goes to its
 * stdin (`security -i` reads commands there, so a secret never sits in argv).
 */
export type SecurityRunner = (args: readonly string[], input?: string) => Promise<string>;

export const runSecurity: SecurityRunner = (args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/security', [...args], { timeout: 30_000 }, (error, stdout) => {
      // Never pass on stderr or the error text: keep the failure plain.
      if (error) reject(new KeychainError('not found'));
      else resolve(stdout);
    });
    // `security` may be done before its input is closed; the exit above says how it went.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input ?? '');
  });

async function readOne(service: string, run: SecurityRunner): Promise<string> {
  let out: string;
  try {
    out = await run(['find-generic-password', '-s', service, '-w']);
  } catch {
    throw new KeychainError(
      `The Keychain has no item "${service}". Store it with: security add-generic-password -U -a "$USER" -s ${service} -w`,
    );
  }
  const value = out.replace(/\r?\n$/, '').trim();
  if (!value) throw new KeychainError(`The Keychain item "${service}" is empty.`);
  return value;
}

export async function readAlpacaKey(
  run: SecurityRunner = runSecurity,
  platform: NodeJS.Platform = process.platform,
): Promise<AlpacaCredentials> {
  if (platform !== 'darwin' && run === runSecurity) {
    throw new KeychainError('The Alpaca key is read from the macOS Keychain; run this on the Mac.');
  }
  const keyId = await readOne(KEY_ID_SERVICE, run);
  const secretKey = await readOne(SECRET_SERVICE, run);
  const creds = { keyId, secretKey };
  // Whatever logs this object sees no key.
  Object.defineProperty(creds, 'toJSON', { value: () => ({ keyId: 'hidden' }), enumerable: false });
  return creds;
}

/**
 * The store's own Postgres superuser password (ADR 0223 addition A: the store
 * runs its own instance). `init` makes it and keeps it here; every command
 * reads it here. It is never printed, logged or written to a file (initdb
 * gets it through a 0600 file in a 0700 temporary folder, removed at once).
 */
export const PG_PASSWORD_SERVICE = 'tm-market-store-postgres';

function onMac(run: SecurityRunner, platform: NodeJS.Platform, what: string) {
  if (platform !== 'darwin' && run === runSecurity) {
    throw new KeychainError(`${what} is kept in the macOS Keychain; run this on the Mac.`);
  }
}

export async function readStorePgPassword(
  run: SecurityRunner = runSecurity,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  onMac(run, platform, "The store's database password");
  try {
    return await readOne(PG_PASSWORD_SERVICE, run);
  } catch {
    throw new KeychainError(
      `The Keychain has no item "${PG_PASSWORD_SERVICE}" (the store's database password). Run \`init\` first.`,
    );
  }
}

/** Whether the store's database password is in the Keychain (nothing is printed). */
export async function hasStorePgPassword(
  run: SecurityRunner = runSecurity,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    await readStorePgPassword(run, platform);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stores (or replaces) the password. It goes to `security -i` on stdin, never
 * on a command line, then is read back to make sure the Keychain holds it.
 * Only [0-9a-f] passwords are accepted, so nothing needs quoting.
 */
export async function writeStorePgPassword(
  password: string,
  account: string,
  run: SecurityRunner = runSecurity,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  onMac(run, platform, "The store's database password");
  if (!/^[0-9a-f]{32,}$/.test(password)) throw new KeychainError('Not a password init makes.');
  if (!/^[A-Za-z0-9._-]+$/.test(account)) throw new KeychainError('Unexpected account name.');
  try {
    await run(
      ['-i'],
      `add-generic-password -U -a ${account} -s ${PG_PASSWORD_SERVICE} -w ${password}\n`,
    );
  } catch {
    throw new KeychainError(`The Keychain refused the item "${PG_PASSWORD_SERVICE}".`);
  }
  const back = await readStorePgPassword(run, platform);
  if (back !== password) {
    throw new KeychainError(`The Keychain item "${PG_PASSWORD_SERVICE}" did not read back.`);
  }
}
