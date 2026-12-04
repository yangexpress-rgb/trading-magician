import { studyByNumber } from '@tm/db';
import { ruleBarText, type BarRule, type PassBar } from '@tm/domain';
import { Alert, Card } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { Markdown } from '@/components/library/markdown';
import { ResearchNav } from '@/components/research/research-nav';
import { readResearch, ResearchUnavailable } from '@/components/research/research-unavailable';
import { BarTable, StudyDataTable } from '@/components/studies/study-tables';
import {
  computeOutcome,
  StudyChip,
  studyLabel,
  type Completed,
} from '@/components/studies/study-status';
import { researchFor } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Study · Quantitative Research' };
export const dynamic = 'force-dynamic';

const REPO = 'https://github.com/yangexpress-rgb/trading-magician/pull';
const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const prose = 'max-w-prose space-y-3 text-sm text-prose';

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card>
      <section aria-labelledby={`${id}-heading`} className="space-y-4">
        <h2 id={`${id}-heading`} className="section-title">
          {title}
        </h2>
        {children}
      </section>
    </Card>
  );
}

function Labelled({ label, source }: { label: string; source: string | undefined }) {
  if (!source?.trim()) return null;
  return (
    <div className="space-y-1">
      <h3 className="text-sm font-semibold">{label}</h3>
      <Markdown source={source} className={prose} />
    </div>
  );
}

const ruleWords = (rule: BarRule) =>
  rule.type === 'ratio'
    ? `${rule.numerator.replace(/_/g, ' ')} ÷ ${rule.denominator.replace(/_/g, ' ')} ${ruleBarText(rule)}`
    : `${rule.actual.replace(/_/g, ' ')} ${ruleBarText(rule)}`;

function combineWords(bar: PassBar) {
  const within = bar.within === 'all' ? 'all conditions met' : 'any condition met';
  if (bar.scopes.length === 1) return `Bar met when ${within}.`;
  const across = bar.across === 'any' ? 'at any one of' : 'at every one of';
  return `Bar met when ${within} ${across}: ${bar.scopes.map((s) => s.label).join(', ')}.`;
}

