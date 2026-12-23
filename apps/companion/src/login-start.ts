import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess, type RunResult } from './python';

/**
 * Starting the companion by itself when its user logs in to the Mac (index
 * outlook, owner's OK of 2026-12-18): a launchd agent of that user, written by
 * `tm-companion agent install` and taken away by `agent remove`. It runs the
 * same command a person types (`tm-companion run`), with the same Node and
 * the same repository copy as the install command itself. launchd starts it
 * at login and again when it stops with an error.
 *
 * The file holds no secret: the pairing token stays in the companion's own
 * settings file, and only the listed environment names are copied into it.
 * An agent starts at login, not at power-on: after a restart with FileVault
 * on, the companion runs once the person has logged in.
 */

export const AGENT_LABEL = 'com.tradingmagician.companion';

/** The only environment names copied into the agent's file. None is a secret. */
export const AGENT_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'TZ',
  'TM_COMPANION_HOME',
  'TM_COMPANION_PYTHON',
  'TM_ML_BACKUP_DIR',
] as const;

/** After a stop with an error, launchd waits this long before the next start. */
export const AGENT_RESTART_SECONDS = 60;

export interface AgentPlan {
  label: string;
  plistPath: string;
  logPath: string;
  /** The command, word by word: Node, its options, the companion's script, `run`. */
  program: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface AgentInput {
  /** The companion's data folder. */
  home: string;
  /** The person's home folder. */
  userHome?: string;
  execPath?: string;
  execArgv?: readonly string[];
  /** The companion's command-line script. */
  script?: string;
  env?: NodeJS.ProcessEnv;
}

const CLI_SCRIPT = fileURLToPath(new URL('./cli.ts', import.meta.url));

export function agentPlan(input: AgentInput): AgentPlan {
  const userHome = input.userHome ?? homedir();
  const source = input.env ?? process.env;
  const env: Record<string, string> = {};
  for (const name of AGENT_ENV) {
    const value = source[name]?.trim();
    if (value) env[name] = value;
  }
  const script = input.script ?? CLI_SCRIPT;
  return {
    label: AGENT_LABEL,
    plistPath: join(userHome, 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`),
    logPath: join(input.home, 'logs', 'companion.log'),
    program: [
      input.execPath ?? process.execPath,
      ...(input.execArgv ?? process.execArgv),
      script,
      'run',
    ],
    cwd: dirname(dirname(script)),
    env,
  };
}

const xml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * How macOS ranks the companion's work, and with it the local store and the engine it starts
 * (N807). `Background` made a discovery run many times slower than the same run from a
 * Terminal, and lifting only the engine changes nothing: its children inherit the ranking.
 */
export const AGENT_PROCESS_TYPE = 'Interactive';

/** The agent's property list. */
export function agentPlist(plan: AgentPlan): string {
  const strings = (values: readonly string[], indent: string) =>
    values.map((v) => `${indent}<string>${xml(v)}</string>`).join('\n');
  const env = Object.entries(plan.env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(plan.label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(plan.program, '    ')}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(plan.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>${AGENT_RESTART_SECONDS}</integer>
  <key>ProcessType</key>
  <string>${AGENT_PROCESS_TYPE}</string>
  <key>StandardOutPath</key>
  <string>${xml(plan.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(plan.logPath)}</string>
</dict>
</plist>
`;
}

/** Runs launchctl; tests give their own. */
export type Launchctl = (args: string[]) => Promise<RunResult>;

const launchctl: Launchctl = (args) => runProcess('/bin/launchctl', args, {});

export interface AgentDeps {
  platform?: NodeJS.Platform;
  uid?: number;
  launchctl?: Launchctl;
  /** Whether a companion already runs on this computer (its local store answers). */
  running?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

const domain = (deps: AgentDeps) => `gui/${deps.uid ?? userInfo().uid}`;
const notMac = (deps: AgentDeps) => (deps.platform ?? process.platform) !== 'darwin';

export type AgentResult =
  | { status: 'unsupported' }
  | { status: 'started'; plan: AgentPlan }
  /** The file is written, but a companion started by hand still runs: nothing was started. */
  | { status: 'written'; plan: AgentPlan }
  | { status: 'failed'; plan: AgentPlan; message: string };

/**
 * Writes the agent's file and starts it. A companion that already runs is left alone,
 * so two never run on one data folder: the file is written and the person is told to stop
 * the running one and install again. An agent that is loaded already is replaced.
 */
export async function installAgent(input: AgentInput, deps: AgentDeps = {}): Promise<AgentResult> {
  if (notMac(deps)) return { status: 'unsupported' };
  const run = deps.launchctl ?? launchctl;
  const plan = agentPlan(input);
  const loaded = (await run(['print', `${domain(deps)}/${plan.label}`])).code === 0;
  if (!loaded && (await deps.running?.())) {
    await writeAgentFile(plan);
    return { status: 'written', plan };
  }
  if (loaded) {
    await run(['bootout', `${domain(deps)}/${plan.label}`]);
    // launchd lets go of it once its companion has stopped, which takes a moment.
    const wait = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let i = 0; i < 90; i += 1) {
      if ((await run(['print', `${domain(deps)}/${plan.label}`])).code !== 0) break;
      await wait(1_000);
    }
  }
  await writeAgentFile(plan);
  const started = await run(['bootstrap', domain(deps), plan.plistPath]);
  if (started.code !== 0) {
    return {
      status: 'failed',
      plan,
      message: started.tail.join(' ') || `launchctl stopped with ${started.code}`,
    };
  }
  return { status: 'started', plan };
}

async function writeAgentFile(plan: AgentPlan): Promise<void> {
  await mkdir(dirname(plan.plistPath), { recursive: true });
  await mkdir(dirname(plan.logPath), { recursive: true, mode: 0o700 });
  await writeFile(plan.plistPath, agentPlist(plan), { mode: 0o644 });
}

/** Stops the agent's companion and takes the file away. The data and the pairing stay. */
export async function removeAgent(
  input: AgentInput,
  deps: AgentDeps = {},
): Promise<{ status: 'unsupported' | 'removed' | 'absent' }> {
  if (notMac(deps)) return { status: 'unsupported' };
  const run = deps.launchctl ?? launchctl;
  const plan = agentPlan(input);
  const loaded = (await run(['bootout', `${domain(deps)}/${plan.label}`])).code === 0;
  const had = await readFile(plan.plistPath, 'utf8').then(
    () => true,
    () => false,
  );
  await rm(plan.plistPath, { force: true });
  return { status: loaded || had ? 'removed' : 'absent' };
}

export interface AgentState {
  supported: boolean;
  installed: boolean;
  /** launchd holds the agent (it starts at login and after an error). */
  loaded: boolean;
  /** The file starts another command than this copy would write (another Node or repository copy). */
  outdated: boolean;
  plan: AgentPlan;
}

export async function agentState(input: AgentInput, deps: AgentDeps = {}): Promise<AgentState> {
  const plan = agentPlan(input);
  if (notMac(deps))
    return { supported: false, installed: false, loaded: false, outdated: false, plan };
  const run = deps.launchctl ?? launchctl;
  const file = await readFile(plan.plistPath, 'utf8').catch(() => null);
  const loaded = (await run(['print', `${domain(deps)}/${plan.label}`])).code === 0;
  return {
    supported: true,
    installed: file !== null,
    loaded,
    outdated:
      file !== null &&
      !plan.program.every((word) => file.includes(`<string>${xml(word)}</string>`)),
    plan,
  };
}
