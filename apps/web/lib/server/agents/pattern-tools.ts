import {
  backtestRunnerStatus,
  isPlatformAdmin,
  labEventTally,
  labHostCandidates,
  labLockboxOpenings,
  labRunByNo,
  labRunResults,
  labSavedEventOf,
  latestLabStatus,
  listLabRuns,
  listMlModelRows,
  listStudies,
  outlookReleasedOnceFrom,
  outlookResultHistory,
  outlookSnapshotsOn,
  readStudioTimingRow,
  setupState,
  sharedFeedOwner,
  sql,
  STUDIO_BARS,
  STUDIO_MINUTES_FROM,
  STUDIO_OPTIONS,
  type Transaction,
} from '@tm/db';
import {
  isLabEventResult,
  labColumns,
  labHourlyColumns,
  labIntradayColumns,
  LabRunResultPush,
  nyDate,
  outlookShownDay,
  SETUP_JOBS,
  SETUP_RULES,
} from '@tm/domain';
import { z } from 'zod';
import {
  backupWarning,
  changeRows,
  dataRows,
  hostCards,
  jobRows,
  switchRows,
  type SetupInputs,
} from '@/lib/setup-view';
import { HttpError } from '../api-errors';
import {
  agentEventResult,
  agentLabRun,
  agentLockboxFigures,
  agentModelReport,
  agentOutlookDay,
  agentOutlookScores,
  agentOutlookSnapshot,
  agentSavedEvent,
  agentSearchResult,
  agentStudy,
  OUTLOOK_SERIES_WORDS,
  PATTERNS_WITHHELD,
  resultHead,
  type RanOn,
  type ResultHead,
} from './pattern-shapes';
import type { AgentTool, ToolContext } from './tools';

/**
 * Read tools for Pattern Lab, discovery and the other Patterns pages (N979, ADR 0249, Yong
 * 2026-12-31). Read only: none starts or cancels a run, saves an event, opens a lockbox, enters a
 * call or changes a job time. They read what the pages read, as the person, so the database's
 * row rules apply; Setup is the owner's only, as its page is. Under N964 they give verdicts,
 * settings, counts and percentages only (pattern-shapes.ts).
 */

function tool<S extends z.ZodType>(t: {
  name: string;
  title: string;
  description: string;
  input: S;
  run: (ctx: ToolContext, args: z.output<S>) => Promise<unknown>;
}): AgentTool {
  return { ...t, scope: 'read' } as unknown as AgentTool;
}

/** Research Store reads go to the Research Store when there is one. */
const research = <T>(ctx: ToolContext, fn: (tx: Transaction) => Promise<T>): Promise<T> =>
  ctx.research ? ctx.research(fn) : ctx.tx(fn);

const LABELS = new Map<string, string>([
  ...labIntradayColumns('1m').map((c) => [c.key, c.label] as const),
  ...labIntradayColumns('5m').map((c) => [c.key, c.label] as const),
  ...labHourlyColumns().map((c) => [c.key, c.label] as const),
  ...labColumns().map((c) => [c.key, c.label] as const),
]);
const labelOf = (key: string) => LABELS.get(key) ?? key;

async function ranOnMap(t: Transaction): Promise<Map<string, RanOn>> {
  const hosts = await labHostCandidates(t, await sharedFeedOwner(t));
  return new Map(
    hosts.map((h) => [
      h.connectionId,
      {
        connectionId: h.connectionId,
        platform: h.platform,
        companionVersion: h.version,
        isMlHost: h.chosen,
      },
    ]),
  );
}

/** Each run's result head in one read: engine, verdict, events or candidates. */
async function resultHeads(ctx: ToolContext, runIds: string[]): Promise<Map<string, ResultHead>> {
  if (runIds.length === 0) return new Map();
  const rows = await research(ctx, (tx) =>
    tx.execute<{ run_id: string; payload: unknown }>(sql`
      select distinct on (payload->>'runId') payload->>'runId' as run_id,
             payload #- '{result,list}' as payload
        from lab_artifact
       where kind = 'run_result' and payload->>'runId' = any(${sql.param(runIds)}::text[])
       order by payload->>'runId', made_at desc`),
  );
  const out = new Map<string, ResultHead>();
  for (const r of rows) {
    const p = LabRunResultPush.safeParse(withList(r.payload));
    if (p.success) out.set(r.run_id, resultHead(p.data.result));
  }
  return out;
}

