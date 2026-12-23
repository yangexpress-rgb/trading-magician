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
  outlookMissingWords,
  outlookNextOvernight,
  outlookRunName,
  OUTLOOK_PRECLOSE_LINE,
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
  outlookSnapshotCounts,
  pctText,
  type DisplayPreferences,
  type OutlookCall,
  type OutlookCallWindow,
  type OutlookIndex,
  type OutlookLabel,
  type OutlookSnapshot,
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

/** Section 1's sub-line, by state (owner's card wording spec v1, 2026-12-19; release times 2026-12-23). */
export function systemIntro(released: readonly OutlookStoredSnapshot[]): string {
  const passed = released.some((s) => s.indexes.some((i) => i.model?.labels.some((l) => l.passed)));
  return (
    'The chance each comparison comes out higher. Each number comes out once, before the part of the day it describes: overnight before the prior close, the session and the whole day at 9:10 AM. ' +
    (passed
      ? 'The main number is the machine-learning model’s where it has passed its tests, and a simple benchmark where it has not.'
      : 'No machine-learning model has passed its tests yet, so the main number is a simple benchmark. Where the model has a number of its own, it is shown beside it for comparison.')
  );
}

/** The label whose rule decides whether a run's snapshot was in before its period started. */
const RUN_LABEL: Record<OutlookSnapshot, OutlookLabel> = {
  preclose: 'co',
  close: 'co',
  preopen: 'cc',
};

/** The snapshots the card shows: the releasing runs', in before the period each describes. */
const releasedIn = (snapshots: readonly OutlookStoredSnapshot[]) =>
  snapshots.filter(
    (s) =>
      s.snapshot !== 'close' &&
      outlookSnapshotCounts(s.day, s.snapshot, RUN_LABEL[s.snapshot], s.receivedAt),
  );

/** When each number came out, or is due, said once under the table. */
export function releasedLine(
  day: string,
  snapshots: readonly OutlookStoredSnapshot[],
  now: Date,
  releasedOnceFrom: string | null,
): string {
  const part = (what: string, snapshot: OutlookSnapshot, label: OutlookLabel) => {
    const s = snapshots.find((x) => x.snapshot === snapshot);
    if (!s) return `${what}: ${outlookMissingWords(day, label, now, releasedOnceFrom)}.`;
    const at = outlookNyDayTime(s.receivedAt);
    return releasedIn([s]).length
      ? `${what}: released ${at}.`
      : `${what}: missed (in at ${at}, too late to count).`;
  };
  return `${part('Overnight', 'preclose', 'co')} ${part('Session and whole day', 'preopen', 'cc')}`;
}

/**
 * Pattern Lab's index outlook card (ML spec "Daily index outlook" v1.4 §11; N793, N794; ADR
 * 0214, 0215, 0222), in two parts (owner's card wording spec v1, 2026-12-19): 1. the system's
 * outlook for the session, 2. the owner's own call, then 3. how the last finished session went.
 * Until a model passes its tests the main numbers are simple benchmarks, named as such. Each row
 * comes from the one run that releases it, before its period starts (owner, 2026-12-23): nothing
 * here comes from the evening run, which goes on for the record.
 */
