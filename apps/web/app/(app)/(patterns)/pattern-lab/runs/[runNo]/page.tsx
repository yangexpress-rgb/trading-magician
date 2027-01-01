import {
  labEventTally,
  labLockboxOpenings,
  labRunByNo,
  labRunResults,
  labSavedEventOf,
  withTenant,
} from '@tm/db';
import {
  formatDateTime,
  LAB_RUN_STATUS_WORDS,
  labCostsLine,
  labDay,
  labConditionLine,
  labObjectiveLine,
  isLabEventResult,
  labObjectivePeriod,
  labRunTypeLine,
  labRunStateLine,
  labEventSide,
  labRunReviewNote,
  LAB_EVENT_SIDE_WORDS,
  type DisplayPreferences,
} from '@tm/domain';
import { describeCondition } from '@tm/domain/strategy-text';
import { Alert, Badge, Card, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { isAdmin } from '@/lib/server/admin';
import { readResearch } from '@/components/research/research-unavailable';
import { appDb, researchFor } from '@/lib/server/db';
import { EventAdvanced, EventResults } from './event-results';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { BenchmarkRunButton } from './benchmark-run';
import { CancelRunButton } from './cancel-run';
import { ResultAdvanced, RunResults } from './results';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ runNo: string }>;
}): Promise<Metadata> {
  const { runNo } = await params;
  return { title: `Run ${runNo} · Discovery` };
}

const TONE = {
  requested: 'neutral',
  received: 'info',
  running: 'info',
  done: 'ok',
  failed: 'danger',
  cancelled: 'neutral',
} as const;

/**
 * One discovery run (U4, N744): its objective, the lockbox commitment, and
 * where the ML host is with it, read only from what Railway holds (A4).
 */
