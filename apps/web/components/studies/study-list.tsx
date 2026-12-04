import type { StudyListRow } from '@tm/db';
import Link from 'next/link';
import { computeOutcome, StudyChip, studyLabel } from './study-status';

/**
 * Studies on the Patterns page (brief v0.2 §5): newest first; each row is the
 * study's number, title, status, its one-line finding once completed, its
 * window and when it completed. A stacked list, so it reads at phone width.
 */
export function StudyList({ studies }: { studies: StudyListRow[] }) {
  if (studies.length === 0)
    return (
      <p className="text-sm text-ink-muted">
        No studies yet. A study record keeps one hypothesis test: its claim, the pass bar fixed
        before the run, the results against that bar and what was concluded.
      </p>
    );
  return (
    <ul className="divide-y divide-line" aria-label="Studies">
      {studies.map((s) => {
        const { outcome } = computeOutcome(s);
        const completed = s.result?.outcome === 'completed' ? s.result : null;
        return (
          <li key={s.id} className="space-y-1 py-3 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Link
                href={`/research/patterns/studies/${s.number}`}
                className="font-medium text-accent hover:underline"
              >
                <span className="text-content">{studyLabel(s.number)}</span> · {s.title}
              </Link>
              <StudyChip outcome={outcome} />
            </div>
            {completed && <p className="text-sm text-content">{completed.conclusion.finding}</p>}
            {s.result?.outcome === 'not_run' && (
              <p className="text-sm text-content">{s.result.reason}</p>
            )}
            <p className="text-xs text-ink-muted">
              {s.registration.universe} · {s.registration.window}
              {completed ? ` · completed ${completed.completedAt}` : ''}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
