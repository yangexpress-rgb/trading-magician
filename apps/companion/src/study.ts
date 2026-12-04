import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { CLOUD_ONLY_TABLES, RESEARCH_EXPORT_TABLES } from '@tm/db';
import {
  evaluateBar,
  PassBar,
  STUDY_ONE_RESULTS,
  StudyRegisterUpload,
  StudyResultsUpload,
} from '@tm/domain';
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
  const parsed: unknown = JSON.parse(raw);
  // A flow-signals P2 result file (`flow-eval` / `flow-eval-short`) becomes STUDY-1's results.
  const json =
    kind === 'study_results' && isFlowEvalFile(parsed) ? studyOneFromFlowEval(parsed) : parsed;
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
): Promise<{
  pushId: string;
  duplicate: boolean;
  key: string;
  actuals?: Record<string, Record<string, number | null>>;
}> {
  const { payload, clientKey } = await readStudyFile(kind, path);
  if (kind === 'study_results') {
    const problem = localVerdictProblem(payload as StudyResultsUpload);
    if (problem) throw new Error(problem);
  }
  const reply = await client.push(kind, clientKey, payload);
  const actuals =
    'outcome' in payload && payload.outcome === 'completed' ? payload.actuals : undefined;
  return { ...reply, key: payload.key, ...(actuals ? { actuals } : {}) };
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

// ---------------------------------------------------------------------------
// STUDY-1 from the flow-signals P2 result file (N568 follow-up)

type Gap = { gap: number | null; t: number | null } | (number | null)[];
interface FlowEvalHorizon {
  main: { raw: Gap; controlled: Gap };
  pass: { materiality: boolean; direction: boolean; survival: boolean; significance: boolean };
}
interface FlowEvalFile {
  madeAt?: string;
  definitions: {
    id?: string;
    definition?: { id: string };
    byHorizon: Record<string, FlowEvalHorizon>;
    passes: boolean;
  }[];
}

export function isFlowEvalFile(v: unknown): v is FlowEvalFile {
  return (
    typeof v === 'object' &&
    v !== null &&
    !('outcome' in v) &&
    Array.isArray((v as { definitions?: unknown }).definitions) &&
    (v as { definitions: unknown[] }).definitions.every(
      (d) => typeof d === 'object' && d !== null && 'byHorizon' in d,
    )
  );
}

/** [gap, t] from either file shape: the full file keeps objects, the short one arrays. */
const gapOf = (g: Gap): [number | null, number | null] =>
  Array.isArray(g) ? [g[0] ?? null, g[1] ?? null] : [g.gap, g.t];

function actualsOf(def: FlowEvalFile['definitions'][number]) {
  const out: Record<string, Record<string, number | null>> = {};
  for (const k of ['5', '10']) {
    const h = def.byHorizon[k];
    if (!h) throw new Error(`The result file has no ${k}-day horizon`);
    const [rawGap, rawT] = gapOf(h.main.raw);
    const [controlledGap, controlledT] = gapOf(h.main.controlled);
    out[`${k}d`] = {
      raw_gap: rawGap,
      controlled_gap: controlledGap,
      controlled_t: controlledT,
      raw_t: rawT,
    };
  }
  return out;
}

/**
 * STUDY-1's results upload with the evaluation's own numbers in place of the
 * report's printed ones: the bar actuals, each condition as the study code
 * judged it, and the two sensitivity lines. Everything else is STUDY-1's
 * record as written.
 */
export function studyOneFromFlowEval(file: FlowEvalFile): StudyResultsUpload {
  const base = STUDY_ONE_RESULTS as Extract<StudyResultsUpload, { outcome: 'completed' }>;
  const byId = (id: string) => {
    const d = file.definitions.find((x) => (x.id ?? x.definition?.id) === id);
    if (!d) throw new Error(`The result file has no ${id} definition`);
    return d;
  };
  const primary = byId('primary');
  const flags = (k: string) => {
    const h = primary.byHorizon[k];
    if (!h) throw new Error(`The result file has no ${k}-day horizon`);
    const p = h.pass;
    return {
      materiality: p.materiality,
      direction: p.direction,
      survival: p.survival,
      significance: p.significance,
    };
  };
  const lines: Record<string, string> = {
    close85: 'Close location ≥ 0.85 (abnormal volume ≥ 1.5)',
    abn2: 'Abnormal volume ≥ 2.0 (close location ≥ 0.75)',
  };
  return {
    ...base,
    verdict: primary.passes ? 'met' : 'not_met',
    conditions: { '5d': flags('5'), '10d': flags('10') },
    actuals: actualsOf(primary),
    additions: base.additions.map((a) => {
      const id = Object.keys(lines).find((k) => lines[k] === a.label);
      if (!id) return a;
      const d = byId(id);
      return { ...a, actuals: actualsOf(d), verdict: d.passes ? 'met' : 'not_met' };
    }),
    execution: {
      ...base.execution,
      artefacts:
        `${base.execution.artefacts ?? ''} The bar actuals here were read from that result file${file.madeAt ? ` (made ${file.madeAt})` : ''}, as the evaluation wrote them.`.trim(),
    },
  };
}
