import {
  plainLine,
  SETUP_JOBS,
  SETUP_RUNS_KEPT,
  type SetupRun,
  type SetupReport,
  type SetupReportData,
  type SetupReportJob,
  type SetupReportSwitch,
} from '@tm/domain';
import { readFile, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type postgres from 'postgres';

/**
 * The companion's part of Patterns › Setup (N909, spec patterns_setup_tab_spec_v1 §2): it times the
 * jobs it runs, reads the switches from its own small files, and sends both with its check-in
 * (the hello every 15 minutes). Nothing here changes how a job runs: a tracker only notes when
 * the job started, when it ended and how, and a report that cannot be built is left out of the
 * hello, never in its way.
 */

/** A companion job name (or a step's) to its row of the registry. */
const ID_OF = new Map<string, string>();
for (const j of SETUP_JOBS) {
  if (j.source.kind === 'companion') ID_OF.set(j.source.job, j.id);
  if (j.source.kind === 'step') ID_OF.set(`step:${j.source.step}`, j.id);
}
export const setupJobId = (job: string): string | undefined => ID_OF.get(job);

/** A job's short result line from what it returned: "barsFetched 3, featureRows 120". */
export function resultLine(detail: Record<string, unknown> | undefined): string | null {
  if (!detail) return 'done';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k} ${v}`);
    else if (typeof v === 'string') parts.push(`${k}: ${v}`);
  }
  return parts.length ? plainLine(parts.join(', ')) : 'done';
}

export class SetupTracker {
  private readonly runs = new Map<string, SetupReportJob>();
  /** N911: each job's finished runs since this process started, newest first. */
  private readonly history = new Map<string, SetupRun[]>();
  readonly startedAt: string;

  constructor(private readonly now: () => Date = () => new Date()) {
    this.startedAt = now().toISOString();
  }

  start(id: string | undefined): void {
    if (!id) return;
    const before = this.runs.get(id);
    this.runs.set(id, {
      id,
      start: this.now().toISOString(),
      end: before?.end ?? null,
      ok: before?.ok ?? null,
      running: true,
      result: before?.result ?? null,
    });
  }

  end(id: string | undefined, ok: boolean, result: string | null): void {
    if (!id) return;
    const before = this.runs.get(id);
    const at = this.now().toISOString();
    this.runs.set(id, {
      id,
      start: before?.start ?? at,
      end: at,
      ok,
      running: false,
      result: result === null ? null : plainLine(result),
    });
    const run = this.runs.get(id) as SetupReportJob;
    const list = this.history.get(id) ?? [];
    list.unshift({ start: run.start ?? at, end: at, ok, result: run.result });
    this.history.set(id, list.slice(0, SETUP_RUNS_KEPT));
  }

  /**
   * Times `run` as a run of `id`. `describe` gives the result line, or null when the call found
   * nothing to do: then it does not count as a run and the last real one stays.
   */
  async time<T>(
    id: string,
    run: () => Promise<T>,
    describe: (value: T) => string | null = () => 'done',
  ): Promise<T> {
    const before = this.runs.get(id);
    this.start(id);
    try {
      const value = await run();
      const line = describe(value);
      if (line === null) {
        if (before) this.runs.set(id, before);
        else this.runs.delete(id);
      } else this.end(id, true, line);
      return value;
    } catch (error) {
      this.end(id, false, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  jobs(): SetupReportJob[] {
    return [...this.runs.values()].map((j) => {
      const recent = this.history.get(j.id);
      return recent?.length ? { ...j, recent } : j;
    });
  }
}

/** The one tracker of this companion process. */
export const setupTracker = new SetupTracker();

const mtime = async (path: string): Promise<string | null> =>
  stat(path).then(
    (s) => s.mtime.toISOString(),
    () => null,
  );

const readJson = async (path: string): Promise<Record<string, unknown> | null> => {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export interface SetupReportOptions {
  home: string;
  sql: postgres.Sql;
  /** Discovery runs and back tests side by side; null when back tests are off here. */
  labRunSlots: number;
  backtestSlots: number | null;
  /** The folder backups go to, when the owner set one. */
  backupDir: string | undefined;
  tracker?: SetupTracker;
  now?: () => Date;
}

/** Where a folder is, in plain words: whether it is on the Studio's own disk. */
async function diskOf(dir: string | undefined, home: string): Promise<string> {
  if (!dir) return "No backup folder is set: there is no copy outside the Studio's own disk.";
  try {
    const [a, b] = await Promise.all([stat(dir), stat(home)]);
    return a.dev === b.dev
      ? "The backup folder is on the Studio's own disk: there is no copy outside it."
      : 'The backup folder is on another disk.';
  } catch {
    return 'The backup folder cannot be reached (a drive not plugged in?).';
  }
}

/** The feature table version 2 the owner accepted (lab/outlook_model4.py ACCEPTED_TABLE). */
export const OUTLOOK_V2_ACCEPTED =
  '14c2d0b7f7e56c44b76e8593939c7ad5a60ffe8cbb141ee08e56fba3698e34ee';

const str = (x: unknown) => (typeof x === 'string' ? x : null);
const short = (x: unknown) => (typeof x === 'string' && x ? ` (${x.slice(0, 8)})` : '');
const dayOf = (x: unknown) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : null);
const isoOf = (x: unknown) => {
  const t = typeof x === 'string' ? Date.parse(x) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/**
 * The index outlook's stored feature tables (features/v1, features/v2) and the corrected version
 * (corrected-1), read from their manifests. A table rebuilt since it was taken says so: nothing
 * locks the files, only the hashes the fits name.
 */
export async function outlookTables(dir: string): Promise<SetupReportData[]> {
  const out: SetupReportData[] = [];
  for (const [id, folder] of [
    ['outlook_features_v1', 'v1'],
    ['outlook_features_v2', 'v2'],
  ] as const) {
    const m = await readJson(join(dir, 'features', folder, 'manifest.json'));
    if (!m) {
      out.push({ id, note: 'Its manifest is not on the Studio.' });
      continue;
    }
    const sha = str(m.data_sha256);
    const rebuilt =
      folder === 'v2' && sha && sha !== OUTLOOK_V2_ACCEPTED
        ? ` Rebuilt since the owner accepted it (accepted ${OUTLOOK_V2_ACCEPTED.slice(0, 8)}): model 4's fit refuses it.`
        : '';
    out.push({
      id,
      firstDay: dayOf(m.first),
      lastDay: dayOf(m.last),
      rows: typeof m.sessions === 'number' ? Math.max(0, Math.round(m.sessions)) : null,
      version: `${str(m.feature_version) ?? folder}${sha ? ` (${sha.slice(0, 8)})` : ''}`,
      updatedAt: isoOf(m.built_at),
      note: `Sessions per index.${rebuilt}`,
    });
  }
  const c = await readJson(join(dir, 'corrected-1', 'manifest.json'));
  const t = await readJson(join(dir, 'corrected-1', 'features', 'manifest.json'));
  out.push(
    c
      ? {
          id: 'outlook_corrected_1',
          firstDay: dayOf(t?.first),
          lastDay: dayOf(c.last_session),
          rows: typeof t?.sessions === 'number' ? Math.max(0, Math.round(t.sessions)) : null,
          version: `${str(c.version) ?? 'corrected-1'}${short(c.features_sha256)}`,
          updatedAt: isoOf(c.built_at),
          note: 'Every file is named by its hash in the manifest; a run gives no number if one changed. Its monthly rebuild for later checks (features-latest) is a separate table.',
        }
      : { id: 'outlook_corrected_1', note: 'Not built on the Studio.' },
  );
  return out;
}

