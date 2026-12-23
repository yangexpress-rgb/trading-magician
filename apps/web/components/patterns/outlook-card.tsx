import {
  OUTLOOK_CARD_LABELS,
  OUTLOOK_INDEXES,
  OUTLOOK_INDEX_FULL_NAMES,
  OUTLOOK_INDEX_PLAIN_NAMES,
  OUTLOOK_SEGMENTS_LINE,
  outlookLabelExplainer,
  outlookLabelWords,
  outlookPriorName,
  outlookPriorSession,
  outlookShortDay,
  OUTLOOK_SOURCE_NAMES,
  OUTLOOK_MODEL_NOT_PASSED,
  outlookNyDayTime,
  outlookNyTime,
  outlookRuleWords,
  outlookSessionWords,
  nyDate,
  type OutlookModelNumber,
  type OutlookShownNumber,
  outlookShownRange,
  type OutlookExpectedRange,
  outlookRevisedWords,
  outlookShownNumbers,
  pctText,
  type DisplayPreferences,
  type OutlookCall,
  type OutlookCallWindow,
  type OutlookIndex,
  type OutlookStoredSnapshot,
} from '@tm/domain';
import { Badge, Card } from '@tm/ui';
import { OutlookCallForm } from './outlook-call-form';
import {
  chanceText,
  COLUMN_HEADS,
  OutlookResultsMatrix,
  type OutlookResult,
} from './outlook-results-matrix';

/** How the expected range was worked out: the formula, kept in a tooltip. */
function rangeFormula(r: OutlookExpectedRange): string {
  if (r.source === 'vxn') return `VXN ${r.level.toFixed(2)} ÷ √252`;
  if (r.source === 'vix') return `VIX ${r.level.toFixed(2)} ÷ √252`;
  return `VIX ${r.level.toFixed(2)} × ${(r.ratio ?? 1).toFixed(2)} NDX/SPX 20-day realized volatility ÷ √252; VXN not yet published`;
}

/** Where the typical move comes from, in words. */
function rangeFrom(r: OutlookExpectedRange): string {
  if (r.source === 'vxn') return `from the VXN at ${r.level.toFixed(2)}`;
  if (r.source === 'vix') return `from the VIX at ${r.level.toFixed(2)}`;
  return `from the VIX at ${r.level.toFixed(2)}, scaled to the Nasdaq-100`;
}

/** Section 1's sub-line, by state (owner's card wording spec v1, 2026-12-19). */
export function systemIntro(snapshots: readonly OutlookStoredSnapshot[], onTheDay = true): string {
  if (snapshots.length === 0)
    return `${onTheDay ? 'Today’s' : 'This session’s'} numbers appear after the evening run (about 9:30 PM on the previous trading day) and update at 9:10 AM with pre-market data.`;
  const passed = snapshots.some((s) =>
    s.indexes.some((i) => i.model?.labels.some((l) => l.passed)),
  );
  return passed
    ? 'The chance each comparison comes out higher, worked out each trading day. The main number is the machine-learning model’s where it has passed its tests, and a simple benchmark where it has not.'
    : 'The chance each comparison comes out higher, worked out each trading day. No machine-learning model has passed its tests yet, so the main number is a simple benchmark. The model’s own number is shown beside it for comparison.';
}

/** When the numbers were locked, said once under section 1. */
export function asOfLine(snapshots: readonly OutlookStoredSnapshot[]): string | null {
  const evening = snapshots.find((s) => s.snapshot === 'close');
  const pre = snapshots.find((s) => s.snapshot === 'preopen');
  if (pre)
    return `Updated with pre-market data (locked ${outlookNyDayTime(pre.frozenAt)}). The evening run’s numbers are kept in the record.`;
  if (evening)
    return `As of the last evening run (locked ${outlookNyDayTime(evening.frozenAt)}). Updates at 9:10 AM with pre-market data.`;
  return null;
}

/**
 * Pattern Lab's index outlook card (ML spec "Daily index outlook" v1.4 §11; N793, N794; ADR
 * 0214, 0215), in two parts (owner's card wording spec v1, 2026-12-19): 1. the system's
 * outlook for the session, 2. the owner's own call, then 3. how the last finished session went.
 * Until a model passes its tests the main numbers are simple benchmarks, named as such.
 */