/** The event list was dropped in the query; give the parser an empty one back. */
function withList(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const p = payload as { result?: Record<string, unknown> };
  if (p.result && p.result['kind'] === 'event' && !('list' in p.result))
    return { ...p, result: { ...p.result, list: [] } };
  return payload;
}

const runRef = z
  .union([
    z.number().int().positive(),
    z
      .string()
      .trim()
      .regex(/^\d{1,7}$/),
  ])
  .describe('The run number, as on the Discovery page (Run 12 → 12)');

// ---------------------------------------------------------------------------

const listDiscoveryRuns = tool({
  name: 'list_discovery_runs',
  title: 'List discovery runs',
  description:
    'Pattern Lab discovery runs, newest first, benchmarks included (benchmarkOf names the run repeated). Each run: id, runNo, type (search, precursor, named, event or ladder), barSize (day, 1h, 5m, 1m), status, dates (requested, committed, received, started, finished, last report), ranOn (the computer and companion version, and whether it is the ML host), engine version, the full objective (win, costs, search dates, lockbox dates, bar, and the source: for an event run the event tree and its tickers, where it is looked for, what is watched, how it counts, the side it tests (rise, fall or either, with its tries), the cooldown and the window), events (event runs), candidates and heldUp (search, precursor and named runs), and the verdict code and sentence, with reviewNote when the verdict and labels are under review. Read only. No prices, amounts or per-event rows (N964); get_discovery_run gives one run in full.',
  input: z.object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('How many runs, newest first (default 50)'),
  }),
  run: async (ctx, a) => {
    const [runs, hosts] = await ctx.tx(
      async (t) => [await listLabRuns(t, a.limit ?? 50), await ranOnMap(t)] as const,
    );
    const heads = await resultHeads(
      ctx,
      runs.filter((r) => r.status === 'done').map((r) => r.id),
    );
    return {
      runs: runs.map((r) =>
        agentLabRun(
          r,
          ctx.appUrl,
          r.hostConnectionId ? (hosts.get(r.hostConnectionId) ?? null) : null,
          heads.get(r.id) ?? null,
        ),
      ),
      withheld: PATTERNS_WITHHELD,
    };
  },
});

const getDiscoveryRun = tool({
  name: 'get_discovery_run',
  title: 'Get a discovery run',
  description:
    "One discovery run with its result, as its page shows it. Every run: the run's details as list_discovery_runs gives them. An event or ladder run: the verdict, the count line and the tally line; each yardstick's difference, figure, bar and pass; the shuffled control's pass rate; the three numbers; the average path; sections A (horizons), B (reach), C (the way to the spike), D (year by year, without 2020, the share from the five largest events) and E (signs or splits, each with its verdict); data notes; the ladder's rungs; and its saved event, if any. A search, precursor or named run: trials, the control, every candidate rule with its conditions (feature, side, percentile), events, days, scores (mean excess, Sharpe, t, deflated Sharpe), year by year, precursor and bias figures, stability, verdict and the reason it failed; feature importance, the model screens and lockbox openings. Left out (N964): each condition's threshold value (an indicator reading) and the list of events (per-event rows). Read only: nothing here runs, saves or opens anything.",
  input: z.object({ run: runRef }),
  run: async (ctx, a) => {
    const runNo = Number(a.run);
    const [run, hosts] = await ctx.tx(
      async (t) => [await labRunByNo(t, runNo), await ranOnMap(t)] as const,
    );
    if (!run) throw new HttpError('not_found', `No discovery run ${runNo}`);
    // Every kept result, newest first: a re-score (N990) is read, the original stays beside it.
    const versions =
      run.status === 'done' ? await research(ctx, (tx) => labRunResults(tx, run.id)) : [];
    const stored = versions[0];
    const head = stored ? resultHead(stored.result) : null;
    const summary = agentLabRun(
      run,
      ctx.appUrl,
      run.hostConnectionId ? (hosts.get(run.hostConnectionId) ?? null) : null,
      head,
    );
    if (!stored)
      return {
        ...summary,
        result: null,
        resultNote:
          run.status === 'done'
            ? 'The result could not be read from the research store.'
            : 'The result appears when the run finishes.',
        withheld: PATTERNS_WITHHELD,
      };
    const r = stored.result;
    if (isLabEventResult(r)) {
      const tally = r.screen ? await research(ctx, (tx) => labEventTally(tx)) : null;
      const saved = await ctx.tx((t) => labSavedEventOf(t, run.id));
      return {
        ...summary,
        resultMadeAt: stored.madeAt,
        rescored: stored.rescore,
        // The review note (N989) is answered by the re-score; it stays on runs not re-scored.
        reviewNote: stored.rescore ? null : summary.reviewNote,
        // The earlier scores kept beside it (N990): the original, "scored with the old control".
        earlierScores: versions.slice(1).map((v) => {
          const e = isLabEventResult(v.result) ? v.result : undefined;
          return {
            madeAt: v.madeAt,
            scorerVersion: v.scorerVersion,
            words: v.scorerVersion === 1 ? 'scored with the old control' : null,
            verdict: e?.verdict ?? null,
            promising: e?.screen?.promising ?? null,
            heldAs: e?.screen?.heldAs ?? null,
          };
        }),
        result: agentEventResult(r, tally, run.objective),
        savedEvent: saved ? agentSavedEvent({ ...saved, runNo: run.runNo }, ctx.appUrl) : null,
        withheld: PATTERNS_WITHHELD,
      };
    }
    const openings = await ctx.tx((t) => labLockboxOpenings(t, run.id));
    return {
      ...summary,
      resultMadeAt: stored.madeAt,
      result: agentSearchResult(r, labelOf),
      lockboxOpenings: openings.map((o) => ({
        candidateKey: o.candidateKey,
        openedAt: o.openedAt,
        status: o.status,
        error: o.error,
        doneAt: o.doneAt,
        figures: agentLockboxFigures(o.result),
      })),
      withheldFields: ["each condition's threshold value (an indicator reading)"],
      withheld: PATTERNS_WITHHELD,
    };
  },
});

