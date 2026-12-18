import { COPIED_NOTES_PREFIX } from '@tm/domain';

/**
 * The strategy's description (N787, spec Dec 18 P2-8): what its rules do, in
 * the app's own words (the summary `get_strategy` gives), comes first; the
 * free text people write is its Notes, shown under it and labelled so. Notes
 * a copy carried over say so until they are edited.
 */
export function StrategyDescription({
  summary,
  notes,
}: {
  summary: readonly string[];
  notes: string;
}) {
  const copied = notes.trimStart().startsWith(COPIED_NOTES_PREFIX);
  return (
    <div className="space-y-2" data-testid="strategy-description">
      {summary.length > 0 && (
        <details className="text-sm" open={summary.length <= 4}>
          <summary className="cursor-pointer font-medium text-ink">What it does</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink-muted">
            {summary.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </details>
      )}
      {notes.trim() !== '' && (
        <div className="text-sm">
          <span className="font-medium text-ink">Notes</span>
          {copied && (
            <span className="ml-2 text-xs text-warn" data-testid="notes-copied">
              copied from the source strategy; check them against these rules
            </span>
          )}
          <p className="whitespace-pre-line text-ink-muted">{notes}</p>
        </div>
      )}
    </div>
  );
}
