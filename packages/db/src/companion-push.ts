import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import {
  LabEventUpdatePush,
  LabLockboxResultPush,
  LabRunResultPush,
  LabRunStatePush,
  LabStatusPush,
  MarketStoreCoveragePush,
  OutlookOutcomePush,
  OutlookSnapshotPush,
  StudyRegisterUpload,
  StudyResultsUpload,
} from '@tm/domain';
import { z } from 'zod';
import type { Database, Transaction } from './client';
import { sharedFeedOwner } from './feed-sharing';
import { applyMarketStoreCoverage } from './market-store';
import { saveFactorCoverageReport, type FactorCoverageReport } from './patterns';
import { applyStudyRegister, applyStudyResults, StudyRefused } from './studies';
import {
  judgeOutlookBars,
  OutlookRefused,
  storeOutlookOutcome,
  storeOutlookSnapshot,
} from './index-outlook';
import {
  applyLabLockboxResult,
  applyLabRunResult,
  applyLabRunState,
  applyLabStatus,
  LabRefused,
} from './lab';
import { applyLabEventUpdate } from './lab-events-saved';
import {
  agentConnections,
  companionPushes,
  instruments,
  mlModelRuns,
  mlModels,
  mlPredictions,
  researchCompanions,
} from './schema';

/**
 * The Local Companion's Frozen Output pushes (ADR 0117, S2 step 3a).
 *
 * The companion trains on its own computer against a local mirror of the
 * cloud's model registry, then pushes each new run (with its predictions),
 * evaluation and report. The web app only queues a push, as the person who
 * paired the companion; the worker applies it with its own login, after
 * checking the pairing still stands and is the producer's (O216). A run keeps
 * the id the companion gave it, so the evaluation it pushes later points at
 * the same run in the cloud. Applying is idempotent: a prediction date that
 * already has an active run is never rewritten.
 */

export const COMPANION_PUSH_KINDS = [
  'ml_run',
  'ml_evaluation',
  'ml_report',
  'pattern_scan_result',
  'pattern_decay',
  'factor_coverage_report',
  /** Study records (brief v0.2 §6.1, N568): before the run, and after it. */
  'study_register',
  'study_results',
  /** Pattern Lab's host and data status (N740, ADR 0205). */
  'lab_status',
  /** A discovery run's state, on each change (P1, N744, ADR 0208). */
  'lab_run_state',
  'lab_run_result',
  'lab_lockbox_result',
  /** Daily index outlook: a frozen snapshot, and what the session did (N794, ADR 0215). */
  'index_outlook_snapshot',
  'index_outlook_outcome',
  /** The Mac Studio market-data store's coverage summary (ADR 0223, spec rule L4, N816). */
  'market_store_coverage',
  /** A saved event's lockbox count and answer, and its forward record (N974, ADR 0248). */
  'lab_event_update',
] as const;
export type CompanionPushKind = (typeof COMPANION_PUSH_KINDS)[number];

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uuid = z.uuid();

/** A lab run serves about a month: ~23 days × ~505 members (ADR 0212). */
export const ML_RUN_MAX_PREDICTIONS = 30_000;

export const MlRunPush = z.object({
  run: z.object({
    id: uuid,
    modelKey: z.string().min(1).max(80),
    predictionDate: day,
    trainingStart: day,
    trainingEnd: day,
    maxLabelEnd: day,
    rowsTrained: z.number().int().min(0),
    crossSections: z.number().int().min(0),
    hyperparams: z.record(z.string(), z.unknown()),
    coefficients: z.record(z.string(), z.number().nullable()),
    codeVersion: z.string().min(1).max(120),
    /**
     * A lab run's last served day (ADR 0212): one fitted model scores every day
     * from predictionDate to servesTo, each prediction with its own date.
     */
    servesTo: day.optional(),
  }),
  /**
   * [instrumentId, score] for each scored member on the prediction date, or
   * [instrumentId, score, asOf] for a run that serves a range (ADR 0212).
   */
  predictions: z
    .array(z.union([z.tuple([uuid, z.number()]), z.tuple([uuid, z.number(), day])]))
    .max(ML_RUN_MAX_PREDICTIONS),
});
export type MlRunPush = z.infer<typeof MlRunPush>;

export const MlEvaluationPush = z.object({
  modelRunId: uuid,
  asOf: day,
  ic: z.number().nullable(),
  universeSize: z.number().int().min(0),
  predicted: z.number().int().min(0),
  labelled: z.number().int().min(0),
  decileSpread: z.number().nullable(),
});
export type MlEvaluationPush = z.infer<typeof MlEvaluationPush>;