const listSavedEvents = tool({
  name: 'list_saved_events',
  title: 'List saved events',
  description:
    'Events saved from "After an event I choose" runs, newest first. Each: the run it came from, when it was saved and the code version frozen with it, the definition (the event tree with its tickers, where it is looked for, what is watched, how it counts, bar, window, costs, search and lockbox dates), its family, the lockbox (count, when counted, the 30 it opens at, state: not_counted, closed, ready_to_open, opened_waiting, opened or opened_failed, and the opening\'s verdict, yardsticks and average move), event lockbox openings so far, and the forward record as counts and percentages (events, seen, window complete, gone, average move, share positive, last pass, whether the code changed). Left out (N964): the forward record\'s per-event rows. Read only: nothing here saves an event or opens a lockbox.',
  input: z.object({}),
  run: async (ctx) =>
    ctx.tx(async (t) => {
      const rows = await t.execute<{ run_id: string; run_no: number }>(sql`
        select s.run_id::text, r.run_no from lab_saved_event s join lab_run r on r.id = s.run_id
         order by s.saved_at desc limit 50`);
      const events = [];
      for (const row of rows) {
        const saved = await labSavedEventOf(t, row.run_id);
        if (saved) events.push(agentSavedEvent({ ...saved, runNo: row.run_no }, ctx.appUrl));
      }
      return { savedEvents: events, withheld: PATTERNS_WITHHELD };
    }),
});

const getIndexOutlookRecord = tool({
  name: 'get_index_outlook_record',
  title: 'Get the index outlook record',
  description:
    "The Daily outlook's index outlook (SPX and NDX). today: the session shown now, each frozen run's probabilities of a higher close by series (cc close to close, oc open to close, co overnight) and source, the headline number, setups and discovery rules that fired, and the ML model's test state per series (passed or not yet proven, fit-through day, why a number was withheld). record: the last finished sessions, newest first, per index and series: whether it went up, the number the card showed (source, run, probability, hit, Brier and log-loss scores), the model's number and the owner's call, each scored. scores: hit rate and average Brier by index, series and who said it. Left out (N964): the size of each move, VIX and VXN levels, the pre-market implied move and the expected range, which are prices or built from them.",
  input: z.object({
    sessions: z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .describe('Finished sessions to include (default 30)'),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const now = ctx.now();
      const day = outlookShownDay(now);
      const before = day ?? nyDate(now);
      const [today, history, releasedOnceFrom] = await Promise.all([
        day ? outlookSnapshotsOn(t, day) : Promise.resolve([]),
        outlookResultHistory(t, before, a.sessions ?? 30),
        outlookReleasedOnceFrom(t),
      ]);
      const record = history.map((d) => agentOutlookDay(d, releasedOnceFrom));
      return {
        series: OUTLOOK_SERIES_WORDS,
        today: day ? { day, runs: today.map(agentOutlookSnapshot) } : null,
        record,
        scores: agentOutlookScores(record),
        url: `${ctx.appUrl}/pattern-lab`,
        withheld: PATTERNS_WITHHELD,
      };
    }),
});

