import {
  labColumns,
  labDuringUpdateLine,
  labGainPct,
  labGapLine,
  labPrecursorLine,
  labPerTrade,
  labResultLine,
  labRuleLines,
  labStabilityLine,
  labUnitWords,
  type LabCandidate,
  type LabPeriod,
  type LabRunResult,
  type LabVerdictCode,
} from '@tm/domain';
import type { LabLockboxOpeningRow } from '@tm/db';
import { Badge, Card } from '@tm/ui';
import { OpenLockboxButton } from './open-lockbox';

/**
 * A finished run's result (U4, N748): ranked combinations as cards, plain on
 * the surface: the rule the machine chose, its out-of-sample record, the
 * corrected figure, the yearly breakdown, the control and the missing-price
 * bound. Counts and fold detail sit in the run's Advanced layer.
 */

const LABELS = new Map(labColumns().map((c) => [c.key, c.label]));
const label = (key: string) => LABELS.get(key) ?? key;

const TONE: Record<LabVerdictCode, 'ok' | 'warn' | 'neutral' | 'danger'> = {
  holds_up: 'ok',
  bias: 'warn',
  unstable: 'warn',
  unsteady: 'neutral',
  control: 'neutral',
  not_significant: 'neutral',
  too_few: 'neutral',
};

const pct = (x: number, _digits = 2) => `${(x * 100).toFixed(2)}%`;
const n = (x: number) => Math.round(x).toLocaleString('en-US');

/**
 * How much a rule beat the index average: per trade (one holding period, on the
 * days it signals) where the figures carry the session count, else the average
 * over every test day with no-signal days as 0 (results scored before that).
 */
function aboveAverage(
  s: { mean: number; days: number; sessions?: number | undefined },
  period: LabPeriod,
): string {
  const { one, many } = labUnitWords(period);
  const perTrade = labPerTrade(s);
  return perTrade === null
    ? `${labGainPct(s.mean)} above the index average, averaged over every test ${one} (${many} without a signal count as 0)`
    : `${labGainPct(perTrade)} above the index average per trade (one holding period), ${labGainPct(s.mean)} averaged over all ${n(s.sessions ?? 0)} test ${many}`;
}

interface LockboxProps {
  runId: string;
  runNo: number;
  admin: boolean;
  openings: LabLockboxOpeningRow[];
}

function Lockbox({ c, p, period }: { c: LabCandidate; p: LockboxProps; period: LabPeriod }) {
  const o = p.openings.find((x) => x.candidateKey === c.key);
  if (!o)
    return p.admin ? (
      <OpenLockboxButton runId={p.runId} runNo={p.runNo} candidateKey={c.key} />
    ) : null;
  return (
    <div className="rounded-md border border-line p-2 text-sm" data-testid="lab-lockbox-result">
      <strong>Lockbox</strong> (opened once, apart from the search figures):{' '}
      {o.status === 'requested'
        ? 'waiting for the ML host to score it.'
        : o.result
          ? `${n(o.result.events)} events on ${n(o.result.days)} ${labUnitWords(period).many}, ${aboveAverage(o.result, period)} (t ${o.result.t.toFixed(2)}), ${o.result.from} to ${o.result.to}.`
          : `could not be scored: ${o.error ?? 'no reason given'}`}
    </div>
  );
}

