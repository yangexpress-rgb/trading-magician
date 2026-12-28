import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backfillNeedsApp, readStoreSettings, StoreSettings } from './config';
import {
  checkInstance,
  destroyInstance,
  embeddedBinaries,
  initInstance,
  INSTANCE_MARKER,
  instanceServer,
  resolveInstance,
  startInstance,
  stopInstance,
  type InstanceDeps,
  type ProcResult,
} from './instance';
import { PG_PASSWORD_SERVICE, writeStorePgPassword, type SecurityRunner } from './keychain';

const BINS = { initdb: '/pg/bin/initdb', pg_ctl: '/pg/bin/pg_ctl', postgres: '/pg/bin/postgres' };

/** A Keychain in memory that only speaks the two commands the store uses. */
function fakeKeychain() {
  const items = new Map<string, string>();
  const calls: { args: string[]; input?: string }[] = [];
  const run: SecurityRunner = async (args, input) => {
    calls.push({ args: [...args], ...(input === undefined ? {} : { input }) });
    if (args[0] === '-i') {
      const m = /-s (\S+) -w (\S+)\n$/.exec(input ?? '');
      if (!m) throw new Error('bad');
      items.set(m[1]!, m[2]!);
      return '';
    }
    const v = items.get(String(args[2]));
    if (v === undefined) throw new Error('not found');
    return `${v}\n`;
  };
  return { items, calls, run };
}

/** Records every process; a fake initdb fills the data folder, a fake pg_ctl keeps a state. */
function fakeProcesses() {
  const calls: { cmd: string; args: string[] }[] = [];
  let running = false;
  const run = async (cmd: string, args: readonly string[]): Promise<ProcResult> => {
    calls.push({ cmd, args: [...args] });
    if (cmd === 'locale') return { code: 0, stdout: 'C\nC.UTF-8\nen_US.UTF-8\n', stderr: '' };
    if (cmd === BINS.initdb) {
      const dir = String(args.find((a) => a.startsWith('--pgdata='))).slice('--pgdata='.length);
      const pwfile = String(args.find((a) => a.startsWith('--pwfile='))).slice('--pwfile='.length);
      // The password file is private while initdb reads it.
      expect((await stat(pwfile)).mode & 0o777).toBe(0o600);
      await writeFile(join(dir, 'PG_VERSION'), '18\n');
      await writeFile(join(dir, 'postgresql.conf'), '# initdb\n');
      await mkdir(join(dir, 'pg_wal'));
      await writeFile(join(dir, 'pg_wal', '000000010000000000000001'), 'wal');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === BINS.pg_ctl) {
      if (args[0] === 'status') return { code: running ? 0 : 3, stdout: '', stderr: '' };
      if (args[0] === 'start') running = true;
      if (args[0] === 'stop') running = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === '/usr/bin/tmutil') {
      return {
        code: 0,
        stdout: args[0] === 'isexcluded' ? `[Excluded]    ${args[1]}\n` : '',
        stderr: '',
      };
    }
    throw new Error(`unexpected ${cmd}`);
  };
  return { calls, run, isRunning: () => running };
}

async function setup(platform: NodeJS.Platform = 'darwin') {
  const root = await mkdtemp(join(tmpdir(), 'ms-inst-'));
  const keychain = fakeKeychain();
  const procs = fakeProcesses();
  const lines: string[] = [];
  const deps: InstanceDeps = {
    run: procs.run,
    security: keychain.run,
    platform,
    binaries: async () => BINS,
    companionDir: join(root, 'Library', 'Application Support', 'Trading Magician Companion'),
    home: root,
    account: 'owner',
    log: (l) => lines.push(l),
  };
  const inst = { dataDir: join(root, 'tm-market-store-data', 'pg'), port: 54332 };
  return { root, keychain, procs, deps, inst, lines };
}