export const MlReportPush = z.object({
  id: uuid,
  modelKey: z.string().min(1).max(80),
  markdown: z.string().max(1_000_000),
  summary: z.record(z.string(), z.unknown()),
  codeVersion: z.string().min(1).max(120),
});
export type MlReportPush = z.infer<typeof MlReportPush>;

const OCCURRENCE_FIELDS = [
  uuid,
  day,
  z.enum(['discovery', 'holdout']),
  z.boolean(),
  z.number(),
  z.number(),
  z.number(),
] as const;
/** Offsets −9 to +60 (N499). */
const EVENT_PATH_MAX = 70;

/**
 * A pattern scan the companion ran (ADR 0120): the scan's outcome and its
 * finalists with their discovery and holdout occurrences, as the miner wrote
 * them into the companion's store.
 */
export const PatternScanResultPush = z.object({
  scan: z.object({
    id: uuid,
    status: z.enum(['done', 'failed']),
    error: z.string().max(500).nullable(),
    candidatesTested: z.number().int().min(0).nullable(),
    finalists: z.number().int().min(0).nullable(),
    verified: z.number().int().min(0).nullable(),
    effective: z.record(z.string(), z.unknown()).nullable(),
    codeVersion: z.string().max(120).nullable(),
    seconds: z.number().min(0).nullable(),
  }),
  patterns: z
    .array(
      z.object({
        id: uuid,
        rank: z.number().int().min(1),
        rule: z.array(z.unknown()),
        stats: z.record(z.string(), z.unknown()),
        status: z.enum(['candidate', 'verified']),
        /**
         * [instrumentId, asOf, window, hit, maxRunup, maxDrawdown, forwardReturn, path?]; the
         * path is the occurrence's event-study returns (N499), empty when the store lacked its day.
         */
        occurrences: z
          .array(
            z.union([
              z.tuple([...OCCURRENCE_FIELDS]),
              z.tuple([...OCCURRENCE_FIELDS, z.array(z.number().nullable()).max(EVENT_PATH_MAX)]),
            ]),
          )
          .max(50_000),
      }),
    )
    .max(200),
  /**
   * One part of a scan too large for one push (N350): its patterns and occurrences go in, and
   * the scan stays as it is until the last part (no `partial`) sets its outcome.
   */
  partial: z.boolean().optional(),
});
export type PatternScanResultPush = z.infer<typeof PatternScanResultPush>;

/**
 * A Verified pattern re-scored on the companion (ADR 0121): its live
 * ("fresh") occurrences since the cloud's last score, and, on the last part,
 * its new decay state. A pattern with many new occurrences is sent in parts.
 */
export const PatternDecayPush = z.object({
  patternId: uuid,
  /** [instrumentId, asOf, hit, maxRunup, maxDrawdown, forwardReturn] */
  occurrences: z
    .array(z.tuple([uuid, day, z.boolean(), z.number(), z.number(), z.number()]))
    .max(20_000),
  /** Present on the last part only. */
  state: z
    .object({
      /** Null while a pattern has too few fresh occurrences to judge (N352): still a score. */
      decayState: z.enum(['holding', 'weakening', 'broken']).nullable(),
      decayStats: z.record(z.string(), z.unknown()),
      lastScored: day,
    })
    .optional(),
});
export type PatternDecayPush = z.infer<typeof PatternDecayPush>;

/**
 * The factor store's coverage report as the companion made it (N499), shown on
 * the Patterns page in place of the cloud's copy while research runs there.
 */
export const FactorCoverageReportPush = z.object({
  madeAt: z.iso.datetime({ offset: true }),
  report: z.object({
    rows: z.number().int().min(0),
    days: z.number().int().min(0),
    first: day.nullable(),
    last: day.nullable(),
    instruments: z.number().int().min(0),
    tableBytes: z.number().min(0),
    factors: z
      .array(
        z.object({
          factor: z.string().min(1).max(80),
          firstAny: day.nullable(),
          firstCross: day.nullable(),
          last: day.nullable(),
          known: z.number().int().min(0),
          days: z.number().int().min(0),
        }),
      )
      .max(500),
    categories: z
      .array(
        z.object({
          category: z.string().min(1).max(40),
          firstAny: day.nullable(),
          firstCross: day.nullable(),
          factors: z.number().int().min(0),
          factorsWithData: z.number().int().min(0),
        }),
      )
      .max(50),
  }),
});
export type FactorCoverageReportPush = z.infer<typeof FactorCoverageReportPush>;