export function OutlookCard({
  day,
  callWindow,
  calls,
  snapshots,
  history = [],
  admin,
  today = nyDate(new Date()),
}: {
  /** The session the card is about. */
  day: string | undefined;
  /** New York's date now: before the session day the card names the session, not "today". */
  today?: string;
  callWindow: OutlookCallWindow | undefined;
  calls: OutlookCall[];
  snapshots: OutlookStoredSnapshot[];
  /** The finished sessions, newest first: How it went. */
  history?: OutlookResult[];
  admin: boolean;
  prefs: DisplayPreferences;
}) {
  const taking = Boolean(callWindow?.open && callWindow.day === day);
  const asOf = asOfLine(snapshots);
  const onTheDay = !day || day === today;
  return (
    <Card aria-labelledby="lab-outlook-heading" className="space-y-4" data-testid="lab-outlook">
      <div className="space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id="lab-outlook-heading" className="section-title">
            Index outlook
          </h2>
          {day && (
            <span className="text-sm text-ink-muted" data-testid="outlook-session">
              Session of {outlookSessionWords(day)} · prior close{' '}
              {outlookShortDay(outlookPriorSession(day))}
            </span>
          )}
          <Badge tone="neutral">Experimental</Badge>
        </div>
        <p className="text-sm text-ink-muted">
          Two views of {onTheDay ? 'today' : 'this session'}, side by side: the system&rsquo;s
          outlook, and your own call. Both are locked before the 9:30 AM open and scored after the
          close. Information only, not a trading signal.
        </p>
      </div>

      <section aria-labelledby="outlook-system-heading" className="space-y-2">
        <h3 id="outlook-system-heading" className="font-medium">
          1. The system&rsquo;s outlook
        </h3>
        <p className="text-sm text-ink-muted" data-testid="outlook-system-intro">
          {systemIntro(snapshots, onTheDay)}
        </p>
        {snapshots.length > 0 && (
          <OutlookNumbersTable day={day} snapshots={snapshots} prior={outlookPriorName(day)} />
        )}
        {snapshots.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            {OUTLOOK_INDEXES.map((index) => (
              <IndexNotes
                key={index}
                index={index}
                snapshots={snapshots}
                prior={outlookPriorName(day)}
              />
            ))}
          </div>
        )}
        {snapshots.length > 0 && (
          <p className="text-xs text-ink-muted" data-testid="outlook-segments">
            {OUTLOOK_SEGMENTS_LINE}
          </p>
        )}
        {asOf && (
          <p className="text-xs text-ink-muted" data-testid="outlook-received">
            {asOf}
          </p>
        )}
      </section>

      <section
        aria-labelledby="outlook-call-heading"
        className="space-y-2 border-t border-line pt-3"
      >
        <h3 id="outlook-call-heading" className="font-medium">
          2. Your call (optional)
        </h3>
        <p className="text-sm text-ink-muted">
          Your own view, from instinct and reasoning. Enter it before the 9:30 AM open. It is saved
          with its time and scored after the close next to the system&rsquo;s numbers, so over time
          we can see which is right more often.
        </p>
        {calls.length > 0 && (
          <ul className="space-y-1 text-sm" data-testid="outlook-calls">
            {calls.map((c) => (
              <li key={c.index}>
                <span className="font-medium">
                  Your call: {OUTLOOK_INDEX_PLAIN_NAMES[c.index]} {c.direction},{' '}
                  {Math.round(c.confidence)}% sure.
                </span>{' '}
                <span className="text-ink-muted">
                  Saved {outlookNyTime(c.enteredAt)}
                  {c.revisions > 0 ? `, ${outlookRevisedWords(c.revisions)}` : ''}.
                  {taking ? ' You can change it until 9:30 AM.' : ''}
                </span>
                {c.reason && <span className="block text-ink-muted">Why: {c.reason}</span>}
              </li>
            ))}
          </ul>
        )}
        {callWindow && admin && taking && (
          <OutlookCallForm
            day={callWindow.day}
            indexes={OUTLOOK_INDEXES}
            called={calls.map((c) => c.index)}
            saved={Object.fromEntries(calls.map((c) => [c.index, c.confidence]))}
            session={onTheDay ? null : outlookSessionWords(callWindow.day).replace(/, \d{4}$/, '')}
            prior={outlookPriorName(callWindow.day)}
          />
        )}
        {callWindow && !taking && (
          <p className="text-sm text-ink-muted" data-testid="outlook-call-closed">
            Calls for today closed at 9:30 AM. You can enter the next session&rsquo;s call after
            today&rsquo;s close.
          </p>
        )}
        {callWindow && taking && !admin && calls.length === 0 && (
          <p className="text-sm text-ink-muted">No call entered for this session yet.</p>
        )}
      </section>

      <OutlookResultsMatrix history={history} />
    </Card>
  );
}