describe('the store’s own instance: where it may live', () => {
  const deps = {
    companionDir: '/Users/o/Library/Application Support/Trading Magician Companion',
    home: '/Users/o',
  };
  it('defaults to ~/tm-market-store-data/pg on port 54332', () => {
    const s = StoreSettings.parse({});
    expect(s.port).toBe(54332);
    expect(resolveInstance(s, {}, '/Users/o')).toEqual({
      dataDir: '/Users/o/tm-market-store-data/pg',
      port: 54332,
    });
    expect(resolveInstance({ ...s, dataDir: '/Volumes/Fast/pg' }, {}, '/Users/o').dataDir).toBe(
      '/Volumes/Fast/pg',
    );
  });
  it.each([
    ['/Users/o/Library/Mobile Documents/com~apple~CloudDocs/pg', 'iCloud Drive'],
    ['/Users/o/Dropbox/pg', 'Dropbox'],
    ['/Users/o/Google Drive/pg', 'Google Drive'],
    ['/Users/o/OneDrive/pg', 'OneDrive'],
    ['/Users/o/Library/CloudStorage/OneDrive-x/pg', 'cloud-storage'],
    ['/Users/o/Library/Application Support/Trading Magician Companion/market', 'companion'],
    ['/Users/o/Library/Application Support', 'companion'],
    ['relative/pg', 'absolute'],
    ['/Users/o', 'folder of its own'],
  ])('refuses %s', (dataDir, why) => {
    expect(() => checkInstance({ dataDir, port: 54332 }, deps)).toThrow(why);
  });
  it('refuses the companion’s port', () => {
    expect(() =>
      checkInstance({ dataDir: '/Users/o/tm-market-store-data/pg', port: 54329 }, deps),
    ).toThrow("the companion's");
  });
});

describe('init', () => {
  it('runs initdb as the companion’s server is made, keeps the password in the Keychain only, and excludes the folder from Time Machine', async () => {
    const { inst, deps, keychain, procs } = await setup();
    const r = await initInstance(inst, deps);
    expect(r.created).toBe(true);
    const password = keychain.items.get(PG_PASSWORD_SERVICE);
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    // The password went to `security -i` on stdin, never into any argv.
    const write = keychain.calls.find((c) => c.args[0] === '-i');
    expect(write?.input).toContain(`-s ${PG_PASSWORD_SERVICE} -w ${password}`);
    for (const c of [...keychain.calls, ...procs.calls])
      expect(c.args.join(' ')).not.toContain(password);
    const initdb = procs.calls.find((c) => c.cmd === BINS.initdb);
    expect(initdb?.args).toEqual([
      `--pgdata=${inst.dataDir}`,
      '--auth=scram-sha-256',
      '--username=market_store',
      expect.stringMatching(/^--pwfile=/),
      '--lc-messages=en_US.UTF-8',
      '--encoding=UTF8',
    ]);
    const pwfile = initdb!.args[3]!.slice('--pwfile='.length);
    expect(pwfile.startsWith(inst.dataDir)).toBe(false);
    expect(existsSync(pwfile)).toBe(false);
    expect((await stat(inst.dataDir)).mode & 0o777).toBe(0o700);
    expect(existsSync(join(inst.dataDir, INSTANCE_MARKER))).toBe(true);
    const conf = await readFile(join(inst.dataDir, 'postgresql.conf'), 'utf8');
    expect(conf).toContain("listen_addresses = '127.0.0.1'");
    expect(conf).toContain('port = 54332');
    expect(procs.calls.filter((c) => c.cmd === '/usr/bin/tmutil').map((c) => c.args)).toEqual([
      ['addexclusion', inst.dataDir],
      ['isexcluded', inst.dataDir],
    ]);
    expect(r.exclusion[0]).toBe(`tmutil addexclusion ${inst.dataDir}: exit 0`);
    expect(r.exclusion[1]).toContain('[Excluded]');
    expect(await instanceServer(inst, deps)).toEqual({
      host: '127.0.0.1',
      port: 54332,
      user: 'market_store',
      password,
    });
  });

  it('run again, keeps the instance and its password and re-applies the exclusion', async () => {
    const { inst, deps, keychain, procs } = await setup();
    await initInstance(inst, deps);
    const password = keychain.items.get(PG_PASSWORD_SERVICE);
    procs.calls.length = 0;
    const r = await initInstance(inst, deps);
    expect(r.created).toBe(false);
    expect(keychain.items.get(PG_PASSWORD_SERVICE)).toBe(password);
    expect(procs.calls.map((c) => c.cmd)).toEqual(['/usr/bin/tmutil', '/usr/bin/tmutil']);
  });

  it('skips the Time Machine step off macOS', async () => {
    const { inst, deps, procs } = await setup('linux');
    const r = await initInstance(inst, deps);
    expect(r.exclusion).toEqual(['Time Machine exclusion skipped (not macOS: linux).']);
    expect(procs.calls.some((c) => c.cmd === '/usr/bin/tmutil')).toBe(false);
  });

  it('refuses a folder that holds some other Postgres, or anything at all', async () => {
    const a = await setup();
    await mkdir(a.inst.dataDir, { recursive: true });
    await writeFile(join(a.inst.dataDir, 'PG_VERSION'), '18\n');
    await expect(initInstance(a.inst, a.deps)).rejects.toThrow("not the store's");
    const b = await setup();
    await mkdir(b.inst.dataDir, { recursive: true });
    await writeFile(join(b.inst.dataDir, 'notes.txt'), 'x');
    await expect(initInstance(b.inst, b.deps)).rejects.toThrow('not empty');
  });
});