/** One study record (brief v0.2 §3), read only; every verdict computed on the page. */
export default async function StudyPage({ params }: { params: Promise<{ number: string }> }) {
  const { number } = await params;
  if (!/^[1-9]\d{0,6}$/.test(number)) notFound();
  const tenant = await requireTenant();
  const found = await readResearch(() =>
    researchFor(tenant)((tx) => studyByNumber(tx, Number(number))),
  );
  if (found === undefined)
    return (
      <>
        <ResearchNav />
        <ResearchUnavailable />
      </>
    );
  if (!found) notFound();
  const study = found;
  const reg = study.registration;
  const { outcome, bar, computed } = computeOutcome(study);
  const completed: Completed | null = study.result?.outcome === 'completed' ? study.result : null;
  return (
    <>
      <ResearchNav />
      <div className="space-y-6">
        <p className="text-sm">
          <Link href="/research/patterns" className="text-accent hover:underline">
            ← Patterns
          </Link>
        </p>

        {/* 1. Header */}
        <Card>
          <header className="space-y-3">
            <p className="text-sm font-semibold text-ink-muted">{studyLabel(study.number)}</p>
            <h2 className="text-xl font-semibold">{study.title}</h2>
            <StudyChip outcome={outcome} />
            {completed && <p className="text-base text-content">{completed.conclusion.finding}</p>}
            <p className="text-sm text-content">
              {reg.universe} · {reg.window}
            </p>
            <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
              <dt className="text-ink-muted">Registered</dt>
              <dd>
                {utc(study.registeredAt)} (recorded by the cloud)
                {reg.priorRegistration && (
                  <span className="block text-xs text-ink-muted">
                    Bar first fixed {reg.priorRegistration.date}: {reg.priorRegistration.source}
                  </span>
                )}
              </dd>
              <dt className="text-ink-muted">Run</dt>
              <dd>{completed ? `${completed.ranAt} (UTC)` : '—'}</dd>
              <dt className="text-ink-muted">Completed</dt>
              <dd>{completed ? `${completed.completedAt} (UTC)` : '—'}</dd>
            </dl>
          </header>
        </Card>

        {/* 2. Hypothesis */}
        <Section id="hypothesis" title="Hypothesis">
          <Labelled label="The claim" source={reg.hypothesis.claim} />
          <Labelled label="Why it might work" source={reg.hypothesis.mechanism} />
          <Labelled label="Source" source={reg.hypothesis.source} />
          {reg.requiredWording && (
            <Alert tone="info">
              <Markdown source={reg.requiredWording} className="space-y-2 text-sm" />
            </Alert>
          )}
        </Section>

        {/* 3. The test (pre-registered) */}
        <Section id="test" title="The test (pre-registered)">
          <p className="text-sm text-ink-muted">
            Registered on {utc(study.registeredAt)}, before any results were seen. Locked: no later
            upload can change it.
          </p>
          <Labelled label="Event" source={reg.test.event} />
          <Labelled label="Rule" source={reg.test.rule} />
          <Labelled label="Horizons" source={reg.test.horizons} />
          <Labelled label="Controls" source={reg.test.controls} />
          <Labelled label="Costs" source={reg.test.costs} />
          <Labelled label="Significance" source={reg.test.significance} />
          {bar ? (
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">Pass bar</h3>
              <Markdown source={bar.statement} className={prose} />
              <ol className="list-decimal space-y-1 pl-5 text-sm text-content">
                {bar.conditions.map((c) => (
                  <li key={c.id}>
                    {c.label} <span className="text-xs text-ink-muted">({ruleWords(c)})</span>
                  </li>
                ))}
              </ol>
              <p className="text-xs text-ink-muted">{combineWords(bar)}</p>
            </div>
          ) : (
            <Alert tone="danger">This study’s stored pass bar cannot be read.</Alert>
          )}
          {completed && completed.additions.length > 0 && (
            <div className="space-y-2 rounded-md border border-line p-3">
              <h3 className="text-sm font-semibold">Added after registration, before results</h3>
              <p className="text-xs text-ink-muted">
                Not part of the registered bar. Each line is judged on its own against the bar’s
                rules (results below).
              </p>
              <ul className="list-disc space-y-1 pl-5 text-sm text-content">
                {completed.additions.map((a) => (
                  <li key={a.label}>
                    {a.label}{' '}
                    <span className="text-xs text-ink-muted">
                      (added {a.addedAt} by {a.addedBy})
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Section>

        {/* 4. Key data */}
        <Section id="key-data" title="Key data">
          <Labelled label="Expected before the run" source={reg.keyDataExpectations} />
          {completed ? (
            <>
              <dl className="space-y-3 text-sm">
                {completed.keyData.facts.map((f) => (
                  <div key={f.label}>
                    <dt className="font-semibold">{f.label}</dt>
                    <dd className="text-content">{f.value}</dd>
                    {f.note && (
                      <dd>
                        <Markdown source={f.note} className="text-xs text-ink-muted" />
                      </dd>
                    )}
                  </div>
                ))}
              </dl>
              <Labelled label="Notes" source={completed.keyData.notes} />
            </>
          ) : (
            <p className="text-sm text-ink-muted">Not yet run.</p>
          )}
        </Section>

        {/* 5. Execution summary */}
        <Section id="execution" title="Execution summary">
          {completed ? (
            <>
              <p className="text-sm">
                Ran{' '}
                {completed.execution.where === 'companion'
                  ? 'on the Local Companion'
                  : 'in the cloud'}
                .
              </p>
              <Markdown source={completed.execution.summary} className={prose} />
              {completed.execution.phases.length > 0 && (
                <ol className="list-decimal space-y-1 pl-5 text-sm">
                  {completed.execution.phases.map((p) => (
                    <li key={p.label}>
                      {p.label}
                      {p.prs.length > 0 && (
                        <span className="text-xs text-ink-muted">
                          {' '}
                          (
                          {p.prs.map((n, i) => (
                            <span key={n}>
                              {i > 0 && ', '}
                              <a href={`${REPO}/${n}`} target="_blank" rel="noopener noreferrer">
                                PR #{n}
                              </a>
                            </span>
                          ))}
                          )
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              )}
              {completed.execution.deviations.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold">Deviations from the registered plan</h3>
                  <ul className="space-y-2 text-sm">
                    {completed.execution.deviations.map((d, i) => (
                      <li key={i} className="space-y-1">
                        <Markdown source={d.deviation} className="text-sm text-content" />
                        <Markdown
                          source={`Handled: ${d.handling}`}
                          className="text-xs text-ink-muted"
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <Labelled label="Run files" source={completed.execution.artefacts} />
            </>
          ) : study.result?.outcome === 'not_run' ? (
            <p className="text-sm">Not run: {study.result.reason}</p>
          ) : (
            <p className="text-sm text-ink-muted">Not yet run.</p>
          )}
        </Section>

        {/* 6. Results */}
        <Section id="results" title="Results">
          {completed && bar && computed ? (
            <>
              <BarTable bar={bar} actuals={completed.actuals} />
              {completed.additions.length > 0 && (
                <div className="space-y-3">
                  <h3 className="text-sm font-semibold">
                    Added after registration, before results (judged separately)
                  </h3>
                  {completed.additions.map((a) => (
                    <BarTable key={a.label} bar={bar} actuals={a.actuals} title={a.label} />
                  ))}
                </div>
              )}
              {completed.tables.map((t) => (
                <StudyDataTable key={t.title} table={t} />
              ))}
            </>
          ) : (
            <p className="text-sm text-ink-muted">
              {study.result?.outcome === 'not_run' ? 'Not run.' : 'Not yet run.'}
            </p>
          )}
        </Section>

        {/* 7. Conclusion */}
        <Section id="conclusion" title="Conclusion">
          {completed ? (
            <>
              <p className="text-base font-medium text-content">{completed.conclusion.finding}</p>
              <Markdown source={completed.conclusion.interpretation} className={prose} />
              <Labelled label="Consequences" source={completed.conclusion.consequences} />
              <Labelled label="Worth asking again only if" source={completed.conclusion.reaskIf} />
            </>
          ) : (
            <p className="text-sm text-ink-muted">Not yet run.</p>
          )}
        </Section>

        {/* 8. Linked artefacts & provenance */}
        <Section id="provenance" title="Linked artefacts and provenance">
          {completed ? (
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
              <dt className="text-ink-muted">Factors</dt>
              <dd>
                {completed.provenance.factors.length === 0
                  ? 'None'
                  : completed.provenance.factors.map((f, i) => (
                      <span key={f}>
                        {i > 0 && ', '}
                        <Link
                          href={`/research/patterns#factor-${f}`}
                          className="text-accent hover:underline"
                        >
                          <code>{f}</code>
                        </Link>
                      </span>
                    ))}
              </dd>
              <dt className="text-ink-muted">Scans</dt>
              <dd>
                {completed.provenance.scans.length === 0
                  ? 'None'
                  : completed.provenance.scans.map((id, i) => (
                      <span key={id}>
                        {i > 0 && ', '}
                        <Link
                          href={`/research/patterns/scans/${id}`}
                          className="text-accent hover:underline"
                        >
                          Scan {i + 1}
                        </Link>
                      </span>
                    ))}
              </dd>
              <dt className="text-ink-muted">Strategies</dt>
              <dd>{completed.provenance.strategies.join(', ') || 'None'}</dd>
              <dt className="text-ink-muted">Theories</dt>
              <dd>{completed.provenance.theories.join(', ') || 'None'}</dd>
              <dt className="text-ink-muted">Documents</dt>
              <dd>
                <ul className="space-y-1">
                  {completed.provenance.documents.map((d) => (
                    <li key={d.url}>
                      <a
                        href={d.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-accent hover:underline"
                      >
                        {d.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </dd>
              <dt className="text-ink-muted">Pull requests</dt>
              <dd className="text-xs text-ink-muted">
                {completed.provenance.prs.map((p, i) => (
                  <span key={p.number}>
                    {i > 0 && '; '}
                    <a href={`${REPO}/${p.number}`} target="_blank" rel="noopener noreferrer">
                      #{p.number}
                    </a>
                    {p.mergedAt && ` merged ${utc(new Date(p.mergedAt))}`}
                  </span>
                ))}
              </dd>
              {completed.provenance.designRefs && completed.provenance.designRefs.length > 0 && (
                <>
                  <dt className="text-ink-muted">Design references</dt>
                  <dd className="text-xs text-ink-muted">
                    {completed.provenance.designRefs.join(', ')}
                  </dd>
                </>
              )}
              <dt className="text-ink-muted">Ran by</dt>
              <dd>{completed.provenance.ranBy}</dd>
              <dt className="text-ink-muted">Reviewed by</dt>
              <dd>{completed.provenance.reviewedBy}</dd>
              <dt className="text-ink-muted">Recorded</dt>
              <dd className="text-xs text-ink-muted">
                Registered by {study.source}
                {study.resultReceivedAt &&
                  `; results received ${utc(study.resultReceivedAt)} from ${study.resultSource ?? 'unknown'}`}
                {study.superseded.map((s) => (
                  <span key={s.receivedAt.toISOString()} className="block">
                    Supersedes results received {utc(s.receivedAt)} from {s.source}
                  </span>
                ))}
              </dd>
            </dl>
          ) : (
            <p className="text-sm text-ink-muted">Registered by {study.source}.</p>
          )}
        </Section>
      </div>
    </>
  );
}
