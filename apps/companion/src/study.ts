import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { CLOUD_ONLY_TABLES, RESEARCH_EXPORT_TABLES } from '@tm/db';
import { evaluateBar, PassBar, StudyRegisterUpload, StudyResultsUpload } from '@tm/domain';
import type { CompanionClient } from './api';

/**
 * Study records (brief v0.2 §6.1, N568, ADR 0156): the companion's two
 * uploads. A study file is JSON in the shape `StudyRegisterUpload` or
 * `StudyResultsUpload` (packages/domain/src/studies/schema.ts): that schema is
 * the whole interface. Before sending results the companion checks the
 * verdict against the bar in the file, so a mismatch is caught here first;
 * the cloud checks again against the bar it locked.
 */

export type StudyUploadKind = 'study_register' | 'study_results';

export async function readStudyFile(
  kind: StudyUploadKind,
  path: string,
): Promise<{ payload: StudyRegisterUpload | StudyResultsUpload; clientKey: string }> {
  const raw = await readFile(path, 'utf8');
  const json: unknown = JSON.parse(raw);
  const payload =
    kind === 'study_register' ? StudyRegisterUpload.parse(json) : StudyResultsUpload.parse(json);
  // The same file is the same upload; a changed file is a new one.
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
  return { payload, clientKey: `${kind}:${payload.key}:${digest}`.slice(0, 120) };
}

/** A local check of a results file whose bar is included: the verdict must follow from it. */
export function localVerdictProblem(payload: StudyResultsUpload): string | null {
  if (payload.outcome !== 'completed' || payload.bar === undefined) return null;
  const bar = PassBar.safeParse(payload.bar);
  if (!bar.success) return 'The file’s bar is not a valid pass bar';
  const computed = evaluateBar(bar.data, payload.actuals).verdict;
  return computed === payload.verdict
    ? null
    : `The file says ${payload.verdict} but its own bar gives ${computed}`;
}

export async function sendStudyUpload(
  client: CompanionClient,
  kind: StudyUploadKind,
  path: string,
): Promise<{ pushId: string; duplicate: boolean; key: string }> {
  const { payload, clientKey } = await readStudyFile(kind, path);
  if (kind === 'study_results') {
    const problem = localVerdictProblem(payload as StudyResultsUpload);
    if (problem) throw new Error(problem);
  }
  const reply = await client.push(kind, clientKey, payload);
  return { ...reply, key: payload.key };
}

/** The data move's listing (§8 check 5): what it copies here, and what stays in the cloud. */
export function dataMoveListing(): { copied: readonly string[]; cloudOnly: readonly string[] } {
  return { copied: RESEARCH_EXPORT_TABLES, cloudOnly: CLOUD_ONLY_TABLES };
}

/** Waits for the cloud to apply (or refuse) one push: open pushes are the unapplied and the refused. */
export async function waitForPush(
  client: Pick<CompanionClient, 'openPushes'>,
  pushId: string,
  options: { tries?: number; everyMs?: number } = {},
): Promise<{ state: 'applied' | 'refused' | 'waiting'; error?: string }> {
  for (let i = 0; i < (options.tries ?? 24); i += 1) {
    const open = (await client.openPushes()).find((p) => p.id === pushId);
    if (!open) return { state: 'applied' };
    if (open.error) return { state: 'refused', error: open.error };
    await new Promise((r) => setTimeout(r, options.everyMs ?? 5_000));
  }
  return { state: 'waiting' };
}
