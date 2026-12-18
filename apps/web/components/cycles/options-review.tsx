'use client';

import { shownDecimal, shownPct } from '@tm/domain';
import { Table, Td, Th } from '@tm/ui';
import { Signed } from '@/components/signed';
import { formatSignedMoney } from '@/lib/backtest-text';
import type { OptionsReview } from '@/lib/options-review';

/**
 * The post-cycle review strip (cycle-records brief v0.2 §4.5) for one options
 * strategy: its completed cycles' count, win rate, average net and days held,
 * and net P/L by how they ended. Read from the cycle records listed beside it.
 */
export function OptionsReviewStrip({
  review: r,
  named = false,
}: {
  review: OptionsReview;
  /** Name the strategy (Performance lists several). */
  named?: boolean;
}) {
  const label = `${named ? `${r.strategyNumber ? `${r.strategyNumber} ` : ''}${r.strategyName}: ` : ''}options review`;
  const figures: [string, React.ReactNode][] = [
    ['Cycles completed', r.completed.toLocaleString('en-US')],
    [
      'Win rate',
      r.winRatePct === null ? '—' : `${shownPct(r.winRatePct)}% (${r.wins} of ${r.completed})`,
    ],
    [
      'Average net P/L',
      r.averageNet === null ? (
        '—'
      ) : (
        <Signed value={r.averageNet}>{formatSignedMoney(r.averageNet)}</Signed>
      ),
    ],
    [
      'Average held',
      r.averageDaysHeld === null ? '—' : `${shownDecimal(r.averageDaysHeld)} trading days`,
    ],
    ['Net P/L', <Signed value={r.net}>{formatSignedMoney(r.net)}</Signed>],
  ];
  return (
    <section aria-label={label} className="space-y-2 rounded border border-line p-3">
      <h3 className="text-sm font-semibold first-letter:uppercase">{label}</h3>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-5">
        {figures.map(([term, value]) => (
          <div key={term}>
            <dt className="text-ink-muted">{term}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {r.byEnding.length > 0 && (
        <Table label={`${label} by ending`} sortable={false}>
          <thead>
            <tr>
              <Th>How it ended</Th>
              <Th numeric>Cycles</Th>
              <Th numeric>Net P/L</Th>
            </tr>
          </thead>
          <tbody>
            {r.byEnding.map((g) => (
              <tr key={g.label}>
                <Td>{g.label}</Td>
                <Td numeric>{g.cycles}</Td>
                <Td numeric>
                  <Signed value={g.net}>{formatSignedMoney(g.net)}</Signed>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="text-xs text-ink-muted">
        Completed cycles only (everything they opened has closed), after every fee. The groups add
        up to the net P/L, which is the sum of the closed records below.
      </p>
    </section>
  );
}
