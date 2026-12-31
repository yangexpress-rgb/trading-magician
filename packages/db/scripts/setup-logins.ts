/**
 * Local development only: creates login users for the tm_app and tm_auth group
 * roles, and the worker's login (tm_app plus tm_secrets, ADR 0015). In deployed environments these are provisioned by infrastructure with
 * secrets from the secret manager.
 *
 * The live service's own login (ADR 0241), tm_live_login with the worker's
 * grants, is made only where DB_LIVE_LOGIN_PASSWORD is set, so it can be
 * shut out on its own without touching the worker.
 */
import { parseEnv } from '@tm/config';
import postgres from 'postgres';
import { z } from 'zod';

const env = parseEnv({
  DATABASE_URL: z.string().min(1),
  DB_APP_LOGIN_PASSWORD: z.string().min(12),
  DB_AUTH_LOGIN_PASSWORD: z.string().min(12),
  DB_WORKER_LOGIN_PASSWORD: z.string().min(12),
  // Blank (a shared variable not added yet) counts as unset.
  DB_LIVE_LOGIN_PASSWORD: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(12).optional(),
  ),
});

// The same logins on the Research Store (ADR 0115), when it has its own database.
// The Research Store has no auth tables, so no tm_auth login there.
await setupLogins(env.DATABASE_URL, true);
if (process.env.RESEARCH_DATABASE_URL) await setupLogins(process.env.RESEARCH_DATABASE_URL, false);

async function setupLogins(url: string, withAuth: boolean) {
  const sql = postgres(url, { max: 1 });
  try {
    const logins: (readonly [string, string, string])[] = [
      ['tm_app_login', 'tm_app', env.DB_APP_LOGIN_PASSWORD],
      ['tm_auth_login', 'tm_auth', env.DB_AUTH_LOGIN_PASSWORD],
      ['tm_worker_login', 'tm_app, tm_secrets', env.DB_WORKER_LOGIN_PASSWORD],
    ];
    // Core only: the live service never reads the Research Store.
    if (withAuth && env.DB_LIVE_LOGIN_PASSWORD) {
      logins.push(['tm_live_login', 'tm_app, tm_secrets', env.DB_LIVE_LOGIN_PASSWORD]);
    }
    for (const [login, role, password] of logins) {
      if (!withAuth && role === 'tm_auth') continue;
      const [exists] = await sql`select 1 from pg_roles where rolname = ${login}`;
      const verb = exists ? 'ALTER' : 'CREATE';
      const [row] = await sql<{ stmt: string }[]>`
      select format('%s ROLE %I LOGIN PASSWORD %L', ${verb}::text, ${login}::text, ${password}::text) as stmt`;
      if (!row) throw new Error('could not build role statement');
      await sql.unsafe(row.stmt);
      await sql.unsafe(`GRANT ${role} TO ${login}`);
      process.stdout.write(
        `${verb === 'CREATE' ? 'Created' : 'Updated'} ${login} (member of ${role}).\n`,
      );
    }
  } finally {
    await sql.end();
  }
}
