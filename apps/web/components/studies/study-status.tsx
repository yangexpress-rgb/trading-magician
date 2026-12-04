import type { StudyListRow } from '@tm/db';
import { evaluateBar, PassBar, type BarResult, type StudyResultsUpload } from '@tm/domain';
import { Badge, type Tone } from '@tm/ui';

/**
 * A study's outcome is never called "Failed" (brief v0.2 §4): on the
 * Patterns page a red Failed badge means a scan's job errored, while a study
 * whose bar was not met is a clean result.
 */
export type StudyOutcome = 'registered' | 'running' | 'met' | 'not_met' | 'not_run';

const CHIPS: Record<StudyOutcome, { label: string; tone: Tone }> = {
  registered: { label: 'Registered', tone: 'info' },
  running: { label: 'Running', tone: 'info' },
  met: { label: 'Completed — Bar met', tone: 'ok' },
  not_met: { label: 'Completed — Bar not met', tone: 'neutral' },
  not_run: { label: 'Closed — Not run', tone: 'neutral' },
};

export function StudyChip({ outcome }: { outcome: StudyOutcome }) {
  const chip = CHIPS[outcome];
  return <Badge tone={chip.tone}>{chip.label}</Badge>;
}

export type Completed = Extract<StudyResultsUpload, { outcome: 'completed' }>;

/**
 * The verdict, recomputed on every view from the locked bar and the stored
 * unrounded actuals (§6.2): never read from a stored flag.
 */
export function computeOutcome(row: Pick<StudyListRow, 'status' | 'bar' | 'result'>): {
  outcome: StudyOutcome;
  bar: PassBar | null;
  computed: BarResult | null;
} {
  const parsed = PassBar.safeParse(row.bar);
  const bar = parsed.success ? parsed.data : null;
  if (row.status === 'not_run' || row.result?.outcome === 'not_run')
    return { outcome: 'not_run', bar, computed: null };
  if (row.status !== 'completed' || !row.result || !bar)
    return { outcome: row.status === 'running' ? 'running' : 'registered', bar, computed: null };
  const computed = evaluateBar(bar, row.result.actuals);
  return { outcome: computed.verdict, bar, computed };
}

export const studyLabel = (n: number) => `STUDY-${n}`;