export function OutlookCard({
  day,
  callWindow,
  calls,
  snapshots,
  history = [],
  releasedOnceFrom = null,
  awaiting = null,
  admin,
  now = new Date(),
  today = nyDate(now),
}: {
  /** The session the card is about. */
  day: string | undefined;
  /** The time the page was made: what is due and what never came. */
  now?: Date;
  /** New York's date now: before the session day the card names the session, not "today". */
  today?: string;
  callWindow: OutlookCallWindow | undefined;
  calls: OutlookCall[];
  snapshots: OutlookStoredSnapshot[];
  /** The finished sessions, newest first: How it went. */
  history?: OutlookResult[];
  /** The first session with a pre-close number: before it, rows could come from the evening run. */
  releasedOnceFrom?: string | null;
  /** The session before `day` while its result is not in: its row stays, under this one's. */
  awaiting?: { day: string; snapshots: OutlookStoredSnapshot[] } | null;
  admin: boolean;
  prefs: DisplayPreferences;
}) {
  const taking = Boolean(callWindow?.open && callWindow.day === day);
  const released = releasedIn(snapshots);
  const next = outlookNextOvernight(now);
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
          {systemIntro(released)}
        </p>
        {day && (
          <OutlookNumbersTable
            rows={[
              { day, snapshots: released },
              ...(awaiting
                ? [{ day: awaiting.day, snapshots: releasedIn(awaiting.snapshots), awaiting: true }]
                : []),
            ]}
            now={now}
            releasedOnceFrom={releasedOnceFrom}
          />
        )}
        {released.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            {OUTLOOK_INDEXES.map((index) => (
              <IndexNotes
                key={index}
                index={index}
                snapshots={released}
                prior={outlookPriorName(day)}
              />
            ))}
          </div>
        )}
        <div className="space-y-1 text-xs text-ink-muted">
          <p data-testid="outlook-segments">{OUTLOOK_SEGMENTS_LINE}</p>
          {released.some((s) => s.snapshot === 'preclose') && (
            <p data-testid="outlook-preclose-line">{OUTLOOK_PRECLOSE_LINE}</p>
          )}
          {day && (
            <p data-testid="outlook-received">
              {releasedLine(day, snapshots, now, releasedOnceFrom)}
            </p>
          )}
          {next && (
            <p data-testid="outlook-next-overnight">
              The next overnight number, into {outlookShortDay(next.day)}, is due today at{' '}
              {outlookNyTime(next.at)}.
            </p>
          )}
        </div>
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

      <OutlookResultsMatrix history={history} releasedOnceFrom={releasedOnceFrom} />
    </Card>
  );
}