export const PUSH_SCHEMAS = {
  ml_run: MlRunPush,
  ml_evaluation: MlEvaluationPush,
  ml_report: MlReportPush,
  pattern_scan_result: PatternScanResultPush,
  pattern_decay: PatternDecayPush,
  factor_coverage_report: FactorCoverageReportPush,
  study_register: StudyRegisterUpload,
  study_results: StudyResultsUpload,
  lab_status: LabStatusPush,
  lab_run_state: LabRunStatePush,
  lab_run_result: LabRunResultPush,
  lab_lockbox_result: LabLockboxResultPush,
  index_outlook_snapshot: OutlookSnapshotPush,
  index_outlook_outcome: OutlookOutcomePush,
  market_store_coverage: MarketStoreCoveragePush,
  lab_event_update: LabEventUpdatePush,
} as const;

export interface PushSummary {
  id: string;
  kind: string;
  clientKey: string;
  receivedAt: string;
  appliedAt: string | null;
  result: unknown;
  error: string | null;
}

/** Queues one push, once: a repeated client key returns the first push. */
export async function queueCompanionPush(
  tx: Transaction,
  who: { connectionId: string; userId: string },
  input: { kind: CompanionPushKind; clientKey: string; payload: unknown },
): Promise<{ id: string; duplicate: boolean }> {
  const [row] = await tx
    .insert(companionPushes)
    .values({
      connectionId: who.connectionId,
      userId: who.userId,
      kind: input.kind,
      clientKey: input.clientKey,
      payload: input.payload,
    })
    .onConflictDoNothing({ target: [companionPushes.connectionId, companionPushes.clientKey] })
    .returning({ id: companionPushes.id });
  if (row) return { id: row.id, duplicate: false };
  const [existing] = await tx
    .select({ id: companionPushes.id })
    .from(companionPushes)
    .where(
      and(
        eq(companionPushes.connectionId, who.connectionId),
        eq(companionPushes.clientKey, input.clientKey),
      ),
    );
  if (!existing) throw new Error('companion push vanished');
  return { id: existing.id, duplicate: true };
}

/** A companion's pushes, newest first, optionally only those received after `after`. */
export async function listCompanionPushes(
  tx: Transaction,
  connectionId: string,
  options: { limit?: number; pendingOrFailed?: boolean } = {},
): Promise<PushSummary[]> {
  const rows = await tx
    .select()
    .from(companionPushes)
    .where(
      and(
        eq(companionPushes.connectionId, connectionId),
        options.pendingOrFailed
          ? sql`(${companionPushes.appliedAt} is null or ${companionPushes.error} is not null)`
          : undefined,
      ),
    )
    .orderBy(desc(companionPushes.receivedAt))
    .limit(options.limit ?? 100);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    clientKey: r.clientKey,
    receivedAt: r.receivedAt.toISOString(),
    appliedAt: r.appliedAt?.toISOString() ?? null,
    result: r.result,
    error: r.error,
  }));
}

export interface CompanionMlModel {
  id: string;
  modelKey: string;
  name: string;
  universe: string;
  featureSet: unknown;
  featureSetVersion: number;
  label: unknown;
  algorithm: string;
  status: string;
  snapshotsFrom: string;
  availability: unknown;
}

export interface CompanionMlRun {
  id: string;
  modelId: string;
  runNo: number;
  predictionDate: string;
  trainingStart: string;
  trainingEnd: string;
  maxLabelEnd: string;
  rowsTrained: number;
  crossSections: number;
  hyperparams: unknown;
  coefficients: unknown;
  codeVersion: string;
  source: string;
  createdAt: string;
}

/** The model registry and every active run, for the companion's local mirror. */
export async function companionMlState(
  tx: Transaction,
): Promise<{ models: CompanionMlModel[]; runs: CompanionMlRun[] }> {
  const models = await tx
    .select({
      id: mlModels.id,
      modelKey: mlModels.modelKey,
      name: mlModels.name,
      universe: mlModels.universe,
      featureSet: mlModels.featureSet,
      featureSetVersion: mlModels.featureSetVersion,
      label: mlModels.label,
      algorithm: mlModels.algorithm,
      status: mlModels.status,
      snapshotsFrom: mlModels.snapshotsFrom,
      availability: mlModels.availability,
    })
    .from(mlModels)
    // Lab series (ADR 0212) are not trained by the companion's ridge trainer: keep them out of its mirror.
    .where(eq(mlModels.source, 'registry'))
    .orderBy(asc(mlModels.modelKey));
  const registry = models.map((m) => m.id);
  const runs = await tx
    .select({
      id: mlModelRuns.id,
      modelId: mlModelRuns.modelId,
      runNo: mlModelRuns.runNo,
      predictionDate: mlModelRuns.predictionDate,
      trainingStart: mlModelRuns.trainingStart,
      trainingEnd: mlModelRuns.trainingEnd,
      maxLabelEnd: mlModelRuns.maxLabelEnd,
      rowsTrained: mlModelRuns.rowsTrained,
      crossSections: mlModelRuns.crossSections,
      hyperparams: mlModelRuns.hyperparams,
      coefficients: mlModelRuns.coefficients,
      codeVersion: mlModelRuns.codeVersion,
      source: mlModelRuns.source,
      createdAt: mlModelRuns.createdAt,
    })
    .from(mlModelRuns)
    .where(
      and(
        eq(mlModelRuns.status, 'active'),
        registry.length > 0 ? inArray(mlModelRuns.modelId, registry) : sql`false`,
      ),
    )
    .orderBy(asc(mlModelRuns.modelId), asc(mlModelRuns.predictionDate));
  return { models, runs: runs.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) };
}

