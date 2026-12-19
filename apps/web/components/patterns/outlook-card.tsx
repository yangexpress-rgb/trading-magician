import {
  formatDateTime,
  labDay,
  OUTLOOK_INDEXES,
  OUTLOOK_INDEX_NAMES,
  OUTLOOK_LABEL_WORDS,
  OUTLOOK_SNAPSHOT_WORDS,
  OUTLOOK_SOURCE_NAMES,
  OUTLOOK_MODEL_NOT_PASSED,
  OUTLOOK_TIER_WORDS,
  outlookCallTier,
  outlookRuleWords,
  type OutlookModelNumber,
  outlookShownRange,
  type OutlookExpectedRange,
  outlookResultLines,
  outlookRevisedWords,
  outlookShownNumbers,
  pctText,
  type DisplayPreferences,
  type OutlookCall,
  type OutlookCallWindow,
  pctNumber,
  type OutlookIndex,
  type OutlookOutcome,
  type OutlookStoredSnapshot,
} from '@tm/domain';
import { Badge, Card } from '@tm/ui';
import { OutlookCallForm } from './outlook-call-form';

/**
 * A probability as a whole percent of an up outcome (owner, 2026-12-18: probabilities and
 * confidence choices are whole percents, an exception to two decimals on every percentage).
 */
const upText = (pUp: number) => `${Math.round(pUp * 100)}%`;

/** How the expected range was worked out, named in its label. */
function rangeWords(r: OutlookExpectedRange): string {
  if (r.source === 'vxn') return `VXN ${r.level.toFixed(2)} ÷ √252`;
  if (r.source === 'vix') return `VIX ${r.level.toFixed(2)} ÷ √252`;
  return `VIX ${r.level.toFixed(2)} × ${(r.ratio ?? 1).toFixed(2)} NDX/SPX 20-day realized volatility ÷ √252; VXN not yet published`;
}

export interface OutlookResult {
  day: string;
  outcomes: OutlookOutcome[];
  snapshots: OutlookStoredSnapshot[];
  calls: OutlookCall[];
}

/**
 * Pattern Lab's index outlook card (ML spec "Daily index outlook" v1.4 §11;
 * N793, N794; ADR 0214, 0215). For the session shown: the numbers the ML host
 * froze the evening before and before the open, as they arrived, beside the
 * owner's own call; under them how the last finished session went. Until a
 * model passes its tests the numbers are the plain baselines, named as such.
 */
