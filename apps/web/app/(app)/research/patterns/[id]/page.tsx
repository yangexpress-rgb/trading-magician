import {
  getPattern,
  getPatternScan,
  listPatternOccurrences,
  patternEventPaths,
  theoryNumberById,
  withTenant,
  type Transaction,
} from '@tm/db';
import {
  EVENT_PATH_BEFORE,
  eventPathAfter,
  eventStudy,
  hitRateWords,
  outcomeWords,
  patternChip,
  ruleWords,
  VERIFY,
  type PatternWindowStats,
  SP500_PERIODS_THROUGH,
} from '@tm/domain';
import { Card } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { EventStudyChart } from '@/components/patterns/event-study-chart';
import {
  PatternOccurrencesTable,
  PatternWindowsTable,
} from '@/components/patterns/pattern-evidence-tables';
import { PatternActionButton } from '@/components/patterns/pattern-actions';
import { PatternChip } from '@/components/patterns/pattern-chip';
import { ResearchNav } from '@/components/research/research-nav';
import { readResearch, ResearchUnavailable } from '@/components/research/research-unavailable';
import { appDb, researchFor } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';
import { promotePatternAction, reverifyPatternAction } from '../actions';

export const metadata: Metadata = { title: 'Pattern · Quantitative Research' };
export const dynamic = 'force-dynamic';

const BEFORE = EVENT_PATH_BEFORE;

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

const WINDOW_LABEL = {
  discovery: 'Discovery',
  holdout: 'Holdout',
  fresh: 'Since verification',
} as const;

