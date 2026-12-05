import { listPatternScans, listStudies, patternsCoverage } from '@tm/db';
import { AVAILABLE_STOCK_GROUPS, groupMembersAsOf } from '@tm/domain';
import { Card } from '@tm/ui';
import type { Metadata } from 'next';
import { CoverageReport } from '@/components/patterns/coverage-report';
import { NewScanForm } from '@/components/patterns/new-scan-form';
import { ScanList } from '@/components/patterns/scan-list';
import { StudyList } from '@/components/studies/study-list';
import { CompanionPaused, researchStorage } from '@/components/research/companion-status';
import { ResearchNav } from '@/components/research/research-nav';
import { readResearch, ResearchUnavailable } from '@/components/research/research-unavailable';
import { researchFor } from '@/lib/server/db';
import { serverEnv } from '@/lib/server/env';
import { requireTenant } from '@/lib/server/session';
import { startPatternScan } from './actions';
import { membersAsOfText } from '@/lib/backtest-text';

export const metadata: Metadata = { title: 'Patterns · Quantitative Research' };
export const dynamic = 'force-dynamic';

/**
 * Research › Patterns (pattern brief §6, §8, ADR 0091): the study records
 * (study brief v0.2 §5, N568), start a scan, the scans so far, and the factor
 * store's coverage report (§3), which bounds every scan's range.
 */
export default async function PatternsPage() {
  const tenant = await requireTenant();
  // Patterns and the factor store live in the Research Store (ADR 0115).
  const found = await readResearch(() =>
    researchFor(tenant)((tx) =>
      Promise.all([
        patternsCoverage(tx, serverEnv().RESEARCH_MODE),
        listPatternScans(tx, 500),
        listStudies(tx),
      ]),
    ),
  );
  if (!found)
    return (
      <>
        <ResearchNav />
        <ResearchUnavailable />
      </>
    );
  const [coverage, scans, studies] = found;
  const storage = await researchStorage(tenant);
  return (
    <>
      <ResearchNav />
      <CompanionPaused status={storage} />
      <div className="space-y-6">
        <Card>
          <section aria-labelledby="studies-heading" className="space-y-4">
            <header className="space-y-1">
              <h2 id="studies-heading" className="section-title">
                Studies
              </h2>
              <p className="text-sm text-ink-muted">
                Each study tests one stated hypothesis against a pass bar fixed before it ran. A
                scan searches for patterns; a study checks one.
              </p>
            </header>
            <StudyList studies={studies} />
          </section>
        </Card>
        <Card>
          <section aria-labelledby="new-scan-heading" className="space-y-4">
            <header className="space-y-1">
              <h2 id="new-scan-heading" className="section-title">
                New scan
              </h2>
              <p className="text-sm text-ink-muted">
                The search sees the first part of the range only; every pattern it finds is then
                tested once on the rest (the holdout). A scan runs with the miner&rsquo;s next batch
                run, and a scan that verifies nothing is a valid result.
              </p>
            </header>
            <NewScanForm
              action={startPatternScan}
              groups={AVAILABLE_STOCK_GROUPS.map((g) => ({
                id: g.id,
                label: g.label,
                asOf: membersAsOfText(g.label, groupMembersAsOf(g.id)),
              }))}
              shortCategories={['options', 'session']}
            />
          </section>
        </Card>
        <Card>
          <section aria-labelledby="scans-heading" className="space-y-4">
            <h2 id="scans-heading" className="section-title">
              Scans
            </h2>
            <ScanList scans={scans} />
          </section>
        </Card>
        <CoverageReport
          report={coverage.report}
          made={
            coverage.madeAt && coverage.source
              ? { at: coverage.madeAt, by: coverage.source }
              : undefined
          }
        />
      </div>
    </>
  );
}
