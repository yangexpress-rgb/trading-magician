import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDb, type DbHandle } from '../src/client';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate';
import { RESEARCH_MIGRATIONS_FOLDER, runResearchMigrations } from '../src/research-migrate';
import { seedReferenceData } from '../src/seed';

// The tests run on the invented demo instruments and demo feed (ADR 0039).
process.env.DEMO_DATA ??= 'on';

/**
 * Creates a throwaway database with migrations and seed applied, plus login
 * users for the tm_app and tm_auth roles, so tests exercise the real grants and
 * row-level security policies rather than the superuser's view.
 *
 * Requires TEST_DATABASE_URL: a connection with rights to create databases and roles.
 */
export interface TestDatabase {
  owner: DbHandle;
  app: DbHandle;
  auth: DbHandle;
  /** The worker's login: tm_app plus tm_secrets, which may read sealed credentials. */
  worker: DbHandle;
  ownerSql: postgres.Sql;
  appSql: postgres.Sql;
  /** Connection string for the tenant-scoped login. */
  appUrl: string;
  /** The Research Store's own database, when asked for (ADR 0115). */
  research?: ResearchTestDatabase;
  drop: () => Promise<void>;
}

export interface ResearchTestDatabase {
  owner: DbHandle;
  app: DbHandle;
  worker: DbHandle;
  ownerSql: postgres.Sql;
  /** Stops the Research database for good: connections are cut and it is dropped. */
  stop: () => Promise<void>;
}

/** Advisory lock key, on the admin database, held while a template is built or copied. */
const MIGRATION_LOCK = 7_231_001;

/**
 * Migrating a database takes seconds, and every test file used to migrate its own under
 * one lock: with the db, worker and web suites running at once, a file late in the queue
 * could wait past its setup timeout. Now each kind of database is migrated and seeded once,
 * into a template named after a hash of everything that shapes it, and each test file
 * gets a copy (`CREATE DATABASE … TEMPLATE`), which takes a fraction of a second.
 */
const TEMPLATE_PREFIX = 'tm_tpl_';

const SRC_FOLDER = fileURLToPath(new URL('../src', import.meta.url));

function hashTree(hash: ReturnType<typeof createHash>, dir: string): void {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) hashTree(hash, path);
    else if (!name.endsWith('.test.ts')) hash.update(name).update(readFileSync(path));
  }
}

let shapeHash: string | undefined;
/** What decides a template's contents: migrations, the seed code, the demo setting and the day. */
function templateShape(): string {
  if (!shapeHash) {
    const hash = createHash('sha256');
    hashTree(hash, MIGRATIONS_FOLDER);
    hashTree(hash, RESEARCH_MIGRATIONS_FOLDER);
    hashTree(hash, SRC_FOLDER);
    hash.update(`demo=${process.env.DEMO_DATA ?? ''}`);
    // Seeded reference data can be dated from today, so a template lasts a day at most.
    hash.update(new Date().toISOString().slice(0, 10));
    shapeHash = hash.digest('hex').slice(0, 12);
  }
  return shapeHash;
}

/**
 * Copies `templateName` into `dbName`, building the template first if no test run has
 * yet. Held under the lock: roles are cluster-wide, so two builds would race to create
 * tm_app and tm_auth, and a copy needs no one connected to its template.
 */
async function copyFromTemplate(
  admin: postgres.Sql,
  adminUrl: string,
  templateName: string,
  dbName: string,
  build: (url: string) => Promise<void>,
): Promise<void> {
  await admin`select pg_advisory_lock(${MIGRATION_LOCK})`;
  try {
    const [found] = await admin`select 1 as found from pg_database where datname = ${templateName}`;
    if (!found) {
      // Templates from older migrations or seed code are of no further use.
      const kind = templateName.slice(templateName.lastIndexOf('_'));
      const stale = await admin<{ datname: string }[]>`
        select datname from pg_database
         where datname like ${`${TEMPLATE_PREFIX}%`} and datname <> ${templateName}`;
      for (const { datname } of stale)
        if (datname.endsWith(kind))
          await admin
            .unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`)
            .catch(() => undefined);
      const building = `${templateName}_building`;
      await admin.unsafe(`DROP DATABASE IF EXISTS ${building} WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE ${building}`);
      const u = new URL(adminUrl);
      u.pathname = `/${building}`;
      try {
        await build(u.toString());
      } catch (error) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${building} WITH (FORCE)`);
        throw error;
      }
      // Only a finished build gets the template's name, so a failed one is never copied.
      await admin.unsafe(`ALTER DATABASE ${building} RENAME TO ${templateName}`);
    }
    await admin.unsafe(`CREATE DATABASE ${dbName} TEMPLATE ${templateName}`);
  } finally {
    await admin`select pg_advisory_unlock(${MIGRATION_LOCK})`;
  }
}

