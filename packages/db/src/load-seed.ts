import { randomBytes } from 'node:crypto';

/**
 * Guards for scripts/load-seed.ts (load/README.md). The seed signs accounts up on whatever
 * APP_URL names, so it refuses anything but a local app unless asked, and it never uses a
 * password that is written in the repository.
 */

/**
 * The flag that lets the seed sign accounts up on a non-local app, such as staging. Its value
 * must be that app's host name (web-staging-737c.up.railway.app), so a flag left set in a shell
 * cannot carry over to another app.
 */
export const LOAD_SEED_ALLOW_REMOTE = 'LOAD_SEED_ALLOW_REMOTE';
/** Optional password for the seeded accounts; without it each run generates its own. */
export const LOAD_SEED_PASSWORD = 'LOAD_SEED_PASSWORD';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Whether the URL points at this machine or a local development name (.localhost, .test). */
export function isLocalAppUrl(appUrl: string): boolean {
  let host: string;
  try {
    host = new URL(appUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return LOCAL_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.test');
}

/**
 * Throws unless the app is local, or the flag names the app's host exactly. Production is
 * refused whatever the flag says.
 */
export function assertSeedTarget(appUrl: string, env: Record<string, string | undefined>): void {
  if (/\bprod/i.test(appUrl)) throw new Error('refusing to seed a production URL');
  if (isLocalAppUrl(appUrl)) return;
  const host = new URL(appUrl).hostname.toLowerCase();
  if ((env[LOAD_SEED_ALLOW_REMOTE] ?? '').trim().toLowerCase() === host) return;
  throw new Error(
    `refusing to sign accounts up on ${appUrl}: it is not a local app. ` +
      `Set ${LOAD_SEED_ALLOW_REMOTE}=${host} to seed it on purpose (staging only, never production).`,
  );
}

/**
 * The seeded accounts' password: LOAD_SEED_PASSWORD when set (at least 16 characters), else a
 * new random one for this run. It is kept only in load/users.json, which git ignores.
 */
export function seedPassword(env: Record<string, string | undefined>): string {
  const given = env[LOAD_SEED_PASSWORD];
  if (given !== undefined && given !== '') {
    if (given.length < 16) throw new Error(`${LOAD_SEED_PASSWORD} must be at least 16 characters`);
    return given;
  }
  return `load-${randomBytes(18).toString('base64url')}`;
}

/** What the seed prints at the end: which accounts it made and how to take them away again. */
export function removalInstructions(stamp: string, count: number): string {
  const pattern = `load-${stamp}-%@example.test`;
  return [
    '',
    `To remove the ${count} accounts this run made (emails load-${stamp}-N@example.test,`,
    `invite note "load test ${stamp}"):`,
    '  1. Admin › Users: Lock each one (ends its sessions and refuses sign-in at once).',
    `  2. Admin › Invite codes: revoke any unused code noted "load test ${stamp}".`,
    '  3. With the same owner DATABASE_URL, delete them; their strategies, back tests, runs',
    '     and paper accounts go with them (the audit log keeps its entries):',
    `       psql "$DATABASE_URL" -c "delete from \\"user\\" where email like '${pattern}'"`,
    '  4. Delete load/users.json, which holds their password.',
    '',
  ].join('\n');
}