function IndexNotes({
  index,
  snapshots,
  prior,
}: {
  index: OutlookIndex;
  snapshots: OutlookStoredSnapshot[];
  /** The prior session's weekday, as the labels name the prior close. */
  prior: string;
}) {
  const shown = outlookShownNumbers(snapshots, index);
  const numbers = OUTLOOK_CARD_LABELS.map((l) => shown.find((n) => n.label === l)).filter(
    (n) => n !== undefined,
  );
  // Context comes from the newest snapshot that has it.
  const byRun = [...snapshots].reverse().flatMap((s) => {
    const i = s.indexes.find((x) => x.index === index);
    return i ? [{ run: RUN_NAMES[s.snapshot], i }] : [];
  });
  const newest = byRun.map((r) => r.i);
  // The run each note below comes from: the two runs can differ (N804).
  const newestRun = byRun[0]?.run ?? '';
  const pre = newest.find((i) => i.impliedMove !== null);
  const setups = newest[0]?.setups ?? [];
  const notChecked = newest[0]?.setupsNotChecked ?? null;
  const fallbacks = newest[0]?.fallbacks ?? [];
  // Shown only on a day they fire, from the newest snapshot (owner, 2026-12-19).
  const rules = newest[0]?.rules ?? [];
  const rebuiltRuns = byRun.filter((r) => r.i.rebuiltClose).map((r) => r.run);
  const officialRuns = byRun.filter((r) => !r.i.rebuiltClose).map((r) => r.run);
  const rebuilt = rebuiltRuns.length > 0;
  const estimatedIn = byRun.find((r) => r.i.weightsEstimated);
  const estimated = estimatedIn?.i.weightsEstimated ?? null;
  const range = outlookShownRange(index, newest);
  const fitThrough = numbers.find((n) => n.model?.fitThrough)?.model?.fitThrough ?? null;
  const missing = numbers.filter((n) => n.model && n.model.missing.length > 0);
  const details =
    rules.length > 0 ||
    setups.length > 0 ||
    notChecked !== null ||
    fallbacks.length > 0 ||
    rebuilt ||
    estimated !== null ||
    fitThrough !== null ||
    missing.length > 0;
  if (range === null && !(pre && pre.impliedMove !== null) && !details) return null;
  return (
    <section aria-label={OUTLOOK_INDEX_FULL_NAMES[index]} className="space-y-1 text-xs">
      <h4 className="font-medium">{OUTLOOK_INDEX_PLAIN_NAMES[index]}</h4>
      {range !== null && (
        <p className="text-ink-muted" title={rangeFormula(range)}>
          Typical one-day move: about ±{pctText(range.move).replace('+', '')} ({rangeFrom(range)}).
        </p>
      )}
      {pre && pre.impliedMove !== null && (
        <p className="text-ink-muted">
          Pre-market by 9:05 AM: {pctText(pre.impliedMove)}
          {pre.coverage !== null
            ? `; companies making up ${Math.round(pre.coverage * 100)}% of the index had traded`
            : ''}
          .
        </p>
      )}
      {details && (
        <div
          className="space-y-1 rounded border border-line px-3 py-2 text-ink-muted"
          data-testid={`outlook-details-${index}`}
        >
          <p className="font-medium">Details</p>
          {rules.map((r) => {
            const words = outlookRuleWords(r);
            return (
              <p key={`${r.label}-${r.rule}`} data-testid={`outlook-rule-${index}`}>
                <span className="font-medium">{words.title}</span>{' '}
                {outlookLabelWords(r.label, prior)}. {words.record}
              </p>
            );
          })}
          {setups.length > 0 && (
            <p data-testid={`outlook-setups-${index}`}>
              Setups that fired: {setups.map((s) => s.name).join(', ')} (not yet proven; {newestRun}
              ).
            </p>
          )}
          {notChecked && (
            <p data-testid={`outlook-setups-not-checked-${index}`}>
              Setups {notChecked} ({newestRun}).
            </p>
          )}
          {fallbacks.length > 0 && (
            <p data-testid={`outlook-fallbacks-${index}`}>
              Left out:{' '}
              {fallbacks
                .map(
                  (f) =>
                    `${OUTLOOK_SOURCE_NAMES[f.source]} (${lowerFirst(outlookLabelWords(f.label, prior))}), ${f.reason}`,
                )
                .join('; ')}{' '}
              ({newestRun}).
            </p>
          )}
          {missing.map((n) => (
            <p key={n.label} data-testid={`outlook-model-missing-${index}-${n.label}`}>
              {outlookLabelWords(n.label, prior)}, ML model inputs missing at the freeze:{' '}
              {n.model?.missing.map((m) => m.column).join(', ')}
              {neverMissing(n.model)}.
            </p>
          ))}
          {fitThrough && <p>The ML model was fitted on data through {fitThrough.slice(0, 4)}.</p>}
          {rebuilt && (
            <p data-testid={`outlook-rebuilt-${index}`}>
              The prior close is the rebuilt one: the official close had not arrived (
              {[...rebuiltRuns].reverse().join(' and ')}).
              {officialRuns.length > 0 && ` The ${officialRuns[0]} used the official close.`}
            </p>
          )}
          {estimated && (
            <p data-testid={`outlook-weights-estimated-${index}`}>
              Weights estimated: {estimated.members.join(', ')} (
              {pctText(estimated.weight).replace('+', '')} of the index), until index fund holdings
              confirm them ({estimatedIn?.run}).
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/** The two runs, as the card names them. */
const RUN_NAMES = { close: 'evening run', preopen: 'pre-open run' } as const;

/** "Close above Friday's close" inside a sentence: "close above Friday's close". */
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

function neverMissing(model: OutlookModelNumber | undefined): string {
  const never = (model?.missing ?? []).filter((m) => m.neverMissing).map((m) => m.column);
  return never.length ? ` (never missing in training: ${never.join(', ')})` : '';
}

/**
 * The system's outlook as one table, laid out like How it went (owner, 2026-12-23): a column
 * per index and part of the day (Overnight, Session, Whole day), each cell the benchmark's and
 * the ML model's chance of up. The main number is the benchmark until the series' model has
 * passed its tests; then the model leads. Display only: the stored numbers are unchanged.
 */
function OutlookNumbersTable({
  day,
  snapshots,
  prior,
}: {
  day: string | undefined;
  snapshots: OutlookStoredSnapshot[];
  /** The prior session's weekday, as the labels name the prior close. */
  prior: string;
}) {
  const preopenIn = snapshots.some((s) => s.snapshot === 'preopen');
  return (
    <div className="relative overflow-x-auto" data-testid="outlook-numbers">
      <table className="text-left text-xs">
        <caption className="sr-only">
          Chance of up for each index and part of the day, this session
        </caption>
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
                  title={outlookLabelWords(label, prior)}
                >
                  {COLUMN_HEADS[label]}
                </th>
              )),
            )}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th
              scope="row"
              className="sticky left-0 border-b border-line bg-surface py-2 pr-4 align-top font-medium whitespace-nowrap"
            >
              {day ? outlookSessionWords(day) : 'This session'}
            </th>
            {OUTLOOK_INDEXES.flatMap((index) => {
              const shown = outlookShownNumbers(snapshots, index);
              return OUTLOOK_CARD_LABELS.map((label) => {
                const n = shown.find((x) => x.label === label);
                return (
                  <td
                    key={`${index}-${label}`}
                    className="border-b border-line px-3 py-2 align-top whitespace-nowrap"
                    title={`${outlookLabelWords(label, prior)}. ${outlookLabelExplainer(label, prior)}`}
                    data-testid={`outlook-row-${index}-${label}`}
                  >
                    {n ? (
                      <NumberCell
                        n={n}
                        index={index}
                        lastNight={preopenIn && n.snapshot === 'close'}
                      />
                    ) : (
                      <span className="text-ink-muted">No number</span>
                    )}
                  </td>
                );
              });
            })}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** One cell: the benchmark's chance of up, the ML model's below it, the leading one in bold. */
function NumberCell({
  n,
  index,
  lastNight,
}: {
  n: OutlookShownNumber;
  index: OutlookIndex;
  lastNight: boolean;
}) {
  const model = n.model;
  const modelLeads = Boolean(model?.passed && model.pUp !== null);
  const lead = 'block font-medium';
  const beside = 'block text-ink-muted';
  return (
    <>
      <span
        className={modelLeads ? beside : lead}
        title={`Benchmark: ${OUTLOOK_SOURCE_NAMES[n.source]}`}
      >
        Benchmark {chanceText(n.pUp)}
      </span>
      {model && (
        <span
          className={modelLeads ? lead : beside}
          title={modelTitle(model)}
          data-testid={`outlook-model-${index}-${n.label}`}
        >
          {modelWords(model)}
        </span>
      )}
      {lastNight && <span className={beside}>evening run</span>}
      {!n.counts && <span className={beside}>arrived too late: not scored</span>}
    </>
  );
}

/** The ML model's number in a cell (owner, 2026-12-19: its status beside it). */
function modelWords(model: OutlookModelNumber): string {
  if (model.pUp === null) return 'ML model left out';
  if (model.noModel) return 'ML model none';
  return `ML model ${chanceText(model.pUp)}${model.passed ? ' (passed)' : ''}`;
}

/** The ML model's status in full, kept in the cell's tooltip. */
function modelTitle(model: OutlookModelNumber): string {
  if (model.pUp === null)
    return `ML model left out today${model.withheld ? `: ${model.withheld}` : ''}`;
  if (model.noModel) return 'ML model: none found in training (uses the long-run average)';
  return model.passed ? 'ML model: passed its tests' : `ML model: ${OUTLOOK_MODEL_NOT_PASSED}`;
}
