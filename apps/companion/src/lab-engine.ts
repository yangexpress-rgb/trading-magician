import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LAB_RUN_STAGES,
  LabLockboxFigures,
  LabRunResult,
  LabWin,
  type LabRunStage,
} from '@tm/domain';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import { LAB_LABEL_SCHEMA, labelRun, type LabLabelSummary } from './lab-labels';
import { runLabEvent } from './lab-events';
import { LAB_WAIT_EXIT, labNotReady, LabRunWaits, WAIT_UNKNOWN } from './lab-ready';
import type { LabLockboxScorer, LabRunExecutor } from './lab-runs';
import { pushOnce } from './ml';
import { runProcess, TRAINER_DIR, type RunResult } from './python';

/**
 * The discovery engine as the host runs it (P1b–P1d, N746–N748): label the
 * search period the way the app trades, then run the Python engine (model
 * screen, rule search, walk-forward, control run, verdicts) over the local
 * store, and push its result. The ledger stays here in `lab.trial`; only the
 * derived figures go up, never a price.
 */

export type LabPythonRunner = (
  args: string[],
  options: { log: (line: string) => void; signal: AbortSignal },
) => Promise<RunResult>;

export interface LabEngineOptions {
  client: CompanionClient;
  storeUrl: string;
  /** The companion's Python (made on first use). */
  python: () => Promise<string>;
  log?: (line: string) => void;
  /** Tests pass their own; the default runs `python -m lab` in the trainer folder. */
  runner?: LabPythonRunner;
  now?: () => Date;
}

const STAGES = new Set<string>(LAB_RUN_STAGES);

function pythonRunner(options: LabEngineOptions): LabPythonRunner {
  return (
    options.runner ??
    (async (args, o) =>
      runProcess(await options.python(), ['-m', 'lab', ...args], {
        cwd: TRAINER_DIR,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          DATABASE_URL: options.storeUrl,
        },
        log: o.log,
        signal: o.signal,
      }))
  );
}

/**
 * How many labels the repeated run left on this computer (N807). They are read, never made
 * again: prices re-adjusted since would change them, and the benchmark with them.
 */
async function benchmarkLabels(
  sql: postgres.Sql,
  source: { id: string; runNo: number },
): Promise<number> {
  for (const ddl of LAB_LABEL_SCHEMA) await sql.unsafe(ddl);
  const [kept] = await sql<{ run: boolean; labels: number }[]>`
    select exists (select 1 from lab.run where id = ${source.id}) as run,
           (select count(*)::int from lab.label where run_id = ${source.id}) as labels`;
  if (!kept?.run || kept.labels === 0)
    throw new Error(
      `This computer does not hold run ${source.runNo} and its labels, so the run can't be repeated here.`,
    );
  return kept.labels;
}