/** One run's predictions, as [instrumentId, score]. */
export async function companionRunPredictions(
  tx: Transaction,
  runId: string,
): Promise<[string, number][]> {
  const rows = await tx
    .select({ instrumentId: mlPredictions.instrumentId, score: mlPredictions.score })
    .from(mlPredictions)
    .where(eq(mlPredictions.modelRunId, runId))
    .orderBy(asc(mlPredictions.instrumentId));
  return rows.map((r) => [r.instrumentId, Number(r.score)]);
}

// ---------------------------------------------------------------------------
// Applying (the worker, with its own login)

export class PushRefused extends Error {}

interface Pending {
  id: string;
  connectionId: string;
  userId: string;
  kind: string;
  payload: unknown;
}

async function companionLabel(tx: Transaction, connectionId: string): Promise<string> {
  const [row] = await tx
    .select({ version: researchCompanions.version, platform: researchCompanions.platform })
    .from(researchCompanions)
    .where(eq(researchCompanions.connectionId, connectionId));
  return row ? `Local companion ${row.version} (${row.platform})` : 'Local companion';
}

async function modelByKey(tx: Transaction, key: string): Promise<{ id: string; source: string }> {
  const [model] = await tx
    .select({ id: mlModels.id, status: mlModels.status, source: mlModels.source })
    .from(mlModels)
    .where(eq(mlModels.modelKey, key));
  if (!model) throw new PushRefused(`No model ${key}`);
  if (model.status !== 'registered') throw new PushRefused(`Model ${key} is retired`);
  return { id: model.id, source: model.source };
}

async function modelIdByKey(tx: Transaction, key: string): Promise<string> {
  return (await modelByKey(tx, key)).id;
}

/** An active run of the model already serving a day in [from, to], if any. */
async function servedWithin(tx: Transaction, modelId: string, from: string, to: string) {
  const [served] = await tx
    .select({ id: mlModelRuns.id, runNo: mlModelRuns.runNo })
    .from(mlModelRuns)
    .where(
      and(
        eq(mlModelRuns.modelId, modelId),
        eq(mlModelRuns.status, 'active'),
        sql`${mlModelRuns.predictionDate} <= ${to}`,
        sql`coalesce(${mlModelRuns.servesTo}, ${mlModelRuns.predictionDate}) >= ${from}`,
      ),
    );
  return served;
}

async function insertPredictions(
  tx: Transaction,
  research: Database,
  modelId: string,
  runId: string,
  rows: [string, number, string][],
) {
  // Each date is frozen in the Research Store before its predictions exist (ADR 0115).
  for (const asOf of [...new Set(rows.map((r) => r[2]))].sort())
    await research.execute(
      sql`insert into ml_frozen_as_of (model_id, as_of) values (${modelId}, ${asOf}) on conflict do nothing`,
    );
  for (let i = 0; i < rows.length; i += 1000) {
    await tx.insert(mlPredictions).values(
      rows.slice(i, i + 1000).map(([instrumentId, score, asOf]) => ({
        modelRunId: runId,
        instrumentId,
        asOf,
        score,
      })),
    );
  }
}

