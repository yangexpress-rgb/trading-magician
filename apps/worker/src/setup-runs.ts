import { recordSetupRuns, type Database } from '@tm/db';
import { plainLine, type SetupRun } from '@tm/domain';

/**
 * Railway's part of Patterns › Setup's run history (N911). Each worker loop times its passes
 * here; once a minute the newest pass of each loop that ran since goes to `setup_run`, which keeps
 * a job's last 14. So a loop that runs every few seconds shows one pass a minute, the latest.
 * Timing never changes a pass: it is noted, and an error still reaches the loop as before.
 */
export class SetupRunLog {
  private readonly latest = new Map<string, SetupRun>();
  private readonly sent = new Map<string, string>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async time<T>(jobId: string, pass: () => Promise<T>): Promise<T> {
    const start = this.now().toISOString();
    try {
      const value = await pass();
      this.latest.set(jobId, { start, end: this.now().toISOString(), ok: true, result: 'done' });
      return value;
    } catch (error) {
      this.latest.set(jobId, {
        start,
        end: this.now().toISOString(),
        ok: false,
        result: plainLine(error instanceof Error ? error.message : String(error)),
      });
      throw error;
    }
  }

  /** The passes not sent yet, newest of each loop. */
  pending(): (SetupRun & { jobId: string })[] {
    const out: (SetupRun & { jobId: string })[] = [];
    for (const [jobId, run] of this.latest)
      if (this.sent.get(jobId) !== run.start) out.push({ ...run, jobId });
    return out;
  }

  async flush(db: Database): Promise<number> {
    const runs = this.pending();
    if (!runs.length) return 0;
    await db.transaction((tx) => recordSetupRuns(tx, 'railway', runs));
    for (const r of runs) this.sent.set(r.jobId, r.start);
    return runs.length;
  }
}

/** The one log of this worker process. */
export const setupRuns = new SetupRunLog();