function IndexNotes({
  index,
  snapshots,
  prior,
}: {
  index: OutlookIndex;
  /** The released snapshots: the pre-close one and the 9:10 AM one. */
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
    return i ? [{ run: outlookRunName(s.snapshot, s.day), i }] : [];
  });
  const newest = byRun.map((r) => r.i);
  // The run each note below comes from (N804).
  const newestRun = byRun[0]?.run ?? '';
  const pre = newest.find((i) => i.impliedMove !== null);
  const setups = newest[0]?.setups ?? [];
  const notChecked = newest[0]?.setupsNotChecked ?? null;
  // Each run leaves out its own benchmarks; both are shown.
  const fallbacks = byRun
    .map((r) => ({ run: r.run, left: r.i.fallbacks ?? [] }))
    .filter((f) => f.left.length > 0);
  // Shown only on a day they fire, from the newest snapshot (owner, 2026-12-19).
  const rules = newest[0]?.rules ?? [];
  const rebuiltIn = byRun.find((r) => r.i.rebuiltClose);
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
    rebuiltIn !== undefined ||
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
          {fallbacks.map(({ run, left }) => (
            <p key={run} data-testid={`outlook-fallbacks-${index}`}>
              Left out:{' '}
              {left
                .map(
                  (f) =>
                    `${OUTLOOK_SOURCE_NAMES[f.source]} (${lowerFirst(outlookLabelWords(f.label, prior))}), ${f.reason}`,
                )
                .join('; ')}{' '}
              ({run}).
            </p>
          ))}
          {missing.map((n) => (
            <p key={n.label} data-testid={`outlook-model-missing-${index}-${n.label}`}>
              {outlookLabelWords(n.label, prior)}, ML model inputs missing at the freeze:{' '}
              {n.model?.missing.map((m) => m.column).join(', ')}
              {neverMissing(n.model)}.
            </p>
          ))}
          {fitThrough && <p>The ML model was fitted on data through {fitThrough.slice(0, 4)}.</p>}
          {rebuiltIn && (
            <p data-testid={`outlook-rebuilt-${index}`}>
              The prior close is the rebuilt one: the official close had not arrived (
              {rebuiltIn.run}).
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
 * passed its tests; then the model leads. A cell names the run its number came from, or says when
 * it is due (owner, 2026-12-23). From 15:55 the session just ending stays as a second row until its
 * result is in. Display only: the stored numbers are unchanged.
 */
function OutlookNumbersTable({
  rows,
  now,
  releasedOnceFrom,
}: {
  /** The session the card is about, then the one before it while its result is not in. */
  rows: { day: string; snapshots: OutlookStoredSnapshot[]; awaiting?: boolean }[];
  now: Date;
  releasedOnceFrom: string | null;
}) {
  const prior = outlookPriorName(rows[0]?.day);
  return (
    <div className="relative overflow-x-auto" data-testid="outlook-numbers">
      <table className="text-left text-xs">
        <caption className="sr-only">
          Chance of up for each index and part of the day, by session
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
          {rows.map((row) => (
            <tr key={row.day} data-testid={row.awaiting ? 'outlook-awaiting' : undefined}>
              <th
                scope="row"
                className="sticky left-0 border-b border-line bg-surface py-2 pr-4 align-top font-medium whitespace-nowrap"
              >
                {outlookSessionWords(row.day)}
                {row.awaiting && (
                  <span className="block font-normal text-ink-muted">awaiting result</span>
                )}
              </th>
              {OUTLOOK_INDEXES.flatMap((index) => {
                const shown = outlookShownNumbers(row.snapshots, index);
                const before = outlookPriorName(row.day);
                return OUTLOOK_CARD_LABELS.map((label) => {
                  const n = shown.find((x) => x.label === label);
                  const id = `${index}-${label}`;
                  return (
                    <td
                      key={id}
                      className="border-b border-line px-3 py-2 align-top whitespace-nowrap"
                      title={`${outlookLabelWords(label, before)}. ${outlookLabelExplainer(label, before)}`}
                      data-testid={`outlook-${row.awaiting ? 'awaiting' : 'row'}-${id}`}
                    >
                      {n ? (
                        <NumberCell
                          n={n}
                          day={row.day}
                          testId={row.awaiting ? undefined : `outlook-model-${id}`}
                        />
                      ) : (
                        <span className="text-ink-muted">
                          {outlookMissingWords(row.day, label, now, releasedOnceFrom)}
                        </span>
                      )}
                    </td>
                  );
                });
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One cell: the benchmark's chance of up, the ML model's below it, the leading one in bold. */
function NumberCell({
  n,
  day,
  testId,
}: {
  n: OutlookShownNumber;
  day: string;
  testId?: string | undefined;
}) {
  const model = n.model;
  const modelLeads = Boolean(model?.passed && model.pUp !== null);
  const lead = 'block font-medium';
  const beside = 'block text-ink-muted';
  return (
    <>
      <span className={modelLeads ? beside : lead} title={`Benchmark: ${benchmarkName(n, day)}`}>
        Benchmark {chanceText(n.pUp)}
      </span>
      {model && (
        <span className={modelLeads ? lead : beside} title={modelTitle(model)} data-testid={testId}>
          {modelWords(model)}
        </span>
      )}
      <span className={beside}>{outlookRunName(n.snapshot, day)}</span>
      {n.late && <span className={beside}>late: in at {outlookNyTime(n.receivedAt)}</span>}
    </>
  );
}

/** The benchmark's source; before the close the VIX is the one of the session before (N811). */
function benchmarkName(n: OutlookShownNumber, day: string): string {
  const name = OUTLOOK_SOURCE_NAMES[n.source];
  return n.snapshot === 'preclose' && n.source === 'vix'
    ? `${name} at ${outlookPriorName(outlookPriorSession(day))}'s close`
    : name;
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