function CandidateCard({
  c,
  rank,
  controlP95,
  pooled,
  stability,
  lockbox,
  period,
}: {
  c: LabCandidate;
  rank: number;
  controlP95: number;
  /** Results scored under ADR 0209 §8 (out-of-sample count, pooled controls); older ones not. */
  pooled: boolean;
  stability: LabRunResult['stability'];
  lockbox: LockboxProps | null;
  /** The run's bar size: an intraday run's "days" are its bars (N956). */
  period: LabPeriod;
}) {
  const { many } = labUnitWords(period);
  return (
    <Card className="space-y-2" data-testid="lab-candidate" data-verdict={c.verdict.code}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">Candidate {rank}</h3>
        <span className="flex flex-wrap gap-1">
          <Badge tone={TONE[c.verdict.code]}>{c.verdict.text}</Badge>
          {c.fall && (
            <span data-testid="lab-candidate-fall">
              <Badge tone={TONE[c.fall.verdict.code]}>{c.fall.verdict.text}</Badge>
            </span>
          )}
        </span>
      </div>
      <ul className="space-y-0.5 text-sm font-semibold" data-testid="lab-candidate-rule">
        {labRuleLines(c, label).map((line, i) => (
          <li key={i}>
            {i > 0 && <span className="font-normal text-ink-muted">And </span>}
            {line}
          </li>
        ))}
      </ul>
      <ul className="space-y-1 text-sm">
        {c.precursor && (
          <li data-testid="lab-candidate-precursor">
            Out of sample: {labPrecursorLine(c.precursor, period)}
          </li>
        )}
        <li>
          Out of sample: {n(c.events)} events on {n(c.days)} {many} with a signal,{' '}
          {aboveAverage(c, period)} after costs (t {c.t.toFixed(2)}).
        </li>
        <li>
          Score after correcting for the search: {pct(c.dsrEffective, 0)}, needs 95.00% (deflated
          Sharpe on{' '}
          {pooled
            ? `the effective number of candidates tested out of sample; ${pct(c.dsrRaw, 0)} counting each`
            : `the effective tries; ${pct(c.dsrRaw, 0)} on every try`}
          ).
        </li>
        <li>
          {pooled ? 'Control runs' : 'Control run'}: {c.t > controlP95 ? 'above' : 'not above'}{' '}
          {pooled ? 'their pooled' : 'its'} 95th percentile (t {controlP95.toFixed(2)}).
        </li>
        {c.smallest && (
          <li data-testid="lab-candidate-smallest">
            The smallest effect this rule could have confirmed: {labGainPct(c.smallest.mean)} on
            average over all test {many} (t {c.smallest.t.toFixed(2)}); it had {labGainPct(c.mean)}.
          </li>
        )}
        <li>
          Missing former-member prices could lower the average over all test {many} to{' '}
          {labGainPct(c.bias.worstMean)} (worst case, {n(c.bias.missingEvents)} events they might
          have added).
        </li>
        {c.stability && stability && (
          <li data-testid="lab-candidate-stability">
            Stability check: held up again in {c.stability.again} of {stability.reruns} slightly
            changed reruns; needs {stability.need}
            {stability.provisional ? ' (provisional)' : ''}.
          </li>
        )}
        <li>
          Chosen by {c.foldsChosen} of the yearly searches
          {c.firstChosen ? `, first for ${c.firstChosen}` : ''}; positive in {c.yearsPositive} of{' '}
          {c.oosYears ?? c.years.length} out-of-sample years (each year's thresholds from the years
          before it).
        </li>
      </ul>
      <table className="text-xs" data-testid="lab-candidate-years">
        <thead>
          <tr className="text-ink-muted">
            <th className="pr-4 text-left font-normal">Test year</th>
            <th className="pr-4 text-right font-normal">Events</th>
            <th className="pr-4 text-right font-normal">
              {c.years.every((y) => labPerTrade(y) !== null)
                ? 'Above average per trade'
                : `Above average (all ${many})`}
            </th>
            <th className="text-right font-normal">Hit rate</th>
          </tr>
        </thead>
        <tbody>
          {c.years.map((y) => (
            <tr key={y.year}>
              <td className="pr-4">
                {y.year}
                {y.outOfSample === false ? ' (before it was chosen)' : ''}
              </td>
              <td className="pr-4 text-right">{n(y.events)}</td>
              <td className="pr-4 text-right">
                {labGainPct(
                  c.years.every((v) => labPerTrade(v) !== null) ? (labPerTrade(y) ?? 0) : y.mean,
                )}
              </td>
              <td className="text-right">{pct(y.hitRate, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {lockbox && <Lockbox c={c} p={lockbox} period={period} />}
    </Card>
  );
}

export function RunResults({
  result,
  lockbox,
  period = 'day',
}: {
  result: LabRunResult;
  /** Null for a benchmark (N807): it never opens the lockbox. */
  lockbox: LockboxProps | null;
  /** The run's bar size (N956); results before it was stored are daily. */
  period?: LabPeriod;
}) {
  const stable = result.features.filter((f) => f.stable);
  const oneYear = result.features.filter((f) => f.oneYear);
  // Runs whose rules are not searched for (N898) have no feature screen.
  const searched = (result.source ?? 'search') === 'search';
  return (
    <div className="space-y-3" data-testid="lab-run-results">
      <Card className="space-y-2">
        <h2 className="section-title">Results</h2>
        <p className="text-sm">{labResultLine(result)}</p>
        <ul className="space-y-1 text-sm text-ink-muted">
          <li>
            Each year from {result.folds[0] ?? '—'} to {result.folds.at(-1) ?? '—'} was searched
            using only the years before it, then tested on that year.
          </li>
          <li>
            {n(result.trials.search)}{' '}
            {searched ? 'combinations tried' : 'rules scored over the years'} (
            {n(result.trials.effective)} once alike ones are grouped)
            {result.outOfSample
              ? `; ${n(result.outOfSample.tested)} candidates tested out of sample (${result.outOfSample.effective.toFixed(2)} once alike ones are grouped)`
              : ''}
            ; {result.control.runs ?? 1} control run{(result.control.runs ?? 1) === 1 ? '' : 's'}{' '}
            tried {n(result.trials.control)} on scrambled outcomes.
          </li>
          {!searched && (
            <li>
              No feature screen in this type of run: its rules were scored as they came, with cut
              points from the years before each test year.
            </li>
          )}
          <li hidden={!searched}>
            Features the screen kept finding:{' '}
            {stable.length ? stable.map((f) => label(f.column)).join(', ') : 'none in most years'}.
            {oneYear.length > 0 &&
              ` In one year only: ${oneYear
                .slice(0, 6)
                .map((f) => label(f.column))
                .join(', ')}.`}
          </li>
          {result.reach && result.reach.medianMean !== null && (
            <li data-testid="lab-reach">
              The smallest effect this run could have confirmed, from{' '}
              {result.reach.effectiveTries.toFixed(1)} effective tries out of sample: about{' '}
              {labGainPct(result.reach.medianMean)} on average over all test days for its typical
              candidate
              {result.reach.medianEvents !== null
                ? ` (${n(Math.round(result.reach.medianEvents))} events out of sample)`
                : ''}
              , {labGainPct(result.reach.lowestMean ?? result.reach.medianMean)} for its best-placed
              one (t {result.reach.medianT?.toFixed(2) ?? '–'} typical).
            </li>
          )}
          {result.stability && (
            <li data-testid="lab-stability">{labStabilityLine(result.stability)}</li>
          )}
          {result.gap && <li data-testid="lab-gap">{labGapLine(result.gap)}</li>}
          {result.duringUpdate && (
            <li data-testid="lab-during-update">{labDuringUpdateLine(result.duringUpdate)}</li>
          )}
          <li>Run time {Math.round(result.seconds.total / 60)} minutes on the ML host.</li>
        </ul>
      </Card>
      {result.candidates.map((c, i) => (
        <CandidateCard
          key={c.key}
          c={c}
          rank={i + 1}
          controlP95={result.control.p95}
          pooled={result.outOfSample !== undefined}
          stability={result.stability}
          lockbox={lockbox}
          period={period}
        />
      ))}
    </div>
  );
}

export function ResultAdvanced({ result }: { result: LabRunResult }) {
  return (
    <>
      <dt className="text-ink-muted">Engine</dt>
      <dd>{result.engine}</dd>
      <dt className="text-ink-muted">Data fingerprint</dt>
      <dd className="font-mono">{result.fingerprint}</dd>
      <dt className="text-ink-muted">Rows</dt>
      <dd>
        {n(result.dataset.rows)} stock-days, {result.dataset.features} features
      </dd>
      <dt className="text-ink-muted">Trials</dt>
      <dd>
        {n(result.trials.total)} in all, {n(result.trials.perFold)} per yearly search; effective
        ratio {result.trials.effectiveRatio.toFixed(2)}
      </dd>
      <dt className="text-ink-muted">Control</dt>
      <dd>
        best t {result.control.best.toFixed(2)}, 95th percentile {result.control.p95.toFixed(2)} of{' '}
        {result.control.candidates} candidates
        {result.control.p95Each
          ? ` pooled from ${result.control.runs} runs (each: ${result.control.p95Each.map((x) => x.toFixed(2)).join(', ')})`
          : ''}
      </dd>
      <dt className="text-ink-muted">Yearly top rule</dt>
      <dd>
        t {result.method.t.toFixed(2)} over {n(result.method.days)} days (control{' '}
        {result.method.controlT.toFixed(2)})
      </dd>
      <dt className="text-ink-muted">Screen AUC by test year</dt>
      <dd>
        {result.screens
          .map(
            (s) =>
              `${s.testYear}: trees ${s.aucTrees?.toFixed(2) ?? '—'}, logistic ${s.aucLogistic?.toFixed(2) ?? '—'}`,
          )
          .join('; ')}
      </dd>
      <dt className="text-ink-muted">Run time</dt>
      <dd>
        {Math.round(result.seconds.total)} s (loading {Math.round(result.seconds.load)} s)
      </dd>
    </>
  );
}
