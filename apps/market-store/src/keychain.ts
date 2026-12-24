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

/** Runs `security` and returns stdout; tests swap it out. */
export type SecurityRunner = (args: readonly string[]) => Promise<string>;

export const runSecurity: SecurityRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile('/usr/bin/security', [...args], { timeout: 30_000 }, (error, stdout) => {
      // Never pass on stderr or the error text: keep the failure plain.
      if (error) reject(new KeychainError('not found'));
      else resolve(stdout);
    });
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