describe('start, stop, wipe', () => {
  it('asks for init before anything starts', async () => {
    const { inst, deps } = await setup();
    await expect(startInstance(inst, deps)).rejects.toThrow('Run `init` first');
  });

  it('starts with pg_ctl on its own port, once, and stops', async () => {
    const { inst, deps, procs } = await setup();
    await initInstance(inst, deps);
    expect(await startInstance(inst, deps)).toBe('started');
    expect(await startInstance(inst, deps)).toBe('already running');
    const starts = procs.calls.filter((c) => c.cmd === BINS.pg_ctl && c.args[0] === 'start');
    expect(starts).toHaveLength(1);
    expect(starts[0]!.args).toEqual([
      'start',
      '-D',
      inst.dataDir,
      '-l',
      join(inst.dataDir, 'server.log'),
      '-w',
      '-t',
      '60',
      '-o',
      '-p 54332',
    ]);
    expect(await stopInstance(inst, deps)).toBe('stopped');
    expect(await stopInstance(inst, deps)).toBe('not running');
  });

  it('wipes the whole data folder, WAL included, after stopping the server', async () => {
    const { inst, deps, procs } = await setup();
    await initInstance(inst, deps);
    await startInstance(inst, deps);
    const w = await destroyInstance(inst, deps);
    expect(procs.isRunning()).toBe(false);
    expect(w.dataDir).toBe(inst.dataDir);
    expect(w.bytes).toBeGreaterThan(0);
    expect(existsSync(inst.dataDir)).toBe(false);
  });

  it('never wipes a folder without the store’s marker', async () => {
    const { inst, deps } = await setup();
    await mkdir(inst.dataDir, { recursive: true });
    await writeFile(join(inst.dataDir, 'PG_VERSION'), '18\n');
    await expect(destroyInstance(inst, deps)).rejects.toThrow('no marker');
    expect(existsSync(join(inst.dataDir, 'PG_VERSION'))).toBe(true);
  });
});

describe('the Keychain password', () => {
  it('refuses a Keychain that does not read the password back', async () => {
    const run: SecurityRunner = async (args) => (args[0] === '-i' ? '' : 'other\n');
    await expect(writeStorePgPassword('ab'.repeat(32), 'owner', run, 'darwin')).rejects.toThrow(
      'did not read back',
    );
  });
  it('accepts only the passwords init makes', async () => {
    await expect(
      writeStorePgPassword('-w oops', 'owner', async () => '', 'darwin'),
    ).rejects.toThrow();
  });
});

describe('the binaries', () => {
  it('are the embedded-postgres package’s, at the companion’s version', async () => {
    const bins = await embeddedBinaries();
    for (const b of Object.values(bins)) {
      expect(b).toContain('@embedded-postgres');
      expect(existsSync(b)).toBe(true);
    }
    const companion = JSON.parse(
      await readFile(new URL('../../companion/package.json', import.meta.url), 'utf8'),
    ) as { dependencies: Record<string, string> };
    const mine = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    expect(mine.dependencies['embedded-postgres']).toBe(
      companion.dependencies['embedded-postgres'],
    );
  });
  it('settings without the new fields still read', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ms-set-'));
    await writeFile(join(home, 'settings.json'), JSON.stringify({ exportDir: '/Volumes/V/x' }));
    const s = await readStoreSettings(home);
    expect(s.exportDirs).toEqual([]);
    expect(s.port).toBe(54332);
  });
});

describe("a daily backfill's connection to the app (N929)", () => {
  it('sends the check of a repair of single stocks, but not from a trial copy', () => {
    const trial = { TM_MARKET_STORE_TRIAL: '1' };
    expect(backfillNeedsApp(['SKYD'], {})).toBe(true);
    expect(backfillNeedsApp(undefined, {})).toBe(true);
    expect(backfillNeedsApp(['SKYD'], trial)).toBe(false);
    // The universe still comes from the app.
    expect(backfillNeedsApp([], trial)).toBe(true);
  });
});
