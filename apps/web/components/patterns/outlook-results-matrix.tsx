import { Fragment } from 'react';
import {
  OUTLOOK_CARD_LABELS,
  OUTLOOK_INDEXES,
  OUTLOOK_INDEX_PLAIN_NAMES,
  OUTLOOK_SOURCE_NAMES,
  outlookLabelWords,
  outlookLeftOutLine,
  outlookPriorName,
  outlookResultRows,
  outlookSessionWords,
  pctText,
  type OutlookCall,
  type OutlookLabel,
  type OutlookOutcome,
  type OutlookResultRow,
  type OutlookStoredSnapshot,
} from '@tm/domain';

/** A finished session: what it did, what was frozen for it and the owner's calls. */
export interface OutlookResult {
  day: string;
  outcomes: OutlookOutcome[];
  snapshots: OutlookStoredSnapshot[];
  calls: OutlookCall[];
}

/**
 * A chance of an up outcome as a whole percent; one that would round to 50% without being
 * exactly 50% keeps two decimals, so which way it leans can still be read.
 */
export function chanceText(pUp: number): string {
  return Math.round(pUp * 100) === 50 && pUp !== 0.5
    ? `${(pUp * 100).toFixed(2)}%`
    : `${Math.round(pUp * 100)}%`;
}

/** The three comparisons as column heads; the full label is in the tooltip. */
export const COLUMN_HEADS: Record<OutlookLabel, string> = {
  co: 'Overnight',
  oc: 'Session',
  cc: 'Whole day',
};

function Mark({ hit }: { hit: boolean | null }) {
  if (hit === null) return <span>no side</span>;
  return (
    <span className={hit ? 'text-ok' : 'text-danger'}>
      <span aria-hidden="true">{hit ? '✓' : '✗'}</span>
      <span className="sr-only">{hit ? 'right' : 'wrong'}</span>
    </span>
  );
}

function Cell({ row }: { row: OutlookResultRow | undefined }) {
  if (!row) return <span className="text-ink-muted">No result</span>;
  return (
    <>
      <span className="font-medium">{pctText(row.ret)}</span>
      <span className="block text-ink-muted">
        {row.benchmark ? (
          <span title={`Benchmark: ${OUTLOOK_SOURCE_NAMES[row.benchmark.source]}`}>
            Benchmark {chanceText(row.benchmark.pUp)} <Mark hit={row.benchmark.hit} />
          </span>
        ) : (
          'Benchmark —'
        )}
      </span>
      {row.run === 'close' && <span className="block text-ink-muted">evening run</span>}
      {row.model && (
        <span className="block text-ink-muted">
          ML model {chanceText(row.model.pUp)} <Mark hit={row.model.hit} />
        </span>
      )}
      {row.call && (
        <span className="block text-ink-muted">
          You {row.call.direction}, {Math.round(row.call.confidence)}% sure{' '}
          <Mark hit={row.call.hit} />
        </span>
      )}
    </>
  );
}

/**
 * How it went (owner, 2026-12-21): every finished session in one table, closed until opened. One
 * row per date with the latest on top, one column per prediction.
 */
export function OutlookResultsMatrix({
  history,
  releasedOnceFrom = null,
}: {
  history: readonly OutlookResult[];
  /** The first session whose rows were each released once: earlier ones could be the evening's. */
  releasedOnceFrom?: string | null;
}) {
  const latest = history[0];
  if (!latest) return null;
  return (
    <section
      aria-labelledby="outlook-result-heading"
      className="space-y-2 border-t border-line pt-3 text-sm"
      data-testid="outlook-result"
    >
      <h3 id="outlook-result-heading" className="font-medium">
        3. How it went
      </h3>
      <details data-testid="outlook-history">
        <summary className="cursor-pointer">
          Results by date ({history.length} {history.length === 1 ? 'session' : 'sessions'}, latest{' '}
          {outlookSessionWords(latest.day)})
        </summary>
        <p className="mt-2 text-xs text-ink-muted">
          Each cell shows what the index did, then each forecast&rsquo;s chance of up and whether it
          leaned the right way (✓) or the wrong way (✗).
        </p>
        <div className="relative mt-2 overflow-x-auto">
          <table className="text-left text-xs">
            <caption className="sr-only">Results by date and prediction, newest first</caption>
            <thead>
              <tr>
                <th
                  rowSpan={2}
                  scope="col"
                  className="sticky left-0 border-b border-line bg-surface py-1 pr-4 align-bottom font-medium"
                >
                  Date
                </th>
                {OUTLOOK_INDEXES.map((index) => (
                  <th
                    key={index}
                    colSpan={OUTLOOK_CARD_LABELS.length}
                    scope="colgroup"
                    className="px-3 py-1 font-medium"
                  >
                    {OUTLOOK_INDEX_PLAIN_NAMES[index]}
                  </th>
                ))}
              </tr>
              <tr>
                {OUTLOOK_INDEXES.flatMap((index) =>
                  OUTLOOK_CARD_LABELS.map((label) => (
                    <th
                      key={`${index}-${label}`}
                      scope="col"
                      className="border-b border-line px-3 py-1 font-medium whitespace-nowrap"
                      title={outlookLabelWords(label, 'the prior session')}
                    >
                      {COLUMN_HEADS[label]}
                    </th>
                  )),
                )}
              </tr>
            </thead>
            <tbody>
              {history.map((s) => {
                const prior = outlookPriorName(s.day);
                const notes = s.outcomes.filter((o) => o.leftOut);
                // A note belongs to the row above it, so the line goes under the note.
                const line = notes.length > 0 ? '' : 'border-b border-line';
                return (
                  <Fragment key={s.day}>
                    <tr data-testid={`outlook-history-${s.day}`}>
                      <th
                        scope="row"
                        className={`sticky left-0 bg-surface py-2 pr-4 align-top font-medium whitespace-nowrap ${line}`}
                      >
                        {outlookSessionWords(s.day)}
                        {s.outcomes.some((o) => o.rebuiltClose) && (
                          <span
                            className="block font-normal text-ink-muted"
                            title="From the close built from the members' prices, until the official one arrives"
                          >
                            rebuilt close
                          </span>
                        )}
                      </th>
                      {OUTLOOK_INDEXES.flatMap((index) => {
                        const outcome = s.outcomes.find((o) => o.index === index);
                        const rows = outcome
                          ? outlookResultRows(outcome, s.snapshots, s.calls, releasedOnceFrom)
                          : [];
                        return OUTLOOK_CARD_LABELS.map((label) => (
                          <td
                            key={`${index}-${label}`}
                            className={`px-3 py-2 align-top whitespace-nowrap ${line}`}
                            title={outlookLabelWords(label, prior)}
                          >
                            <Cell row={rows.find((r) => r.label === label)} />
                          </td>
                        ));
                      })}
                    </tr>
                    {notes.length > 0 && (
                      <tr>
                        <td
                          colSpan={1 + OUTLOOK_INDEXES.length * OUTLOOK_CARD_LABELS.length}
                          className="border-b border-line pb-2 text-ink-muted"
                          data-testid="outlook-left-out"
                        >
                          {notes.map((o) => (
                            <span key={o.index} className="block">
                              {OUTLOOK_INDEX_PLAIN_NAMES[o.index]}: {outlookLeftOutLine(o)}
                            </span>
                          ))}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