async function applyRun(
  tx: Transaction,
  research: Database,
  push: Pending,
  payload: MlRunPush,
): Promise<Record<string, unknown>> {
  const { run } = payload;
  const model = await modelByKey(tx, run.modelKey);
  const modelId = model.id;
  const lab = model.source === 'lab';
  const servesTo = run.servesTo ?? run.predictionDate;
  if (servesTo < run.predictionDate)
    throw new PushRefused('servesTo is before the prediction date');
  if (!lab && servesTo !== run.predictionDate)
    throw new PushRefused('Only lab series serve a date range');
  const predictions = payload.predictions.map((p): [string, number, string] => [
    p[0],
    p[1],
    p[2] ?? run.predictionDate,
  ]);
  if (predictions.some(([, , d]) => d < run.predictionDate || d > servesTo))
    throw new PushRefused("A prediction date is outside the run's range");
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ml_model_run:${modelId}`}))`);
  // Former members priced by ticker in Pattern Lab have no app instrument: their
  // scores are left out for lab series (ADR 0212); registry runs must name known ones.
  const ids = [...new Set(predictions.map(([iid]) => iid))];
  const known = new Set(
    ids.length === 0
      ? []
      : (
          await tx
            .select({ id: instruments.id })
            .from(instruments)
            .where(inArray(instruments.id, ids))
        ).map((r) => r.id),
  );
  if (!lab && known.size !== ids.length)
    throw new PushRefused('Predictions name unknown instruments');
  const usable = predictions.filter(([iid]) => known.has(iid));
  const unknown = predictions.length - usable.length;
  const [same] = await tx
    .select({
      id: mlModelRuns.id,
      runNo: mlModelRuns.runNo,
      modelId: mlModelRuns.modelId,
      predictionDate: mlModelRuns.predictionDate,
      servesTo: mlModelRuns.servesTo,
      status: mlModelRuns.status,
    })
    .from(mlModelRuns)
    .where(eq(mlModelRuns.id, run.id));
  if (same) {
    const stored = same.servesTo ?? same.predictionDate;
    if (
      !lab ||
      same.status !== 'active' ||
      same.modelId !== modelId ||
      same.predictionDate !== run.predictionDate ||
      servesTo <= stored
    )
      return { runNo: same.runNo, skipped: 'already applied' };
    // Daily operation (§8): the month's run scores each new day. Days already
    // stored are never rewritten; only later days are added.
    const fromNext = usable.filter(([, , d]) => d > stored);
    const clash = await servedWithin(
      tx,
      modelId,
      fromNext.map((p) => p[2]).sort()[0] ?? servesTo,
      servesTo,
    );
    if (clash && clash.id !== run.id)
      return { skipped: 'date already served', servedBy: clash.id, runNo: clash.runNo };
    await insertPredictions(tx, research, modelId, run.id, fromNext);
    await tx.update(mlModelRuns).set({ servesTo }).where(eq(mlModelRuns.id, run.id));
    return { runNo: same.runNo, extendedTo: servesTo, predictions: fromNext.length, unknown };
  }
  const served = await servedWithin(tx, modelId, run.predictionDate, servesTo);
  if (served) return { skipped: 'date already served', servedBy: served.id, runNo: served.runNo };
  const [next] = await tx
    .select({ n: sql<number>`coalesce(max(${mlModelRuns.runNo}), 0) + 1` })
    .from(mlModelRuns)
    .where(eq(mlModelRuns.modelId, modelId));
  const runNo = Number(next?.n ?? 1);
  if (usable.length === 0)
    await research.execute(
      sql`insert into ml_frozen_as_of (model_id, as_of) values (${modelId}, ${run.predictionDate}) on conflict do nothing`,
    );
  await tx.insert(mlModelRuns).values({
    id: run.id,
    modelId,
    runNo,
    predictionDate: run.predictionDate,
    servesTo: run.servesTo ?? null,
    trainingStart: run.trainingStart,
    trainingEnd: run.trainingEnd,
    maxLabelEnd: run.maxLabelEnd,
    rowsTrained: run.rowsTrained,
    crossSections: run.crossSections,
    hyperparams: run.hyperparams,
    coefficients: run.coefficients,
    codeVersion: run.codeVersion,
    source: 'companion',
    sourceDetail: await companionLabel(tx, push.connectionId),
  });
  await insertPredictions(tx, research, modelId, run.id, usable);
  return lab
    ? { runNo, predictions: usable.length, unknown }
    : { runNo, predictions: usable.length };
}

async function applyEvaluation(
  tx: Transaction,
  research: Database,
  payload: MlEvaluationPush,
): Promise<Record<string, unknown>> {
  const [run] = await tx
    .select({ id: mlModelRuns.id, predictionDate: mlModelRuns.predictionDate })
    .from(mlModelRuns)
    .where(eq(mlModelRuns.id, payload.modelRunId));
  if (!run) throw new PushRefused('No such model run (push the run first)');
  if (run.predictionDate !== payload.asOf)
    throw new PushRefused('Evaluation date is not the run date');
  const rows = await research.execute(sql`
    insert into ml_evaluation (model_run_id, as_of, ic, universe_size, predicted, labelled, decile_spread)
    values (${payload.modelRunId}, ${payload.asOf}, ${payload.ic}, ${payload.universeSize},
            ${payload.predicted}, ${payload.labelled}, ${payload.decileSpread})
    on conflict do nothing
    returning model_run_id`);
  return rows.length > 0 ? { evaluated: payload.asOf } : { skipped: 'already evaluated' };
}