const getModelAndStudyReports = tool({
  name: 'get_model_and_study_reports',
  title: 'Get model and study reports',
  description:
    "Pattern Lab's model series and the study records, with their pass lines. models: each series' key, name, universe, algorithm, status, stage (experimental, promoted, or not_promoted: trained, reported and failed its pass bar), and its latest report's verdict (promoted, why) and pass tests as yes/no. studies: STUDY-n, title, status, universe, window, the claim, the locked pass bar (statement, scopes, conditions with their bounds, how they combine), the verdict (met or not_met), each condition's state per scope and its figure where the figure is a percentage, ratio, t value or count. Left out (N964): report tables and Markdown, study tables and key-data facts, and figures in plain numbers, which can hold prices.",
  input: z.object({}),
  run: async (ctx) => {
    const models = await ctx.tx((t) => listMlModelRows(t, false));
    const [reports, studies] = await research(
      ctx,
      async (tx) =>
        [
          await tx.execute<{
            model_id: string;
            summary: unknown;
            code_version: string;
            created_at: Date | string;
          }>(sql`
        select distinct on (model_id) model_id::text, summary, code_version, created_at
          from ml_report order by model_id, created_at desc`),
          await listStudies(tx),
        ] as const,
    );
    const byModel = new Map(reports.map((r) => [r.model_id, r]));
    return {
      models: models.map((m) => {
        const r = byModel.get(m.id);
        return {
          modelKey: m.modelKey,
          name: m.name,
          universe: m.universe,
          algorithm: m.algorithm,
          source: m.source,
          status: m.status,
          stage: m.stage,
          features: m.featureSet.length,
          report: r
            ? {
                madeAt: new Date(r.created_at).toISOString(),
                codeVersion: r.code_version,
                ...agentModelReport(r.summary),
              }
            : null,
        };
      }),
      studies: studies.map(agentStudy),
      withheld: PATTERNS_WITHHELD,
    };
  },
});

const getPatternsSetup = tool({
  name: 'get_patterns_setup',
  title: 'Get the Patterns Setup tab',
  description:
    "The Patterns › Setup tab, which only the owner sees: the hosts (the Mac Studio and Railway, their code versions and check-ins), the scheduled jobs (what, where, when, last run, next run, status, recent history), the data sets (where they are stored, first and last day, how much, version, who uses them, behind or not), the switches (each choice and since when), the recent changes and the standing rules. Read only: the job times cannot be changed here. Anyone but the owner is told the tab is the owner's.",
  input: z.object({}),
  run: async (ctx) => {
    const admin = await ctx.tx((t) => isPlatformAdmin(t));
    if (!admin) throw new HttpError('not_found', 'Only the owner sees the Setup tab.');
    const now = ctx.now();
    const alertKeys = SETUP_JOBS.flatMap((j) => (j.source.kind === 'alert' ? [j.source.rule] : []));
    const [state, runner, timing] = await ctx.tx(
      async (t) =>
        [
          await setupState(t, alertKeys),
          await backtestRunnerStatus(t, now),
          await readStudioTimingRow(t),
        ] as const,
    );
    const lab = await research(ctx, (tx) => latestLabStatus(tx)).catch(() => undefined);
    const input: SetupInputs = {
      state,
      lab: lab ? { madeAt: lab.madeAt, receivedAt: lab.receivedAt, status: lab.status } : null,
      railway: { commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? null },
      runner: { runsOn: runner.runsOn, changedAt: runner.changedAt },
      code: {
        studioBars: STUDIO_BARS,
        minutesFrom: STUDIO_MINUTES_FROM,
        optionsOnStudio: STUDIO_OPTIONS,
      },
      timing: timing.timing,
      now,
    };
    const data = dataRows(input);
    return {
      hosts: hostCards(input),
      jobs: jobRows(input),
      data,
      switches: switchRows(input),
      changes: changeRows(state),
      rules: SETUP_RULES,
      backupWarning: backupWarning(data),
      reportAt: state.studio?.reportAt ?? null,
      jobTimes: { timing: timing.timing, changedAt: timing.changedAt },
      url: `${ctx.appUrl}/pattern-lab/setup`,
    };
  },
});

/** The Patterns read tools, in the order tools/list gives them. */
export const PATTERN_TOOLS: readonly AgentTool[] = [
  listDiscoveryRuns,
  getDiscoveryRun,
  listSavedEvents,
  getIndexOutlookRecord,
  getModelAndStudyReports,
  getPatternsSetup,
];