export function OutlookCard({
  day,
  callWindow,
  calls,
  snapshots,
  result,
  admin,
  prefs,
}: {
  /** The session the card is about. */
  day: string | undefined;
  callWindow: OutlookCallWindow | undefined;
  calls: OutlookCall[];
  snapshots: OutlookStoredSnapshot[];
  result: OutlookResult | undefined;
  admin: boolean;
  prefs: DisplayPreferences;
}) {
  const taking = Boolean(callWindow?.open && callWindow.day === day);
  // A model that passed its tests would lead; none has (step 4, 2026-12-19), so the trained
  // model is shown beside each series' best simple baseline (owner, 2026-12-19).
  const model = snapshots.some((s) => s.indexes.some((i) => i.model));
  return (
    <Card aria-labelledby="lab-outlook-heading" className="space-y-3" data-testid="lab-outlook">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="lab-outlook-heading" className="section-title">
          Index outlook
        </h2>
        {day && <span className="text-sm text-ink-muted">Session of {labDay(day)}</span>}
        <Badge tone="neutral">Experimental</Badge>
      </div>
      <p className="text-sm text-ink-muted">
        {snapshots.length === 0
          ? 'The daily numbers for SPX and NDX show here once the evening and pre-open runs have sent them. '
          : model
            ? 'No model has passed its tests: each number is the series’ best simple baseline, with the trained model beside it. '
            : 'No model has passed its tests yet: the numbers are plain baselines, named beside each one. '}
        Everything is frozen before the open and scored after the close. Information only, not a
        trading signal.
      </p>
      {snapshots.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2" data-testid="outlook-numbers">
          {OUTLOOK_INDEXES.map((index) => (
            <IndexNumbers key={index} index={index} snapshots={snapshots} />
          ))}
        </div>
      )}
      {snapshots.length > 0 && (
        <p className="text-xs text-ink-muted" data-testid="outlook-received">
          {snapshots
            .map(
              (s) =>
                `${OUTLOOK_SNAPSHOT_WORDS[s.snapshot]} numbers received ${formatDateTime(s.receivedAt, prefs)}`,
            )
            .join('. ')}
          .
        </p>
      )}
      {calls.length > 0 && (
        <ul className="space-y-1 text-sm" data-testid="outlook-calls">
          {calls.map((c) => (
            <li key={c.index} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">
                Your call, {OUTLOOK_INDEX_NAMES[c.index]}: {c.direction === 'up' ? 'Up' : 'Down'}{' '}
                {Math.round(c.confidence)}%
              </span>
              <Badge tone="neutral">{OUTLOOK_TIER_WORDS[outlookCallTier(c.confidence)]}</Badge>
              <span className="text-ink-muted">
                frozen {formatDateTime(c.enteredAt, prefs)}
                {c.revisions > 0 ? `, ${outlookRevisedWords(c.revisions)}` : ''}
                {c.reason ? `. ${c.reason}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {callWindow && admin && taking && (
        <OutlookCallForm
          day={callWindow.day}
          indexes={OUTLOOK_INDEXES}
          called={calls.map((c) => c.index)}
        />
      )}
      {callWindow && !taking && (
        <p className="text-sm text-ink-muted" data-testid="outlook-call-closed">
          Calls for {labDay(callWindow.day)} open after today&rsquo;s close,{' '}
          {formatDateTime(callWindow.opensAt, prefs)}, and are taken until the 09:30 open (New
          York).
        </p>
      )}
      {callWindow && taking && !admin && calls.length === 0 && (
        <p className="text-sm text-ink-muted">No call entered for this session yet.</p>
      )}
      {result && <LastResult result={result} />}
    </Card>
  );
}

function IndexNumbers({
  index,
  snapshots,
}: {
  index: OutlookIndex;
  snapshots: OutlookStoredSnapshot[];
}) {
  const numbers = outlookShownNumbers(snapshots, index);
  // Context comes from the newest snapshot that has it.
  const newest = [...snapshots]
    .reverse()
    .map((s) => s.indexes.find((i) => i.index === index))
    .filter((i) => i !== undefined);
  const pre = newest.find((i) => i.impliedMove !== null);
  const setups = newest[0]?.setups ?? [];
  const notChecked = newest[0]?.setupsNotChecked ?? null;
  const fallbacks = newest[0]?.fallbacks ?? [];
  // Shown only on a day they fire, from the newest snapshot (owner, 2026-12-19).
  const rules = newest[0]?.rules ?? [];
  const rebuilt = newest.some((i) => i.rebuiltClose);
  const estimated = newest.find((i) => i.weightsEstimated)?.weightsEstimated ?? null;
  const range = outlookShownRange(index, newest);
  return (
    <section aria-label={OUTLOOK_INDEX_NAMES[index]} className="space-y-1 text-sm">
      <h3 className="font-medium">{OUTLOOK_INDEX_NAMES[index]}</h3>
      {numbers.length === 0 && <p className="text-ink-muted">No numbers for this session.</p>}
      <ul className="space-y-1">
        {numbers.map((n) => (
          <li key={n.label} className="flex flex-wrap items-baseline gap-x-2">
            <span>
              {OUTLOOK_LABEL_WORDS[n.label]}: <span className="font-medium">{upText(n.pUp)}</span>
            </span>
            <span className="text-ink-muted">
              {OUTLOOK_SOURCE_NAMES[n.source]}, {OUTLOOK_SNAPSHOT_WORDS[n.snapshot].toLowerCase()}
              {n.counts ? '' : ', arrived too late: not scored'}
            </span>
            {n.model && <ModelBeside model={n.model} label={n.label} index={index} />}
          </li>
        ))}
      </ul>
      {range !== null && (
        <p className="text-ink-muted">
          Expected one-day range ±{pctText(range.move).replace('+', '')} ({rangeWords(range)}).
        </p>
      )}
      {pre && pre.impliedMove !== null && (
        <p className="text-ink-muted">
          Pre-market by 09:05: {pctText(pre.impliedMove)}
          {pre.coverage !== null ? `, ${pctNumber(pre.coverage * 100)}% of the weight traded` : ''}.
        </p>
      )}
      {rules.map((r) => {
        const words = outlookRuleWords(r);
        return (
          <p key={`${r.label}-${r.rule}`} data-testid={`outlook-rule-${index}`}>
            <span className="font-medium">{words.title}</span>{' '}
            <span className="text-ink-muted">
              {OUTLOOK_LABEL_WORDS[r.label]}. {words.record}
            </span>
          </p>
        );
      })}
      {setups.length > 0 && (
        <p className="text-ink-muted" data-testid={`outlook-setups-${index}`}>
          Setups that fired: {setups.map((s) => s.name).join(', ')} (not yet proven).
        </p>
      )}
      {notChecked && (
        <p className="text-ink-muted" data-testid={`outlook-setups-not-checked-${index}`}>
          Setups {notChecked}.
        </p>
      )}
      {fallbacks.length > 0 && (
        <p className="text-ink-muted" data-testid={`outlook-fallbacks-${index}`}>
          Left out:{' '}
          {fallbacks
            .map(
              (f) =>
                `${OUTLOOK_SOURCE_NAMES[f.source]} (${OUTLOOK_LABEL_WORDS[f.label].toLowerCase()}), ${f.reason}`,
            )
            .join('; ')}
          .
        </p>
      )}
      {rebuilt && (
        <p className="text-ink-muted">
          The prior close is the rebuilt one: the official close had not arrived.
        </p>
      )}
      {estimated && (
        <p className="text-ink-muted" data-testid={`outlook-weights-estimated-${index}`}>
          Weights estimated: {estimated.members.join(', ')} (
          {pctText(estimated.weight).replace('+', '')} of the index), until index fund holdings
          confirm them.
        </p>
      )}
    </section>
  );
}

/** The trained model's number beside the headline, with its status (owner, 2026-12-19). */
function ModelBeside({
  model,
  label,
  index,
}: {
  model: OutlookModelNumber;
  label: string;
  index: OutlookIndex;
}) {
  const status = model.passed ? '' : `, ${OUTLOOK_MODEL_NOT_PASSED}`;
  // The data the model was fitted on ends here (owner's review of PR 726).
  const fitted = model.fitThrough
    ? ` (fitted on data through ${model.fitThrough.slice(0, 4)})`
    : '';
  const never = model.missing.filter((m) => m.neverMissing).map((m) => m.column);
  return (
    <span className="w-full text-ink-muted" data-testid={`outlook-model-${index}-${label}`}>
      {model.pUp === null
        ? `Model left out of this snapshot${model.withheld ? `: ${model.withheld}` : ''}.`
        : model.noModel
          ? `Model ${upText(model.pUp)}${fitted}: the base rate, no model found in training${status}.`
          : `Model ${upText(model.pUp)}${fitted}${status}.`}
      {model.missing.length > 0 &&
        ` Inputs missing at the freeze: ${model.missing.map((m) => m.column).join(', ')}` +
          (never.length ? ` (never missing in training: ${never.join(', ')})` : '') +
          '.'}
    </span>
  );
}

const WHO: Record<'close' | 'preopen' | 'call', string> = {
  close: 'Evening',
  preopen: 'Pre-open',
  call: 'Your call',
};

function LastResult({ result }: { result: OutlookResult }) {
  return (
    <div className="space-y-1 border-t border-line pt-3 text-sm" data-testid="outlook-result">
      <h3 className="font-medium">Last session scored: {labDay(result.day)}</h3>
      <ul className="space-y-1">
        {result.outcomes.map((o) => {
          const lines = outlookResultLines(o, result.snapshots, result.calls);
          return (
            <li key={o.index} className="flex flex-wrap items-baseline gap-x-2">
              <span>
                {OUTLOOK_INDEX_NAMES[o.index]} closed {o.cc > 0 ? 'up' : 'down'} {pctText(o.cc)}
                {o.co !== null && o.oc !== null
                  ? ` (overnight ${pctText(o.co)}, session ${pctText(o.oc)})`
                  : ''}
                {o.rebuiltClose ? ', rebuilt close until the official one arrives' : ''}.
              </span>
              {lines.map((l) => (
                <span key={l.who} className="text-ink-muted">
                  {WHO[l.who]} {upText(l.pUp)} up:{' '}
                  {l.hit === null ? 'no side taken' : l.hit ? 'right' : 'wrong'}.
                </span>
              ))}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