/** Builds the report the hello carries. Every part that cannot be read is left out, not thrown. */
export async function buildSetupReport(options: SetupReportOptions): Promise<SetupReport> {
  const { home, sql } = options;
  const tracker = options.tracker ?? setupTracker;
  const now = (options.now ?? (() => new Date()))();
  const switches: SetupReportSwitch[] = [];
  const data: SetupReportData[] = [];

  // Where the readers take their daily bars (lab/bars/settings.py): no file means lab.bar.
  const barsFile = join(home, 'lab-bars.json');
  const bars = await readJson(barsFile);
  const barsSince = await mtime(barsFile);
  switches.push(
    {
      id: 'outlook.bars',
      value: String(bars?.outlook_bar_source ?? 'lab'),
      since: bars ? barsSince : null,
    },
    {
      id: 'research.bars',
      value: String(bars?.bar_source ?? 'lab'),
      since: bars ? barsSince : null,
    },
  );

  // Pattern Lab's copy of the store's prices (lab-copy.ts): no file means off.
  const copyFile = join(home, 'lab-copy.json');
  const copy = await readJson(copyFile);
  switches.push({
    id: 'lab.copy',
    value: copy?.on === true ? 'on' : 'off',
    since: copy ? await mtime(copyFile) : null,
  });

  // The outlook's inputs in force (lab/outlook_inputs.py): no pointer means the stored inputs.
  const pointer = await readJson(join(home, 'lab', 'ml', 'outlook', 'inputs.json'));
  const fit = typeof pointer?.version === 'string' ? pointer.version : 'stored';
  const fitSince =
    typeof pointer?.since === 'string' ? new Date(pointer.since).toISOString() : null;
  switches.push({ id: 'outlook.fit', value: fit, since: fitSince });
  data.push({
    id: 'outlook_fit',
    version:
      fit === 'stored'
        ? 'the stored inputs'
        : `${fit}${typeof pointer?.manifest_sha256 === 'string' ? ` (manifest ${pointer.manifest_sha256.slice(0, 8)})` : ''}`,
    updatedAt: fitSince,
    note: 'Never rewritten: a new fit is a new version, taken into use by one small file.',
  });

  // The outlook's frozen feature tables and its corrected version: what their manifests say.
  data.push(...(await outlookTables(join(home, 'lab', 'ml', 'outlook'))));

  // Pattern Lab's member list (lab-members.ts); absent on a store older than the switch.
  try {
    const [row] = await sql<{ list: string }[]>`select list from lab.pattern_list`;
    switches.push({ id: 'lab.members', value: row?.list ?? 'held', since: null });
  } catch {
    // An older store has one list.
  }

  switches.push(
    { id: 'studio.discovery_slots', value: String(options.labRunSlots), since: null },
    {
      id: 'studio.backtest_slots',
      value: options.backtestSlots === null ? 'off' : String(options.backtestSlots),
      since: null,
    },
  );

  // Backups: the outlook record's and the ML files', and whether they leave the Studio's disk.
  const where = await diskOf(options.backupDir, home);
  // The check-in is this hello itself: the app keeps its own time of it.
  const jobs = tracker.jobs().filter((j) => j.id !== 'studio.checkin');
  const last = (id: string) => jobs.find((j) => j.id === id);
  data.push(
    {
      id: 'outlook_backup',
      updatedAt: last('outlook.backup')?.end ?? null,
      note: plainLine(where),
    },
    { id: 'ml_backup', updatedAt: last('studio.ml-backup')?.end ?? null, note: plainLine(where) },
  );

  let disk: SetupReport['disk'] = null;
  try {
    const s = await statfs(home);
    disk = {
      freeBytes: Math.round(s.bavail * s.bsize),
      totalBytes: Math.round(s.blocks * s.bsize),
    };
  } catch {
    // Not every system answers statfs.
  }

  return {
    madeAt: now.toISOString(),
    startedAt: tracker.startedAt,
    jobs,
    switches,
    data,
    disk,
  };
}
