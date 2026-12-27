import { z } from 'zod';

/**
 * What the Studio's companion adds to its check-in for Patterns › Setup (N909, spec §2 "The host
 * reports the state"): for each job it times, the last start and end, the result in one line and
 * whether it is running; the switches it reads from its own files; what it knows of data sets the
 * cloud has no other word on; and its free disk. No key, password, token or file path goes in it:
 * every line passes through `plainLine` before it is sent and again when it is shown.
 */

const iso = z.iso.datetime({ offset: true });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = (max: number) => z.string().max(max);

export const SETUP_REPORT_MAX_JOBS = 80;

/** How many runs of a job are kept and shown (spec v1 §3.2: "its last 14 runs"). */
export const SETUP_RUNS_KEPT = 14;

/** One finished or running run of a job (N911). */
export const SetupRun = z.object({
  start: iso,
  end: iso.nullable(),
  /** null while it runs. */
  ok: z.boolean().nullable(),
  result: text(240).nullable(),
});
export type SetupRun = z.infer<typeof SetupRun>;

export const SetupReportJob = z.object({
  /** A row of SETUP_JOBS. */
  id: z.string().regex(/^[a-z0-9.-]{1,60}$/),
  start: iso.nullable(),
  end: iso.nullable(),
  ok: z.boolean().nullable(),
  running: z.boolean().optional(),
  result: text(240).nullable(),
  /** N911: the runs since the companion started, newest first (the app keeps them past a restart). */
  recent: z.array(SetupRun).max(SETUP_RUNS_KEPT).optional(),
});
export type SetupReportJob = z.infer<typeof SetupReportJob>;

export const SetupReportSwitch = z.object({
  id: z.string().regex(/^[a-z0-9._-]{1,60}$/),
  value: text(80),
  /** When it was last changed, when the host knows. */
  since: iso.nullable(),
});
export type SetupReportSwitch = z.infer<typeof SetupReportSwitch>;

export const SetupReportData = z.object({
  id: z.string().regex(/^[a-z0-9._-]{1,60}$/),
  firstDay: day.nullable().optional(),
  lastDay: day.nullable().optional(),
  rows: z.number().int().min(0).nullable().optional(),
  bytes: z.number().int().min(0).nullable().optional(),
  version: text(80).nullable().optional(),
  updatedAt: iso.nullable().optional(),
  note: text(240).nullable().optional(),
});
export type SetupReportData = z.infer<typeof SetupReportData>;

export const SetupReport = z.object({
  madeAt: iso,
  /** When this companion process started: "since when" on the Studio card. */
  startedAt: iso.nullable(),
  jobs: z.array(SetupReportJob).max(SETUP_REPORT_MAX_JOBS),
  switches: z.array(SetupReportSwitch).max(40),
  data: z.array(SetupReportData).max(40),
  disk: z
    .object({ freeBytes: z.number().int().min(0), totalBytes: z.number().int().min(0) })
    .nullable(),
});
export type SetupReport = z.infer<typeof SetupReport>;

/**
 * One line with nothing private in it: a home-folder path becomes "~/…", an absolute path its last
 * part, and anything that looks like a key or token is dropped. Used on both sides.
 */
export function plainLine(line: string, max = 240): string {
  const out = line
    // macOS and Linux home folders name the user.
    .replace(/\/(?:Users|home)\/[^/\s'"]+((?:\/[^\s'"]*)?)/g, (_m, rest: string) => `~${rest}`)
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"]+/g, '~')
    // Keys, tokens and URLs with a password.
    .replace(/\b(?:tma|sk|pk|rk|ghp|gho|xox[abp])_[A-Za-z0-9_-]{8,}\b/g, '[hidden]')
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, (m) =>
      /^[0-9a-f]{40,64}$/.test(m) ? m : '[hidden]',
    )
    .replace(/(\w+:\/\/)[^:@/\s]+:[^@/\s]+@/g, '$1[hidden]@')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