export function labEngine(options: LabEngineOptions): LabRunExecutor {
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const runner = pythonRunner(options);

  return async (spec, { sql, report }) => {
    // After an event I choose (N968): worked out here with the app's condition code, no Python.
    if (spec.objective.source?.kind === 'event') {
      const result = await runLabEvent(sql, spec, report);
      await pushOnce(sql, options.client, 'lab_run_result', `lab_run_result:${spec.id}`, {
        runId: spec.id,
        madeAt: now().toISOString(),
        result,
      });
      log(
        `lab run ${spec.runNo}: ${result.count.events} events counted (${result.seconds.total}s)`,
      );
      return;
    }
    let gap: LabLabelSummary['gap'];
    if (spec.benchmarkOf) {
      await report.stage('labelling', `Using run ${spec.benchmarkOf.runNo}'s own labels`);
      const labels = await benchmarkLabels(sql, spec.benchmarkOf);
      log(
        `lab run ${spec.runNo}: a benchmark of run ${spec.benchmarkOf.runNo}, on its ${labels} saved labels`,
      );
    } else {
      await report.stage('labelling', 'Labelling every stock and session the way the app trades');
      const labels = await labelRun(sql, spec, report);
      gap = labels.gap;
      if (labels.labels === 0)
        throw new Error(
          'The data lake has no bars in the search period yet, so nothing can be labelled.',
        );
      log(`lab run ${spec.runNo}: ${labels.labels} labels on ${labels.instruments} stocks`);
    }

    const out = join(tmpdir(), `tm-lab-run-${spec.id}.json`);
    let stage: LabRunStage = 'labelling';
    const pending: Promise<void>[] = [];
    const result = await runner(['--run-id', spec.id, '--out', out], {
      signal: report.signal,
      log: (line) => {
        if (!line.startsWith('{')) return log(`lab: ${line}`);
        try {
          const e = JSON.parse(line) as {
            stage?: string;
            done?: number;
            total?: number;
            message?: string;
          };
          if (!e.stage || !STAGES.has(e.stage)) return;
          if (e.stage !== stage) {
            stage = e.stage as LabRunStage;
            pending.push(report.stage(stage, e.message ?? null).catch(() => undefined));
          } else if (typeof e.done === 'number' && typeof e.total === 'number' && e.total > 1)
            pending.push(
              report.progress(e.done, e.total, e.message ?? null).catch(() => undefined),
            );
        } catch {
          log(`lab: ${line}`);
        }
      },
    });
    await Promise.all(pending);
    if (report.signal.aborted) throw report.signal.reason ?? new Error('cancelled');
    if (result.code === LAB_WAIT_EXIT)
      throw new LabRunWaits((await labNotReady(sql)) ?? WAIT_UNKNOWN);
    if (result.code !== 0) {
      const last = result.tail
        .filter((l) => !l.startsWith('{'))
        .slice(-3)
        .join(' ');
      throw new Error(
        `The discovery engine stopped (exit ${result.code}): ${last || 'no output'}`.slice(0, 480),
      );
    }
    const parsed = LabRunResult.parse(JSON.parse(await readFile(out, 'utf8')));
    await rm(out, { force: true });
    await pushOnce(sql, options.client, 'lab_run_result', `lab_run_result:${spec.id}`, {
      runId: spec.id,
      madeAt: now().toISOString(),
      result: gap ? { ...parsed, gap } : parsed,
    });
    log(
      `lab run ${spec.runNo}: result pushed (${parsed.trials.total} trials, ${parsed.seconds.total}s)`,
    );
  };
}

/**
 * Scores one frozen candidate on the lockbox (V2, N748): labels the lockbox
 * sessions the same way, applies the candidate's frozen thresholds (nothing
 * is refitted) and pushes the figures, or the reason it could not.
 */
export function labLockbox(options: LabEngineOptions): LabLockboxScorer {
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const runner = pythonRunner(options);
  return async (task, sql) => {
    const labelId = `lockbox:${task.id}`;
    const answer = async (result: LabLockboxFigures | null, error: string | null) =>
      pushOnce(sql, options.client, 'lab_lockbox_result', `lab_lockbox_result:${task.id}`, {
        openingId: task.id,
        madeAt: now().toISOString(),
        result,
        error,
      });
    const out = join(tmpdir(), `tm-lab-lockbox-${task.id}.json`);
    try {
      const objective = {
        win: LabWin.parse(task.objective.win),
        costs: task.objective.costs,
        searchFrom: task.lockbox.from,
        searchTo: task.lockbox.to,
      };
      const signal = new AbortController().signal;
      await labelRun(sql, { id: labelId, objective }, { signal, progress: async () => undefined });
      const lockbox = JSON.stringify({
        from: task.lockbox.from,
        to: task.lockbox.to,
        atoms: task.atoms,
      });
      const result = await runner(['--run-id', labelId, '--out', out, '--lockbox', lockbox], {
        signal,
        log: (line) => log(`lab lockbox: ${line}`),
      });
      if (result.code === LAB_WAIT_EXIT)
        throw new LabRunWaits((await labNotReady(sql)) ?? WAIT_UNKNOWN);
      if (result.code !== 0) {
        const last = result.tail
          .filter((l) => !l.startsWith('{'))
          .slice(-2)
          .join(' ');
        throw new Error(`The engine stopped (exit ${result.code}): ${last || 'no output'}`);
      }
      const figures = LabLockboxFigures.parse(JSON.parse(await readFile(out, 'utf8')));
      await answer(figures, null);
      log(`lab lockbox ${task.id}: ${figures.events} events, t ${figures.t.toFixed(2)}`);
    } catch (error) {
      // Not an answer: the opening stays open until the store is finished (N842).
      if (error instanceof LabRunWaits) throw error;
      const message = error instanceof Error ? error.message : String(error);
      await answer(null, message.slice(0, 480));
      log(`lab lockbox ${task.id} failed: ${message}`);
    } finally {
      await rm(out, { force: true });
      await sql`delete from lab.label where run_id = ${labelId}`;
    }
  };
}