/** One pattern's evidence (brief §8): the numbers by window, the event study, every occurrence. */
export default async function PatternPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();
  const tenant = await requireTenant();
  // The pattern and its evidence are in the Research Store; symbols and the
  // promoted theory's number are in Core (ADR 0115).
  const data = await readResearch(() =>
    withTenant(appDb(), tenant, (core: Transaction) =>
      researchFor(tenant)(async (tx) => {
        const pattern = await getPattern(tx, id);
        if (!pattern) return null;
        const scan = await getPatternScan(tx, pattern.scanId);
        if (!scan) return null;
        const after = eventPathAfter(scan.config.outcome.horizon);
        const occurrences = await listPatternOccurrences(tx, id, core);
        const holdoutPaths = await patternEventPaths(tx, id, 'holdout', BEFORE, after);
        const discoveryPaths = await patternEventPaths(tx, id, 'discovery', BEFORE, after);
        const theoryNumber = pattern.promotedTheoryId
          ? await theoryNumberById(core, pattern.promotedTheoryId)
          : null;
        return { pattern, scan, occurrences, holdoutPaths, discoveryPaths, theoryNumber, after };
      }),
    ),
  );
  if (data === undefined)
    return (
      <>
        <ResearchNav />
        <ResearchUnavailable />
      </>
    );
  if (!data) notFound();
  const { pattern, scan, occurrences, theoryNumber, after } = data;
  const s = pattern.stats;
  const fresh = (pattern.decayStats?.fresh ?? null) as PatternWindowStats | null;
  const chip = patternChip(pattern.status, pattern.decayState);
  // Newest first; the list pages them, 200 to a page (N599).
  const shown = [...occurrences].sort((a, b) =>
    a.asOf < b.asOf ? 1 : a.asOf > b.asOf ? -1 : a.symbol.localeCompare(b.symbol),
  );
  const reverifyAsked = Boolean(pattern.decayStats?.reverifyRequestedAt);
  const reverify = (pattern.decayStats?.reverify ?? null) as {
    stats: PatternWindowStats;
    from: string;
    to: string;
    verified: boolean;
    failedChecks: string[];
  } | null;
  return (
    <>
      <ResearchNav />
      <p className="mb-4 text-sm text-ink-muted">{scan.summary}</p>
      <div className="space-y-6">
        <p className="text-sm">
          <Link
            href={`/research/patterns/scans/${scan.id}`}
            className="text-accent hover:underline"
          >
            ← This scan&rsquo;s patterns
          </Link>
        </p>
        <Card>
          <section aria-labelledby="pattern-heading" className="space-y-4">
            <header className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 id="pattern-heading" className="section-title">
                  Pattern #{pattern.rank}
                </h2>
                <p className="text-prose">
                  {ruleWords(pattern.rule)}, the stock {outcomeWords(scan.config.outcome)}.
                </p>
              </div>
              <PatternChip chip={chip} />
            </header>
            <p className="text-sm">
              Holdout: <span className="text-content">{hitRateWords(s.holdout)}</span> against a
              base rate of {pct(s.holdout.baseRate)}.
            </p>
            {s.failedChecks.length > 0 && (
              <p className="text-sm text-ink-muted">Not verified: {s.failedChecks.join('; ')}.</p>
            )}
            <p className="text-sm text-ink-muted">
              This scan tried {scan.candidatesTested?.toLocaleString('en-US') ?? '?'} rules, so many
              will look good by chance. Verified means the holdout (days the search never saw) has
              at least {VERIFY.holdoutMinN} occurrences, lift of at least {VERIFY.minLift}×, a 95%
              lower bound above the base rate, and survives a {VERIFY.fdrQ * 100}% false-discovery
              correction across the scan&rsquo;s {scan.finalists ?? '?'} finalists. Occurrences of
              the same stock on nearby days overlap, so the p-value is optimistic.
            </p>
            <div className="flex flex-wrap items-start gap-4">
              {theoryNumber ? (
                <p className="text-sm">
                  In the Theory Library as{' '}
                  <Link href={`/library/${theoryNumber}`} className="text-accent hover:underline">
                    {theoryNumber}
                  </Link>
                  .
                </p>
              ) : (
                <PatternActionButton
                  action={promotePatternAction}
                  patternId={pattern.id}
                  label="Promote to Theory Library"
                  variant="primary"
                  {...(pattern.status === 'candidate'
                    ? {
                        confirm:
                          'This pattern did not verify. Promote it anyway, marked Candidate?',
                      }
                    : {})}
                />
              )}
              {pattern.status === 'verified' &&
                (reverifyAsked ? (
                  <p className="text-sm text-ink-muted">
                    Re-verification queued: it runs with the next batch run of the miner.
                  </p>
                ) : (
                  <PatternActionButton
                    action={reverifyPatternAction}
                    patternId={pattern.id}
                    label="Re-verify now"
                  />
                ))}
            </div>
          </section>
        </Card>
        <Card>
          <section aria-labelledby="stats-heading" className="space-y-4">
            <h2 id="stats-heading" className="section-title">
              Evidence by window
            </h2>
            <PatternWindowsTable
              rows={[
                { key: 'holdout', label: 'Holdout (unseen days)', s: s.holdout },
                ...(fresh
                  ? [
                      {
                        key: 'fresh',
                        label: `Since verification (to ${pattern.lastScored ?? '?'})`,
                        s: fresh,
                      },
                    ]
                  : []),
                { key: 'discovery', label: 'Discovery (where the rule was found)', s: s.discovery },
              ]}
            />
            {reverify && (
              <p className="text-sm">
                Re-verification on everything after the discovery window:{' '}
                {reverify.verified
                  ? 'passes the holdout test again.'
                  : `does not pass (${reverify.failedChecks.join('; ')}).`}
              </p>
            )}
            {pattern.decayState === null && pattern.lastScored && (
              <p className="text-sm text-ink-muted">
                Fewer than 10 occurrences since verification so far: no decay state yet.
              </p>
            )}
            <p className="text-sm text-ink-muted">
              The discovery figures are biased upward: the search picked this rule because they
              looked good.
            </p>
          </section>
        </Card>
        <Card>
          <section aria-labelledby="event-heading" className="space-y-4">
            <h2 id="event-heading" className="section-title">
              Event study
            </h2>
            <h3 className="text-sm font-semibold">Holdout occurrences</h3>
            <EventStudyChart
              points={eventStudy(data.holdoutPaths, BEFORE, after)}
              label="Mean move around holdout occurrences"
            />
            <h3 className="text-sm font-semibold">Discovery occurrences</h3>
            <EventStudyChart
              points={eventStudy(data.discoveryPaths, BEFORE, after)}
              label="Mean move around discovery occurrences"
            />
          </section>
        </Card>
        <Card>
          <section aria-labelledby="occ-heading" className="space-y-4">
            <h2 id="occ-heading" className="section-title">
              Occurrences ({occurrences.length.toLocaleString('en-US')})
            </h2>
            <PatternOccurrencesTable
              rows={shown.map((o) => ({
                instrumentId: o.instrumentId,
                asOf: o.asOf,
                symbol: o.symbol,
                window: WINDOW_LABEL[o.window],
                hit: o.hit,
                maxRunup: o.maxRunup,
                maxDrawdown: o.maxDrawdown,
                forwardReturn: o.forwardReturn,
              }))}
              horizon={scan.config.outcome.horizon}
            />
            <p className="text-sm text-ink-muted">
              Measured from each day&rsquo;s close with daily highs and lows. The S&amp;P 500
              follows its members on each day (membership data as of {SP500_PERIODS_THROUGH}); other
              universes are today&rsquo;s members (survivorship bias).
            </p>
          </section>
        </Card>
      </div>
    </>
  );
}
