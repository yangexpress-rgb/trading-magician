import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Pattern Lab's daily summary (UI spec v1 §8, N791, ADR 0213): the Python `lab.meta summary`
 * stage reads the newest Parquet years and writes a small JSON file — market regime over the
 * last 60 days and today's rule signals. Only that file goes to the app with the status push;
 * prices stay on this computer.
 */
export interface MlSummaryJob {
  /** Builds summary.json; resolves to the process exit code and its last lines. */
  build: () => Promise<{ code: number; tail: string[] }>;
  /** summary.json's path. */
  file: string;
}

export const mlSummaryFile = (home: string) => join(home, 'lab', 'ml', 'meta', 'summary.json');

/** A failed build is tried again an hour later, not every pass. */
const RETRY_MS = 3_600_000;
let lastFailure: number | null = null;

/**
 * Builds the summary after a fresh Parquet build, or when the file is missing (a new install,
 * or an update that brings the stage). Returns whether a build ran and how it went.
 */
export async function refreshMlSummary(
  job: MlSummaryJob,
  parquetBuilt: boolean,
  log?: (line: string) => void,
  now: () => number = Date.now,
): Promise<'built' | 'failed' | 'skipped'> {
  const missing = await stat(job.file).then(
    () => false,
    () => true,
  );
  if (!parquetBuilt && !missing) return 'skipped';
  if (!parquetBuilt && lastFailure !== null && now() - lastFailure < RETRY_MS) return 'skipped';
  const result = await job.build();
  if (result.code === 0) {
    lastFailure = null;
    log?.(`lab ml summary: ${result.tail.at(-1) ?? 'written'}`);
    return 'built';
  }
  lastFailure = now();
  log?.(`lab ml summary failed: ${result.tail.slice(-3).join(' | ')}`);
  return 'failed';
}

/** summary.json's content for the status push, or null when there is none or it doesn't parse. */
export async function readMlSummary(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** Tests reset the retry clock. */
export function resetMlSummaryRetry() {
  lastFailure = null;
}