export async function createTestDatabase(
  options: {
    /** False keeps a new library on convention v1 (to test the v2 renumbering). */
    renumberFreshLibrary?: boolean;
    /** False migrates without seeding the library (the test seeds it as it needs). */
    seedLibrary?: boolean;
    /** Also create a separate Research Store database (ADR 0115). */
    research?: boolean;
  } = {},
): Promise<TestDatabase> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('TEST_DATABASE_URL is required for integration tests');

  const suffix = randomBytes(4).toString('hex');
  const dbName = `tm_test_${suffix}`;
  const appLogin = `tm_app_t${suffix}`;
  const authLogin = `tm_auth_t${suffix}`;
  const workerLogin = `tm_worker_t${suffix}`;
  const password = randomBytes(16).toString('hex');

  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  const kind =
    options.seedLibrary === false ? 'bare' : options.renumberFreshLibrary === false ? 'v2' : 'std';
  await copyFromTemplate(
    admin,
    adminUrl,
    `${TEMPLATE_PREFIX}${templateShape()}_${kind}`,
    dbName,
    async (buildUrl) => {
      const db = createDb(buildUrl, { max: 2 });
      try {
        if (options.seedLibrary === false) {
          await migrate(db.db, { migrationsFolder: MIGRATIONS_FOLDER });
        } else await runMigrations(db.db, { renumberFreshLibrary: options.renumberFreshLibrary });
        await seedReferenceData(db.db, { demo: true });
        // Most tests create more strategies than the Free plan keeps; new workspaces
        // start on the dev plan here. entitlements.test.ts covers the real default.
        await db.db.execute(sql`update plan set is_default = false`);
        await db.db.execute(sql`update plan set is_default = true where code = 'dev'`);
      } finally {
        await db.close();
      }
    },
  );

  const url = (user?: string) => {
    const u = new URL(adminUrl);
    u.pathname = `/${dbName}`;
    if (user) {
      u.username = user;
      u.password = password;
    }
    return u.toString();
  };

  const owner = createDb(url(), { max: 2 });
  await admin.unsafe(`CREATE ROLE ${appLogin} LOGIN PASSWORD '${password}' IN ROLE tm_app`);
  await admin.unsafe(`CREATE ROLE ${authLogin} LOGIN PASSWORD '${password}' IN ROLE tm_auth`);
  await admin.unsafe(
    `CREATE ROLE ${workerLogin} LOGIN PASSWORD '${password}' IN ROLE tm_app, tm_secrets`,
  );

  const app = createDb(url(appLogin), { max: 4 });
  const auth = createDb(url(authLogin), { max: 2 });
  const worker = createDb(url(workerLogin), { max: 2 });
  const ownerSql = postgres(url(), { max: 1, onnotice: () => undefined });
  const appSql = postgres(url(appLogin), { max: 1, onnotice: () => undefined });

  let research: ResearchTestDatabase | undefined;
  const researchName = `${dbName}_r`;
  if (options.research) {
    await copyFromTemplate(
      admin,
      adminUrl,
      `${TEMPLATE_PREFIX}${templateShape()}_research`,
      researchName,
      async (buildUrl) => {
        const db = createDb(buildUrl, { max: 2 });
        try {
          await runResearchMigrations(db.db);
        } finally {
          await db.close();
        }
      },
    );
    const rurl = (user?: string) => {
      const u = new URL(url(user));
      u.pathname = `/${researchName}`;
      return u.toString();
    };
    const rOwner = createDb(rurl(), { max: 2 });
    const rApp = createDb(rurl(appLogin), { max: 4 });
    const rWorker = createDb(rurl(workerLogin), { max: 2 });
    const rOwnerSql = postgres(rurl(), { max: 2, onnotice: () => undefined });
    let stopped = false;
    const closeAll = () =>
      Promise.all([rOwner.close(), rApp.close(), rWorker.close(), rOwnerSql.end()]);
    research = {
      owner: rOwner,
      app: rApp,
      worker: rWorker,
      ownerSql: rOwnerSql,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await admin.unsafe(`DROP DATABASE IF EXISTS ${researchName} WITH (FORCE)`);
        await closeAll().catch(() => undefined);
      },
    };
  }

  return {
    owner,
    app,
    auth,
    worker,
    ownerSql,
    appSql,
    appUrl: url(appLogin),
    ...(research ? { research } : {}),
    drop: async () => {
      await research?.stop();
      await Promise.all([
        owner.close(),
        app.close(),
        auth.close(),
        worker.close(),
        ownerSql.end(),
        appSql.end(),
      ]);
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${appLogin}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${authLogin}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${workerLogin}`);
      await admin.end();
    },
  };
}
