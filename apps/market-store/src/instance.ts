import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { arch, homedir, platform as osPlatform, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ServerAddress } from './db';
import { cloudSyncedReason } from './export';
import {
  readStorePgPassword,
  runSecurity,
  writeStorePgPassword,
  type SecurityRunner,
} from './keychain';

/**
 * The store's own Postgres 18 instance (ADR 0223 additions A and B). It never
 * shares the companion's server: its own data folder (WAL included), its own
 * port on 127.0.0.1 only, its own superuser whose password `init` makes and
 * keeps in the macOS Keychain. So vendor rows, their WAL and any backup of
 * them can be deleted alone, and `tmutil addexclusion` keeps the folder out
 * of Time Machine.
 *
 * The binaries are the ones the companion runs: the `embedded-postgres`
 * package at the companion's pinned version, whose per-platform package holds
 * initdb, pg_ctl and postgres. initdb gets the flags the companion's
 * `embedded-postgres` call gives it (scram-sha-256, UTF8, the same
 * LC_MESSAGES choice). The server is started with that package's `pg_ctl`,
 * so it runs on after the command that started it and `stop` can end it.
 */

export const STORE_PG_USER = 'market_store';
export const DEFAULT_PORT = 54332;
/** The companion's own Postgres port (apps/companion): never used here. */
export const COMPANION_PORT = 54329;
/** Written into the data folder by `init`; nothing without it is ever started or wiped. */
export const INSTANCE_MARKER = 'TM_MARKET_STORE_INSTANCE';
export const SERVER_LOG = 'server.log';
/** The embedded-postgres version the companion pins (apps/companion/package.json). */
export const EMBEDDED_POSTGRES_VERSION = '18.6.0-beta.19';

export function defaultDataDir(home: string = homedir()): string {
  return join(home, 'tm-market-store-data', 'pg');
}

export interface Instance {
  dataDir: string;
  port: number;
}

