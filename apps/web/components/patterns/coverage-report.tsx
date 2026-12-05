'use client';

import type { FactorCoverageReport } from '@tm/db';
import { FACTOR_CATALOGUE_V1, FACTOR_CATEGORY_LABELS, MIN_CROSS_SECTION } from '@tm/domain';
import { Card } from '@tm/ui';
import { useMemo } from 'react';
import { dayColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import type { ListColumn } from '@/lib/list-table';

type Category = FactorCoverageReport['categories'][number];
type Factor = FactorCoverageReport['factors'][number];
const SPEC = new Map(FACTOR_CATALOGUE_V1.map((f) => [f.id, f]));

const dash = (v: string | null) => v ?? '—';
const count = (n: number) => n.toLocaleString('en-US');
const size = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;

/**
 * The factor store's coverage report (pattern brief §3, §13): per category
 * and factor, the first day any instrument had a value, and the first day
 * enough did for quintile atoms to form. Scans never reach further back than
 * a category's coverage.
 */
export function CoverageReport({
  report,
  made,
}: {
  report: FactorCoverageReport;
  /** Set when the report came from the Local Companion (N499): when and by which. */
  made?: { at: Date; by: string } | undefined;
}) {
  const categoryColumns = useMemo<ListColumn<Category>[]>(
    () => [
      textColumn<Category>('category', 'Category', (c) => FACTOR_CATEGORY_LABELS[c.category]),
      numberColumn<Category>('withData', 'Factors with data', (c) => c.factorsWithData, {
        cell: (c) => `${c.factorsWithData} of ${c.factors}`,
      }),
      dayColumn<Category>('firstAny', 'First day with any value', (c) => c.firstAny),
      dayColumn<Category>(
        'firstCross',
        `First day with ${MIN_CROSS_SECTION}+ values`,
        (c) => c.firstCross,
      ),
    ],
    [],
  );
  const factorColumns = useMemo<ListColumn<Factor>[]>(() => {
    const modes = (l: Factor) =>
      (SPEC.get(l.factor)?.modes ?? [])
        .map((m) => (m === 'cross' ? 'Quintiles' : 'Own history'))
        .join(', ') || null;
    return [
      textColumn<Factor>('factor', 'Factor', (l) => SPEC.get(l.factor)?.label ?? l.factor, {
        cell: (l) => (
          <>
            <span className="font-medium">{SPEC.get(l.factor)?.label ?? l.factor}</span>
            <span className="block text-xs text-ink-muted">{SPEC.get(l.factor)?.definition}</span>
          </>
        ),
      }),
      textColumn<Factor>('atoms', 'Atoms', modes),
      dayColumn<Factor>('firstAny', 'First value', (l) => l.firstAny),
      dayColumn<Factor>('firstCross', `First ${MIN_CROSS_SECTION}+ day`, (l) => l.firstCross),
      dayColumn<Factor>('last', 'Last value', (l) => l.last),
      numberColumn<Factor>('values', 'Values', (l) => l.known, { cell: (l) => count(l.known) }),
    ];
  }, []);
  return (
    <div className="space-y-6">
      <Card>
        <section aria-labelledby="coverage-heading" className="space-y-4">
          <header className="space-y-1">
            <h2 id="coverage-heading" className="section-title">
              Factor data coverage
            </h2>
            <p className="text-sm text-ink-muted">
              {report.rows === 0
                ? 'No factor snapshots yet: the backfill has not started.'
                : `${count(report.rows)} snapshot rows for ${count(report.instruments)} instruments over ${count(report.days)} trading days, ${dash(report.first)} to ${dash(report.last)} (${size(report.tableBytes)} on disk).`}{' '}
              The S&amp;P 500 universe follows its members on each day (point in time); other
              universes are today&rsquo;s stock-group members, so earlier years leave out companies
              that have since left them (survivorship bias).
              {made
                ? ` The factor store is on your computer: this report was made ${made.at
                    .toISOString()
                    .slice(0, 16)
                    .replace('T', ' ')} UTC by ${made.by}.`
                : ''}
            </p>
          </header>
          <LayoutList
            listId="research.coverage-categories"
            label="Coverage by factor category"
            columns={categoryColumns}
            rows={report.categories}
            rowKey={(c) => c.category}
          />
        </section>
      </Card>
      <Card>
        <section aria-labelledby="factor-heading" className="space-y-4">
          <h2 id="factor-heading" className="section-title">
            By factor
          </h2>
          <LayoutList
            listId="research.coverage-factors"
            label="Coverage by factor"
            columns={factorColumns}
            rows={report.factors}
            rowKey={(l) => l.factor}
            // A study links to its factors' rows here (study records, N568).
            rowProps={(l) => ({ id: `factor-${l.factor}`, className: 'scroll-mt-20' })}
          />
        </section>
      </Card>
    </div>
  );
}