async function applyReport(
  tx: Transaction,
  research: Database,
  payload: MlReportPush,
): Promise<Record<string, unknown>> {
  const modelId = await modelIdByKey(tx, payload.modelKey);
  const rows = await research.execute(sql`
    insert into ml_report (id, model_id, markdown, summary, code_version)
    values (${payload.id}, ${modelId}, ${payload.markdown}, ${JSON.stringify(payload.summary)}::jsonb,
            ${payload.codeVersion})
    on conflict do nothing
    returning id`);
  return rows.length > 0 ? { report: payload.id } : { skipped: 'already applied' };
}

/**
 * Writes a scan the companion ran into the cloud's Research Store, once: only
 * a scan the companion claimed (still `running`) takes a result, so a repeat,
 * or a scan the cloud's own miner finished, is skipped.
 */
async function applyPatternScan(
  research: Database,
  payload: PatternScanResultPush,
): Promise<Record<string, unknown>> {
  const { scan, patterns, partial } = payload;
  return research.transaction(async (rtx) => {
    const [row] = await rtx.execute<{ user_id: string; status: string }>(sql`
      select user_id::text, status from pattern_scan where id = ${scan.id} for update`);
    if (!row) throw new PushRefused('No such pattern scan');
    // A scan released back to the queue while its companion was away (ADR 0121) still takes the result.
    if (row.status !== 'running' && row.status !== 'queued')
      return { skipped: `scan already ${row.status}` };
    for (const p of patterns) {
      await rtx.execute(sql`
        insert into pattern (id, scan_id, user_id, rank, rule, stats, status)
        values (${p.id}, ${scan.id}, ${row.user_id}, ${p.rank}, ${JSON.stringify(p.rule)}::jsonb,
                ${JSON.stringify(p.stats)}::jsonb, ${p.status})
        on conflict (id) do nothing`);
      for (let i = 0; i < p.occurrences.length; i += 1000) {
        const chunk = p.occurrences.slice(i, i + 1000);
        await rtx.execute(sql`
          insert into pattern_occurrence (pattern_id, user_id, instrument_id, as_of, "window", hit,
                                          max_runup, max_drawdown, forward_return, path)
          select ${p.id}::uuid, ${row.user_id}::uuid, o.instrument_id, o.as_of, o.window, o.hit,
                 o.max_runup, o.max_drawdown, o.forward_return, o.path
          from jsonb_to_recordset(${JSON.stringify(
            chunk.map(([instrumentId, asOf, window, hit, runup, drawdown, forward, path]) => ({
              instrument_id: instrumentId,
              as_of: asOf,
              window,
              hit,
              max_runup: runup,
              max_drawdown: drawdown,
              forward_return: forward,
              path: path ?? null,
            })),
          )}::jsonb) as o(instrument_id uuid, as_of date, "window" text, hit boolean,
                          max_runup double precision, max_drawdown double precision,
                          forward_return double precision, path real[])
          on conflict do nothing`);
      }
    }
    if (partial) return { scan: scan.id, part: true, patterns: patterns.length };
    await rtx.execute(sql`
      update pattern_scan set status = ${scan.status}, error = ${scan.error},
        candidates_tested = ${scan.candidatesTested}, finalists = ${scan.finalists},
        verified = ${scan.verified},
        effective = ${scan.effective === null ? null : JSON.stringify(scan.effective)}::jsonb,
        code_version = ${scan.codeVersion}, seconds = ${scan.seconds}, finished_at = now()
      where id = ${scan.id}`);
    return { scan: scan.id, status: scan.status, patterns: patterns.length };
  });
}

