import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_LABEL,
  agentPlan,
  agentPlist,
  agentState,
  installAgent,
  removeAgent,
  type AgentInput,
  type Launchctl,
} from './login-start';

let dir: string;
let input: AgentInput;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tm-agent-'));
  input = {
    home: join(dir, 'data'),
    userHome: join(dir, 'user'),
    execPath: '/opt/node/bin/node',
    execArgv: ['--import', 'file:///repo/node_modules/tsx/dist/loader.mjs'],
    script: '/repo/apps/companion/src/cli.ts',
    env: {
      PATH: '/opt/node/bin:/usr/bin',
      HOME: '/Users/someone',
      TM_COMPANION_HOME: join(dir, 'data'),
      DATABASE_URL: 'postgres://user:secret@host/db',
      SOME_TOKEN: 'tma_secret',
    },
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A stand-in launchd: remembers what is loaded and what it was asked. */
function fakeLaunchd(loaded = false) {
  const calls: string[] = [];
  const state = { loaded };
  const run: Launchctl = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'print') return { code: state.loaded ? 0 : 113, tail: [] };
    if (args[0] === 'bootout') {
      const was = state.loaded;
      state.loaded = false;
      return { code: was ? 0 : 3, tail: [] };
    }
    if (args[0] === 'bootstrap') state.loaded = true;
    return { code: 0, tail: [] };
  };
  return { run, calls, state };
}

describe('starting the companion at login (launchd agent)', () => {
  it('runs the same command a person types, and copies only the listed environment names', () => {
    const plan = agentPlan(input);
    expect(plan.program).toEqual([
      '/opt/node/bin/node',
      '--import',
      'file:///repo/node_modules/tsx/dist/loader.mjs',
      '/repo/apps/companion/src/cli.ts',
      'run',
    ]);
    expect(plan.cwd).toBe('/repo/apps/companion');
    expect(plan.plistPath).toBe(
      join(dir, 'user', 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`),
    );
    expect(Object.keys(plan.env).sort()).toEqual(['HOME', 'PATH', 'TM_COMPANION_HOME']);
    const plist = agentPlist(plan);
    expect(plist).not.toContain('secret');
    expect(plist).not.toContain('DATABASE_URL');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    // Normal priority: a discovery run is this process's child (N807).
    expect(plist).toContain('<key>ProcessType</key>\n  <string>Interactive</string>');
    // Started again after an error, not after a clean stop.
    expect(plist).toContain('<key>SuccessfulExit</key>\n    <false/>');
  });

  it('escapes what XML would misread', () => {
    const plist = agentPlist(agentPlan({ ...input, script: '/repo/a&b/<x>/src/cli.ts' }));
    expect(plist).toContain('<string>/repo/a&amp;b/&lt;x&gt;/src/cli.ts</string>');
  });

  it('install writes the file and starts it; status then reads on', async () => {
    const launchd = fakeLaunchd();
    const deps = { platform: 'darwin' as const, uid: 501, launchctl: launchd.run };
    const result = await installAgent(input, { ...deps, running: async () => false });
    expect(result.status).toBe('started');
    const plan = agentPlan(input);
    expect(await readFile(plan.plistPath, 'utf8')).toBe(agentPlist(plan));
    expect(launchd.calls).toContain(`bootstrap gui/501 ${plan.plistPath}`);
    expect((await stat(join(dir, 'data', 'logs'))).isDirectory()).toBe(true);
    expect(await agentState(input, deps)).toMatchObject({
      installed: true,
      loaded: true,
      outdated: false,
    });
    // Another Node or repository copy than the file names: install again.
    expect(await agentState({ ...input, execPath: '/other/node' }, deps)).toMatchObject({
      outdated: true,
    });
  });

  it('never starts a second companion beside one started by hand', async () => {
    const launchd = fakeLaunchd();
    const result = await installAgent(input, {
      platform: 'darwin',
      uid: 501,
      launchctl: launchd.run,
      running: async () => true,
    });
    expect(result.status).toBe('written');
    expect(launchd.calls.some((c) => c.startsWith('bootstrap'))).toBe(false);
    expect(await readFile(agentPlan(input).plistPath, 'utf8')).toContain(AGENT_LABEL);
  });

  it('an agent that is loaded already is stopped first and then replaced', async () => {
    const launchd = fakeLaunchd(true);
    const result = await installAgent(input, {
      platform: 'darwin',
      uid: 501,
      launchctl: launchd.run,
      // Its own companion is what runs: not a reason to hold back.
      running: async () => true,
      sleep: async () => undefined,
    });
    expect(result.status).toBe('started');
    const order = launchd.calls.map((c) => c.split(' ')[0]);
    expect(order.indexOf('bootout')).toBeLessThan(order.indexOf('bootstrap'));
  });

  it('remove stops it and takes the file away; a second remove finds nothing', async () => {
    const launchd = fakeLaunchd();
    const deps = { platform: 'darwin' as const, uid: 501, launchctl: launchd.run };
    await installAgent(input, { ...deps, running: async () => false });
    expect((await removeAgent(input, deps)).status).toBe('removed');
    expect(launchd.state.loaded).toBe(false);
    await expect(readFile(agentPlan(input).plistPath, 'utf8')).rejects.toThrow();
    expect((await removeAgent(input, deps)).status).toBe('absent');
  });

  it('does nothing on another operating system', async () => {
    const launchd = fakeLaunchd();
    const deps = { platform: 'linux' as const, launchctl: launchd.run };
    expect((await installAgent(input, deps)).status).toBe('unsupported');
    expect((await removeAgent(input, deps)).status).toBe('unsupported');
    expect((await agentState(input, deps)).supported).toBe(false);
    expect(launchd.calls).toEqual([]);
  });
});