/** The data folder: the settings', else TM_MARKET_STORE_DATA_DIR, else ~/tm-market-store-data/pg. */
export function resolveInstance(
  settings: { dataDir?: string | undefined; port: number },
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Instance {
  const dataDir = settings.dataDir ?? env.TM_MARKET_STORE_DATA_DIR?.trim() ?? defaultDataDir(home);
  return { dataDir: resolve(dataDir || defaultDataDir(home)), port: settings.port };
}

// --- Processes (tests swap them out) ----------------------------------------------------------

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program; resolves with its exit code (never rejects on a non-zero exit). */
export type Runner = (
  cmd: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<ProcResult>;

export const runProcess: Runner = (cmd, args, options = {}) =>
  new Promise((done, fail) => {
    execFile(
      cmd,
      [...args],
      { env: options.env ?? process.env, timeout: options.timeoutMs ?? 120_000 },
      (error, stdout, stderr) => {
        const code: unknown = error ? (error as { code?: unknown }).code : 0;
        if (typeof code === 'string') return fail(new Error(`${cmd} could not run (${code})`));
        done({
          code: error ? (typeof code === 'number' ? code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });

export interface PgBinaries {
  initdb: string;
  pg_ctl: string;
  postgres: string;
}

/**
 * initdb, pg_ctl and postgres from the embedded-postgres package's platform
 * package (`@embedded-postgres/<platform>-<arch>`), resolved beside the
 * `embedded-postgres` this app depends on. No other download source.
 */
export async function embeddedBinaries(
  platform: NodeJS.Platform = osPlatform(),
  cpu: string = arch(),
): Promise<PgBinaries> {
  const fromHere = createRequire(import.meta.url);
  const main = fromHere.resolve('embedded-postgres');
  const pkg = JSON.parse(await readFile(join(dirname(dirname(main)), 'package.json'), 'utf8')) as {
    version: string;
  };
  if (pkg.version !== EMBEDDED_POSTGRES_VERSION) {
    throw new Error(
      `embedded-postgres ${pkg.version} is installed; the store uses ${EMBEDDED_POSTGRES_VERSION} (the companion's). Run pnpm install --frozen-lockfile.`,
    );
  }
  const name = `@embedded-postgres/${platform}-${cpu}`;
  let entry: string;
  try {
    entry = createRequire(main).resolve(name);
  } catch {
    throw new Error(`No Postgres binaries for ${platform}-${cpu} (${name} is not installed).`);
  }
  const bins = (await import(pathToFileURL(entry).href)) as PgBinaries;
  for (const b of [bins.initdb, bins.pg_ctl, bins.postgres]) {
    if (!existsSync(b)) throw new Error(`The Postgres binary ${b} is missing; run pnpm install.`);
  }
  return { initdb: bins.initdb, pg_ctl: bins.pg_ctl, postgres: bins.postgres };
}

export interface InstanceDeps {
  run: Runner;
  security: SecurityRunner;
  platform: NodeJS.Platform;
  binaries: () => Promise<PgBinaries>;
  /** The companion's folder: the store's data folder may never be in it. */
  companionDir: string;
  home: string;
  account: string;
  log: (line: string) => void;
}

export function defaultDeps(
  companionDir: string,
  log: (line: string) => void = () => {},
): InstanceDeps {
  return {
    run: runProcess,
    security: runSecurity,
    platform: process.platform,
    binaries: () => embeddedBinaries(),
    companionDir,
    home: homedir(),
    account: userInfo().username,
    log,
  };
}

// --- Checks --------------------------------------------------------------------------------------

export class InstanceError extends Error {
  override name = 'InstanceError';
}

const inside = (child: string, parent: string) => {
  const c = resolve(child);
  const p = resolve(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
};

/** Throws when a folder may not hold the store's instance. */
export function checkInstance(inst: Instance, deps: Pick<InstanceDeps, 'companionDir' | 'home'>) {
  const { dataDir, port } = inst;
  if (!isAbsolute(dataDir)) throw new InstanceError(`The data folder must be absolute: ${dataDir}`);
  const reason = cloudSyncedReason(dataDir, deps.home);
  if (reason) throw new InstanceError(`The store's database never goes to ${reason}: ${dataDir}`);
  if (resolve(dataDir) === resolve(deps.home) || dirname(resolve(dataDir)) === resolve(dataDir)) {
    throw new InstanceError(`The data folder must be a folder of its own: ${dataDir}`);
  }
  if (inside(dataDir, deps.companionDir) || inside(deps.companionDir, dataDir)) {
    throw new InstanceError(
      `The data folder may not be in or around the companion's folder: ${dataDir}`,
    );
  }
  if (port === COMPANION_PORT) {
    throw new InstanceError(`Port ${COMPANION_PORT} is the companion's; the store uses its own.`);
  }
}

export interface InstanceState {
  initialised: boolean;
  /** The data folder holds the store's marker (so it is the store's, not another server's). */
  ours: boolean;
  running: boolean;
}

export async function instanceState(inst: Instance, deps: InstanceDeps): Promise<InstanceState> {
  const initialised = existsSync(join(inst.dataDir, 'PG_VERSION'));
  const ours = existsSync(join(inst.dataDir, INSTANCE_MARKER));
  if (!initialised) return { initialised, ours, running: false };
  const { pg_ctl } = await deps.binaries();
  // pg_ctl status: 0 running, 3 not running, 4 no data folder.
  const r = await deps.run(pg_ctl, ['status', '-D', inst.dataDir]);
  return { initialised, ours, running: r.code === 0 };
}

/** The LC_MESSAGES the companion's initdb gets (embedded-postgres' choice). */
async function bestLocale(deps: InstanceDeps): Promise<string> {
  if (deps.platform === 'win32') return 'C';
  try {
    const r = await deps.run('locale', ['-a']);
    const have = new Set(r.stdout.split(/\r?\n/).map((l) => l.trim()));
    for (const l of ['en_US.UTF-8', 'C.UTF-8', 'en_US.utf8']) if (have.has(l)) return l;
  } catch {
    // fall back to C
  }
  return 'C';
}

const tail = (text: string, n = 600) => text.trim().slice(-n);

// --- init ---------------------------------------------------------------------------------------

export interface InitResult {
  created: boolean;
  dataDir: string;
  port: number;
  /** What `tmutil addexclusion` (and `isexcluded`) said, or why it was skipped. */
  exclusion: string[];
}

const CONF = (port: number) => `
# tm-market-store (ADR 0223 addition A): the store's own instance, this computer only.
listen_addresses = '127.0.0.1'
port = ${port}
unix_socket_directories = ''
`;

/**
 * Creates the instance (initdb) with a fresh password in the Keychain, then
 * applies `tmutil addexclusion` to the data folder (macOS only). Run again
 * on an existing instance, it only re-applies the exclusion.
 */
export async function initInstance(inst: Instance, deps: InstanceDeps): Promise<InitResult> {
  checkInstance(inst, deps);
  const { dataDir, port } = inst;
  let created = false;
  if (existsSync(join(dataDir, 'PG_VERSION'))) {
    if (!existsSync(join(dataDir, INSTANCE_MARKER))) {
      throw new InstanceError(
        `${dataDir} holds a Postgres that is not the store's; choose another folder.`,
      );
    }
    deps.log(`The store's instance already exists in ${dataDir}.`);
  } else {
    await mkdir(dirname(dataDir), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
    if ((await readdir(dataDir)).length) {
      throw new InstanceError(`${dataDir} is not empty; init needs an empty or new folder.`);
    }
    const { initdb } = await deps.binaries();
    const password = randomBytes(32).toString('hex');
    // The Keychain first: an instance whose password is lost is no use.
    await writeStorePgPassword(password, deps.account, deps.security, deps.platform);
    const locale = await bestLocale(deps);
    const tmp = await mkdtemp(join(tmpdir(), 'tm-market-store-'));
    try {
      await chmod(tmp, 0o700);
      const pwfile = join(tmp, 'pw');
      await writeFile(pwfile, `${password}\n`, { mode: 0o600 });
      deps.log(`Creating the store's Postgres instance in ${dataDir} (initdb)…`);
      const r = await deps.run(
        initdb,
        [
          `--pgdata=${dataDir}`,
          '--auth=scram-sha-256',
          `--username=${STORE_PG_USER}`,
          `--pwfile=${pwfile}`,
          `--lc-messages=${locale}`,
          '--encoding=UTF8',
        ],
        { env: { ...process.env, LC_MESSAGES: locale } },
      );
      if (r.code !== 0) throw new InstanceError(`initdb failed (${r.code}): ${tail(r.stderr)}`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    await appendFile(join(dataDir, 'postgresql.conf'), CONF(port));
    await writeFile(
      join(dataDir, INSTANCE_MARKER),
      "The market store's own Postgres instance (ADR 0223). `drill --live --wipe-instance` removes this folder.\n",
      { mode: 0o600 },
    );
    created = true;
  }
  const exclusion: string[] = [];
  if (deps.platform === 'darwin') {
    const add = await deps.run('/usr/bin/tmutil', ['addexclusion', dataDir]);
    exclusion.push(
      `tmutil addexclusion ${dataDir}: exit ${add.code}${tail(add.stdout + add.stderr) ? ` (${tail(add.stdout + add.stderr)})` : ''}`,
    );
    const is = await deps.run('/usr/bin/tmutil', ['isexcluded', dataDir]);
    exclusion.push(`tmutil isexcluded: ${tail(is.stdout + is.stderr) || `exit ${is.code}`}`);
    if (add.code !== 0)
      throw new InstanceError(`Time Machine exclusion failed. ${exclusion.join(' ')}`);
  } else {
    exclusion.push(`Time Machine exclusion skipped (not macOS: ${deps.platform}).`);
  }
  return { created, dataDir, port, exclusion };
}

/** Whether Time Machine excludes the folder (macOS), for `status`. */
export async function exclusionState(inst: Instance, deps: InstanceDeps): Promise<string> {
  if (deps.platform !== 'darwin') return 'not macOS';
  const r = await deps.run('/usr/bin/tmutil', ['isexcluded', inst.dataDir]);
  return tail(r.stdout + r.stderr) || `exit ${r.code}`;
}

// --- start, stop ----------------------------------------------------------------------------------

async function assertOurs(inst: Instance, deps: InstanceDeps): Promise<InstanceState> {
  checkInstance(inst, deps);
  const s = await instanceState(inst, deps);
  if (!s.initialised) {
    throw new InstanceError(
      `The store's instance is not created yet (${inst.dataDir}). Run \`init\` first.`,
    );
  }
  if (!s.ours) throw new InstanceError(`${inst.dataDir} is not the store's instance (no marker).`);
  return s;
}

/** Starts the instance unless it runs. It keeps running after this process ends. */
export async function startInstance(
  inst: Instance,
  deps: InstanceDeps,
): Promise<'started' | 'already running'> {
  const s = await assertOurs(inst, deps);
  if (s.running) return 'already running';
  const { pg_ctl } = await deps.binaries();
  const logFile = join(inst.dataDir, SERVER_LOG);
  const r = await deps.run(pg_ctl, [
    'start',
    '-D',
    inst.dataDir,
    '-l',
    logFile,
    '-w',
    '-t',
    '60',
    '-o',
    `-p ${inst.port}`,
  ]);
  if (r.code !== 0) {
    let log = '';
    try {
      log = tail(await readFile(logFile, 'utf8'), 800);
    } catch {
      // no log yet
    }
    throw new InstanceError(
      `The store's Postgres did not start (pg_ctl ${r.code}): ${tail(r.stderr)}${log ? `\nServer log: ${log}` : ''}`,
    );
  }
  deps.log(`Started the store's Postgres on 127.0.0.1:${inst.port} (${inst.dataDir}).`);
  return 'started';
}

export async function stopInstance(
  inst: Instance,
  deps: InstanceDeps,
  mode: 'fast' | 'immediate' = 'fast',
): Promise<'stopped' | 'not running'> {
  const s = await assertOurs(inst, deps);
  if (!s.running) return 'not running';
  const { pg_ctl } = await deps.binaries();
  const r = await deps.run(pg_ctl, ['stop', '-D', inst.dataDir, '-m', mode, '-w', '-t', '60']);
  if (r.code !== 0) throw new InstanceError(`pg_ctl stop failed (${r.code}): ${tail(r.stderr)}`);
  deps.log(`Stopped the store's Postgres (${inst.dataDir}).`);
  return 'stopped';
}

/** The address to connect to (127.0.0.1, the store's port and user, the Keychain's password). */
export async function instanceServer(inst: Instance, deps: InstanceDeps): Promise<ServerAddress> {
  return {
    host: '127.0.0.1',
    port: inst.port,
    user: STORE_PG_USER,
    password: await readStorePgPassword(deps.security, deps.platform),
  };
}

// --- wipe -----------------------------------------------------------------------------------------

async function sizeOf(path: string): Promise<number> {
  const s = await stat(path);
  if (!s.isDirectory()) return s.size;
  let total = 0;
  for (const name of await readdir(path)) total += await sizeOf(join(path, name));
  return total;
}

/**
 * Removes the whole instance: the data folder with its WAL (`pg_wal`), its
 * server log and everything in it. Only a folder with the store's marker.
 * The Keychain item is left (it opens nothing once the folder is gone).
 */
export async function destroyInstance(
  inst: Instance,
  deps: InstanceDeps,
): Promise<{ dataDir: string; bytes: number }> {
  const s = await assertOurs(inst, deps);
  if (s.running) {
    try {
      await stopInstance(inst, deps, 'fast');
    } catch {
      await stopInstance(inst, deps, 'immediate');
    }
  }
  const bytes = await sizeOf(inst.dataDir);
  await rm(inst.dataDir, { recursive: true, force: true });
  if (existsSync(inst.dataDir)) throw new InstanceError(`${inst.dataDir} could not be removed.`);
  return { dataDir: inst.dataDir, bytes };
}