async function applyPatternDecay(
  research: Database,
  payload: PatternDecayPush,
): Promise<Record<string, unknown>> {
  const { patternId, occurrences, state } = payload;
  return research.transaction(async (rtx) => {
    const [row] = await rtx.execute<{
      user_id: string;
      status: string;
      last_scored: string | null;
      decay_stats: Record<string, unknown> | null;
    }>(sql`
      select user_id::text, status, last_scored::text, decay_stats
      from pattern where id = ${patternId} for update`);
    if (!row) throw new PushRefused('No such pattern');
    if (row.status !== 'verified') return { skipped: 'pattern is not verified' };
    if (occurrences.length > 0) {
      await rtx.execute(sql`
        insert into pattern_occurrence (pattern_id, user_id, instrument_id, as_of, "window", hit,
                                        max_runup, max_drawdown, forward_return)
        select ${patternId}::uuid, ${row.user_id}::uuid, o.instrument_id, o.as_of, 'fresh', o.hit,
               o.max_runup, o.max_drawdown, o.forward_return
        from jsonb_to_recordset(${JSON.stringify(
          occurrences.map(([instrumentId, asOf, hit, runup, drawdown, forward]) => ({
            instrument_id: instrumentId,
            as_of: asOf,
            hit,
            max_runup: runup,
            max_drawdown: drawdown,
            forward_return: forward,
          })),
        )}::jsonb) as o(instrument_id uuid, as_of date, hit boolean, max_runup double precision,
                        max_drawdown double precision, forward_return double precision)
        on conflict do nothing`);
    }
    if (!state) return { pattern: patternId, occurrences: occurrences.length };
    // An older score never replaces a newer one.
    if (row.last_scored !== null && row.last_scored > state.lastScored)
      return { pattern: patternId, occurrences: occurrences.length, skipped: 'scored since' };
    // A re-verify asked for in the cloud after the companion read the pattern stays asked for.
    const stats: Record<string, unknown> = { ...state.decayStats };
    const asked = row.decay_stats?.reverifyRequestedAt;
    const answered = (stats.reverify as { requestedAt?: unknown } | undefined)?.requestedAt;
    if (asked !== undefined && asked !== answered) stats.reverifyRequestedAt = asked;
    else delete stats.reverifyRequestedAt;
    await rtx.execute(sql`
      update pattern set decay_state = ${state.decayState}, decay_stats = ${JSON.stringify(stats)}::jsonb,
        last_scored = ${state.lastScored}
      where id = ${patternId}`);
    return {
      pattern: patternId,
      occurrences: occurrences.length,
      state: state.decayState,
      lastScored: state.lastScored,
    };
  });
}

/**
 * Applies waiting pushes, oldest first, each in its own Core transaction.
 * Returns what happened to each. A refused push records why and is not
 * retried; an unexpected error is left for the next pass.
 */