export default async function LabRunPage({ params }: { params: Promise<{ runNo: string }> }) {
  const { runNo: raw } = await params;
  const runNo = Number(raw);
  if (!Number.isInteger(runNo) || runNo < 1) notFound();
  const tenant = await requireTenant();
  const [profile, admin, run] = await Promise.all([
    getProfile(tenant),
    isAdmin(),
    withTenant(appDb(), tenant, (tx) => labRunByNo(tx, runNo)),
  ]);
  if (!run) notFound();
  const benchmark = run.benchmarkOf;
  // Every result kept for the run, newest first: a re-score (N990) sits beside the original.
  const versions =
    run.status === 'done'
      ? ((await readResearch(() => researchFor(tenant)((tx) => labRunResults(tx, run.id)))) ?? [])
      : [];
  const stored = versions[0];
  const openings = stored
    ? await withTenant(appDb(), tenant, (tx) => labLockboxOpenings(tx, run.id))
    : [];
  const prefs: DisplayPreferences = { timeZone: profile.timezone, locale: profile.locale };
  const o = run.objective;
  const eventSymbols: Record<string, string> = o.source?.kind === 'event' ? o.source.symbols : {};
  const open = run.status === 'requested' || run.status === 'received' || run.status === 'running';
  // An event run's result (N968) has its own page section.
  const eventResult = stored && isLabEventResult(stored.result) ? stored.result : undefined;
  const runResult = stored && !isLabEventResult(stored.result) ? stored.result : undefined;
  const saved = eventResult
    ? ((await withTenant(appDb(), tenant, (tx) => labSavedEventOf(tx, run.id))) ?? null)
    : null;
  const tally = eventResult?.screen
    ? await readResearch(() => researchFor(tenant)((tx) => labEventTally(tx)))
    : undefined;
  return (
    <div className="space-y-4">
      <PageHeader
        title={
          benchmark
            ? `Benchmark run ${run.runNo}, repeating run ${benchmark.runNo}`
            : `Discovery run ${run.runNo}`
        }
        description={labObjectiveLine(o)}
      />
      <p className="text-sm">
        <Link href="/pattern-lab/discovery" className="underline">
          ← Discovery
        </Link>
      </p>
      <div data-testid="lab-run-state" data-status={run.status}>
        <Alert tone={run.status === 'failed' ? 'danger' : 'info'}>
          <Badge tone={TONE[run.status]}>{LAB_RUN_STATUS_WORDS[run.status]}</Badge>{' '}
          {labRunStateLine(run)}
          {run.stateAt && (
            <span className="text-ink-muted">
              {' '}
              Last report {formatDateTime(run.stateAt, prefs)}.
            </span>
          )}
        </Alert>
      </div>
      {labRunReviewNote(run.runNo) && !stored?.rescore && (
        <div data-testid="lab-run-review">
          <Alert tone="warn">{labRunReviewNote(run.runNo)}</Alert>
        </div>
      )}
      {admin && open && <CancelRunButton runId={run.id} runNo={run.runNo} />}
      {benchmark && (
        <p className="text-sm" data-testid="lab-benchmark-note">
          This run times and checks the ML host on{' '}
          <Link href={`/pattern-lab/runs/${benchmark.runNo}`} className="underline">
            run {benchmark.runNo}
          </Link>
          &rsquo;s own seed, settings and saved labels. It is not a discovery attempt: its tries are
          kept apart from the discovery record.
        </p>
      )}
      {admin && run.status === 'done' && !benchmark && <BenchmarkRunButton runId={run.id} />}

      <Card className="space-y-2">
        <h2 className="section-title">Objective</h2>
        <ul className="space-y-1 text-sm">
          <li data-testid="lab-run-type">{labRunTypeLine(o)}.</li>
          {o.source?.kind === 'named' && (
            <li data-testid="lab-run-named">
              Rules named, each tested in every year with cut points from the years before:
              <ol className="ml-5 list-decimal">
                {o.source.rules.map((rule, i) => (
                  <li key={i}>{rule.map(labConditionLine).join(', and ')}</li>
                ))}
              </ol>
            </li>
          )}
          <li>{labObjectiveLine(o)}.</li>
          {o.source?.kind === 'event' && (
            // What the event was, in the builder's words, with the side it tests (N987).
            <li data-testid="lab-run-event">
              The event:{' '}
              {/* "this instrument" is each stock when it is looked for on each stock. */}
              {describeCondition(o.source.event, (id) => eventSymbols[id])}. Counted{' '}
              {o.source.count === 'first'
                ? 'on the first bar it becomes true'
                : 'on every bar it is true'}
              {o.source.cooldown > 0 ? `, then a wait of ${o.source.cooldown} bars` : ''}; tests{' '}
              {LAB_EVENT_SIDE_WORDS[labEventSide(o.source)]}.
            </li>
          )}
          <li>{labCostsLine(o)}</li>
          <li>
            Searches {labDay(o.searchFrom)} to {labDay(o.searchTo)}.
          </li>
          <li data-testid="lab-run-lockbox">
            Lockbox {labDay(run.lockbox.from)} to {labDay(run.lockbox.to)}, committed{' '}
            {formatDateTime(run.lockbox.committedAt, prefs)}
            {run.startedAt
              ? `, before the run started ${formatDateTime(run.startedAt, prefs)}`
              : ', before the run started'}
            . The search never sees it{benchmark ? ', and a benchmark can’t open it' : ''}.
          </li>
        </ul>
      </Card>

      {eventResult ? (
        <EventResults
          result={eventResult}
          {...(admin ? { runNo: run.runNo } : {})}
          saved={saved}
          {...(stored?.rescore
            ? {
                rescored: {
                  madeAt: stored.madeAt,
                  older: versions.slice(1).map((v) => {
                    const r = isLabEventResult(v.result) ? v.result : undefined;
                    return {
                      scorerVersion: v.scorerVersion,
                      verdict: r?.verdict.text ?? '',
                      ...(r?.screen?.promising ? { promising: r.screen.promising } : {}),
                    };
                  }),
                },
              }
            : {})}
          {...(tally
            ? { tally: { ...tally, searchFrom: o.searchFrom, searchTo: o.searchTo } }
            : {})}
        />
      ) : runResult ? (
        <RunResults
          result={runResult}
          period={labObjectivePeriod(o)}
          lockbox={benchmark ? null : { runId: run.id, runNo: run.runNo, admin, openings }}
        />
      ) : (
        <Card className="space-y-2">
          <h2 className="section-title">Results</h2>
          <p className="text-sm text-ink-muted">
            {run.status === 'done'
              ? 'The result could not be read from the research store.'
              : 'Ranked factor combinations appear here when the run finishes.'}
          </p>
        </Card>
      )}

      <details
        className="rounded-lg border border-line bg-surface p-4"
        data-testid="lab-run-advanced"
      >
        <summary className="cursor-pointer text-sm font-semibold">Advanced</summary>
        <dl className="mt-4 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-ink-muted">Run id</dt>
          <dd className="font-mono">{run.id}</dd>
          <dt className="text-ink-muted">Objective id</dt>
          <dd className="font-mono">{run.objectiveId}</dd>
          <dt className="text-ink-muted">Seed</dt>
          <dd>{run.seed}</dd>
          <dt className="text-ink-muted">Search size</dt>
          <dd>
            up to {run.trialCap.toLocaleString('en-US')} combinations of up to {run.maxConditions}{' '}
            conditions
          </dd>
          <dt className="text-ink-muted">Requested</dt>
          <dd>{formatDateTime(run.requestedAt, prefs)}</dd>
          <dt className="text-ink-muted">Received by the host</dt>
          <dd>{run.receivedAt ? formatDateTime(run.receivedAt, prefs) : '—'}</dd>
          <dt className="text-ink-muted">Started</dt>
          <dd>{run.startedAt ? formatDateTime(run.startedAt, prefs) : '—'}</dd>
          <dt className="text-ink-muted">Finished</dt>
          <dd>{run.finishedAt ? formatDateTime(run.finishedAt, prefs) : '—'}</dd>
          <dt className="text-ink-muted">Host</dt>
          <dd className="font-mono">{run.hostConnectionId ?? '—'}</dd>
          {eventResult && <EventAdvanced result={eventResult} />}
          {runResult && <ResultAdvanced result={runResult} />}
        </dl>
      </details>
    </div>
  );
}