export async function applyCompanionPushes(options: {
  core: Database;
  research: Database;
  limit?: number;
}): Promise<{ id: string; kind: string; result?: unknown; error?: string }[]> {
  const out: { id: string; kind: string; result?: unknown; error?: string }[] = [];
  for (let i = 0; i < (options.limit ?? 50); i += 1) {
    const done = await options.core.transaction(async (tx) => {
      const [push] = await tx
        .select({
          id: companionPushes.id,
          connectionId: companionPushes.connectionId,
          userId: companionPushes.userId,
          kind: companionPushes.kind,
          payload: companionPushes.payload,
          receivedAt: companionPushes.receivedAt,
        })
        .from(companionPushes)
        .where(and(isNull(companionPushes.appliedAt), isNull(companionPushes.error)))
        .orderBy(asc(companionPushes.receivedAt), asc(companionPushes.id))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!push) return null;
      const finish = async (result: Record<string, unknown> | null, error: string | null) => {
        await tx
          .update(companionPushes)
          .set({ appliedAt: error ? null : sql`now()`, result, error })
          .where(eq(companionPushes.id, push.id));
        return { id: push.id, kind: push.kind, ...(error ? { error } : { result }) };
      };
      try {
        // A savepoint, so a refused push is recorded while its writes are undone.
        const result = await tx.transaction(async (sp) => {
          const producer = await sharedFeedOwner(sp);
          if (producer !== push.userId) {
            throw new PushRefused(
              'Only the research producer’s companion may publish shared research',
            );
          }
          // The pairing is read as its owner (row-level security).
          await sp.execute(sql`select set_config('app.user_id', ${push.userId}, true)`);
          const [conn] = await sp
            .select({ scope: agentConnections.scope, revokedAt: agentConnections.revokedAt })
            .from(agentConnections)
            .where(eq(agentConnections.id, push.connectionId));
          if (!conn || conn.scope !== 'research_sync' || conn.revokedAt) {
            throw new PushRefused('The companion was unpaired before this push was applied');
          }
          let applied: Record<string, unknown>;
          if (push.kind === 'ml_run') {
            applied = await applyRun(sp, options.research, push, MlRunPush.parse(push.payload));
          } else if (push.kind === 'ml_evaluation') {
            applied = await applyEvaluation(
              sp,
              options.research,
              MlEvaluationPush.parse(push.payload),
            );
          } else if (push.kind === 'ml_report') {
            applied = await applyReport(sp, options.research, MlReportPush.parse(push.payload));
          } else if (push.kind === 'pattern_scan_result') {
            applied = await applyPatternScan(
              options.research,
              PatternScanResultPush.parse(push.payload),
            );
          } else if (push.kind === 'pattern_decay') {
            applied = await applyPatternDecay(
              options.research,
              PatternDecayPush.parse(push.payload),
            );
          } else if (push.kind === 'factor_coverage_report') {
            const payload = FactorCoverageReportPush.parse(push.payload);
            const madeAt = new Date(payload.madeAt);
            await saveFactorCoverageReport(options.research, {
              report: payload.report as FactorCoverageReport,
              madeAt,
              source: await companionLabel(sp, push.connectionId),
            });
            applied = { coverage: payload.report.rows, madeAt: payload.madeAt };
          } else if (push.kind === 'study_register') {
            applied = await applyStudyRegister(
              options.research,
              StudyRegisterUpload.parse(push.payload),
              await companionLabel(sp, push.connectionId),
            );
          } else if (push.kind === 'study_results') {
            applied = await applyStudyResults(
              options.research,
              StudyResultsUpload.parse(push.payload),
              await companionLabel(sp, push.connectionId),
            );
          } else if (push.kind === 'lab_status') {
            applied = await applyLabStatus(sp, options.research, {
              connectionId: push.connectionId,
              source: await companionLabel(sp, push.connectionId),
              payload: push.payload,
              userId: push.userId,
            });
          } else if (push.kind === 'lab_lockbox_result') {
            applied = await applyLabLockboxResult(sp, {
              connectionId: push.connectionId,
              payload: push.payload,
            });
          } else if (push.kind === 'lab_event_update') {
            applied = await applyLabEventUpdate(sp, {
              connectionId: push.connectionId,
              payload: push.payload,
            });
          } else if (push.kind === 'lab_run_result') {
            applied = await applyLabRunResult(sp, options.research, {
              connectionId: push.connectionId,
              source: await companionLabel(sp, push.connectionId),
              payload: push.payload,
            });
          } else if (push.kind === 'lab_run_state') {
            applied = await applyLabRunState(sp, {
              connectionId: push.connectionId,
              payload: push.payload,
            });
          } else if (push.kind === 'index_outlook_snapshot') {
            // The arrival time is the push row's own: the server's clock, never the sender's.
            const snapshot = OutlookSnapshotPush.parse(push.payload);
            applied = await storeOutlookSnapshot(sp, snapshot, push.receivedAt);
            await judgeOutlookBars(sp, push.userId, snapshot);
          } else if (push.kind === 'index_outlook_outcome') {
            applied = await storeOutlookOutcome(
              sp,
              OutlookOutcomePush.parse(push.payload),
              push.receivedAt,
            );
          } else if (push.kind === 'market_store_coverage') {
            // The arrival time is the push row's own, as with the outlook snapshots.
            applied = await applyMarketStoreCoverage(sp, {
              connectionId: push.connectionId,
              userId: push.userId,
              source: await companionLabel(sp, push.connectionId),
              payload: push.payload,
              receivedAt: push.receivedAt,
            });
          } else {
            throw new PushRefused(`Unknown push kind ${push.kind}`);
          }
          await sp
            .update(researchCompanions)
            .set({ lastPushAt: sql`now()`, lastPushKind: push.kind })
            .where(eq(researchCompanions.connectionId, push.connectionId));
          await sp.execute(sql`select set_config('app.user_id', '', true)`);
          return applied;
        });
        return finish(result, null);
      } catch (error) {
        await tx.execute(sql`select set_config('app.user_id', '', true)`);
        if (
          error instanceof PushRefused ||
          error instanceof StudyRefused ||
          error instanceof LabRefused ||
          error instanceof OutlookRefused ||
          error instanceof z.ZodError
        ) {
          return finish(
            null,
            error instanceof z.ZodError ? 'The push is malformed' : error.message,
          );
        }
        // A database rule refused the data itself (the embargo check, a bad value): final.
        const code =
          (error as { code?: unknown }).code ??
          (error as { cause?: { code?: unknown } }).cause?.code;
        if (typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'))) {
          const message = error instanceof Error ? error.message : String(error);
          return finish(null, `Refused by the database: ${message.slice(0, 300)}`);
        }
        throw error;
      }
    });
    if (!done) break;
    out.push(done);
  }
  return out;
}

/** How many pushes wait to be applied (optionally only those received after `since`). */
export async function pendingPushCount(db: Database | Transaction, since?: Date) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(companionPushes)
    .where(
      and(
        isNull(companionPushes.appliedAt),
        isNull(companionPushes.error),
        since ? gt(companionPushes.receivedAt, since) : undefined,
      ),
    );
  return row?.n ?? 0;
}
