'use client';

import type { WhatIfFigures, WhatIfPart, WhatIfScore } from '@tm/backtest';
import { WHAT_IF_FROM, WHAT_IF_SCORED_FROM, WHAT_IF_TO } from '@tm/backtest';
import type { StrategyTryDto, TriesLedgerDto } from '@tm/contracts';
import { Alert, Badge, Button, Table, Td, TextField, Th } from '@tm/ui';
import { useCallback, useEffect, useState } from 'react';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatDay, formatPct } from '@/lib/backtest-text';

/**
 * Strategy Tune 2a, "What if" (N1006, ADR 0267). A change is stated as a copy of a strategy:
 * here the copy is scored against the strategy it changes, on two whole runs over the same
 * years, walk-forward (the first years are shown, not scored), with and without 2020, and the
 * try is counted in the ledger when it starts. The ledger is shown on both strategies.
 */

const VERDICT: Record<
  WhatIfScore['verdict'],
  { text: string; tone: 'ok' | 'danger' | 'neutral' | 'warn' }
> = {
  better: { text: 'Better', tone: 'ok' },
  worse: { text: 'Worse', tone: 'danger' },
  no_difference: { text: 'Not better', tone: 'neutral' },
  too_small_to_tell: { text: 'Too small to tell', tone: 'warn' },
  too_few: { text: 'Too few trades', tone: 'warn' },
};
const STATUS: Record<StrategyTryDto['status'], string> = {
  running: 'Running',
  scored: 'Scored',
  failed: 'Failed',
  recorded: 'Recorded',
};

const t = (x: number | null) => (x === null ? '—' : x.toFixed(2));
const pct = (x: number | null, signed = true) =>
  x === null ? '—' : <Signed value={x}>{formatPct(x, signed)}</Signed>;

export function WhatIf({ strategyId }: { strategyId: string }) {
  const [ledger, setLedger] = useState<TriesLedgerDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      apiClient.backtests
        .tries(strategyId)
        .then(setLedger, () => setError('Could not load the tries.')),
    [strategyId],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const running = ledger?.tries.some((x) => x.status === 'running') ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [running, load]);

  // Nothing to show on a strategy that is not a copy and has had no tries.
  if (!error && (!ledger || (!ledger.copiedFrom && ledger.tries.length === 0))) return null;
  return (
    <section aria-labelledby="what-if-heading" className="mt-4" data-testid="what-if">
      <h3 id="what-if-heading" className="mb-2 text-sm font-semibold">
        What if
      </h3>
      {error && <Alert>{error}</Alert>}
      {ledger && (
        <>
          <p className="text-sm text-content" data-testid="what-if-count">
            {ledger.count === 1
              ? '1 declared try has'
              : `${ledger.count.toLocaleString()} declared tries have`}{' '}
            been counted against this strategy
            {ledger.looks > 0 &&
              `, beside ${ledger.looks === 1 ? '1 diagnosis look' : `${ledger.looks.toLocaleString()} diagnosis looks`} that changed nothing`}
            . Years read so far:{' '}
            {ledger.seenYears.length ? yearsText(ledger.seenYears) : 'none so far'}. Those years are
            out of fold, not unseen.
          </p>
          {ledger.copiedFrom && (
            <WhatIfForm strategyId={strategyId} ledger={ledger} onStarted={setLedger} />
          )}
          <div className="mt-3 space-y-2">
            {ledger.tries.map((x, i) => (
              <TryCard key={x.id} item={x} open={i === 0} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function yearsText(years: readonly number[]): string {
  const spans: string[] = [];
  let start = years[0] as number;
  let prev = start;
  for (const y of [...years.slice(1), Number.NaN]) {
    if (y === prev + 1) {
      prev = y;
      continue;
    }
    spans.push(start === prev ? String(start) : `${start}-${prev}`);
    start = y;
    prev = y;
  }
  return spans.join(', ');
}

function WhatIfForm({
  strategyId,
  ledger,
  onStarted,
}: {
  strategyId: string;
  ledger: TriesLedgerDto;
  onStarted: (l: TriesLedgerDto) => void;
}) {
  const source = ledger.copiedFrom as NonNullable<TriesLedgerDto['copiedFrom']>;
  const [change, setChange] = useState('');
  const [capital, setCapital] = useState('100000');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const { ledger: next } = await apiClient.backtests.startWhatIf(strategyId, {
        baseStrategyId: source.id,
        change,
        initialCapital: capital,
      });
      setChange('');
      onStarted(next);
    } catch (e) {
      setProblem((e as Error).message || 'Could not start the try.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 rounded-md border border-line p-3" data-testid="what-if-form">
      <p className="text-sm">
        Score this copy against{' '}
        <span className="font-medium">
          {source.number ? `${source.number} ` : ''}
          {source.name}
        </span>
        . Both run once, over {formatDay(WHAT_IF_FROM)} to {formatDay(WHAT_IF_TO)} (sealed years are
        not read); only {WHAT_IF_SCORED_FROM} on is scored, with and without 2020. The try is
        counted when it starts, whatever it scores.
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_10rem]">
        <TextField
          label="The change, in your words"
          name="what-if-change"
          value={change}
          onChange={(e) => setChange(e.target.value)}
        />
        <TextField
          label="Capital, $"
          name="what-if-capital"
          value={capital}
          onChange={(e) => setCapital(e.target.value)}
        />
      </div>
      {problem && <Alert>{problem}</Alert>}
      <Button
        className="mt-2"
        disabled={busy || change.trim() === ''}
        onClick={() => void submit()}
      >
        {busy ? 'Starting…' : 'Score this change'}
      </Button>
    </div>
  );
}

function TryCard({ item, open }: { item: StrategyTryDto; open: boolean }) {
  const s = item.score;
  const verdict = s ? VERDICT[s.verdict] : null;
  const who = (n: string | null, name: string | null) => n ?? name ?? 'a deleted copy';
  return (
    <details open={open} className="rounded-md border border-line" data-testid="what-if-try">
      <summary className="cursor-pointer p-3 text-sm">
        <span className="font-medium">{item.change}</span>
        <span className="text-content">
          {' '}
          · {formatDay(item.createdAt.slice(0, 10))} ·{' '}
          {item.kind === 'study'
            ? `entered by hand${item.years?.length ? `, read ${yearsText(item.years)}` : ''}`
            : `${who(item.candidateNumber, item.candidateName)} against ${who(item.baseNumber, item.baseName)}`}
        </span>{' '}
        <Badge tone="neutral">
          {item.purpose === 'diagnosis'
            ? 'Diagnosis look'
            : item.counted
              ? 'Declared try'
              : 'Not counted: no result'}
        </Badge>{' '}
        <Badge tone={verdict?.tone ?? 'neutral'}>{verdict?.text ?? STATUS[item.status]}</Badge>
      </summary>
      <div className="space-y-3 p-3 pt-0 text-sm">
        {item.failure && <Alert>{item.failure}</Alert>}
        {item.outcome && <p data-testid="what-if-outcome">{item.outcome}</p>}
        {item.status === 'running' && (
          <p className="text-content">Both runs are queued or running; the score follows them.</p>
        )}
        {s && <ScoreView score={s} />}
      </div>
    </details>
  );
}

export function ScoreView({ score }: { score: WhatIfScore }) {
  return (
    <>
      <p data-testid="what-if-sentence">{score.sentence}</p>
      <PartTable
        title={`Scored years, ${score.scoredFrom.slice(0, 4)} to ${score.scoredTo.slice(0, 4)}`}
        part={score.scored}
      />
      <PartTable title="Scored years without 2020" part={score.without2020} />
      <p className="text-content" data-testid="what-if-floor">
        {score.scored.difference.detectablePct === null
          ? 'Too few months with trades in both to say what this comparison can show.'
          : `This comparison can only show an improvement of ${formatPct(score.scored.difference.detectablePct)} a trade or more; the current version's own edge is ${score.edgePct === null ? '—' : formatPct(score.edgePct, true)} a trade${score.floorOk ? '.' : ', so a change of half that could not be seen.'}`}
      </p>
      <details>
        <summary className="cursor-pointer">Year by year</summary>
        <div className="mt-2 overflow-x-auto">
          <Table label="Year by year">
            <thead>
              <tr>
                <Th>Year</Th>
                <Th>Current: trades</Th>
                <Th>vs SPY</Th>
                <Th>Net</Th>
                <Th>Copy: trades</Th>
                <Th>vs SPY</Th>
                <Th>Net</Th>
              </tr>
            </thead>
            <tbody>
              {score.years.map((y) => (
                <tr key={y.year} className={y.scored ? '' : 'text-ink-muted'}>
                  <Td>
                    {y.year}
                    {y.scored ? '' : ' (not scored)'}
                  </Td>
                  <Td>{y.base.trades}</Td>
                  <Td>{pct(y.base.vsSpyPct)}</Td>
                  <Td>{pct(y.base.netReturnPct)}</Td>
                  <Td>{y.candidate.trades}</Td>
                  <Td>{pct(y.candidate.vsSpyPct)}</Td>
                  <Td>{pct(y.candidate.netReturnPct)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
    </>
  );
}

function PartTable({ title, part }: { title: string; part: WhatIfPart }) {
  const row = (label: string, f: WhatIfFigures) => (
    <tr>
      <Td>{label}</Td>
      <Td>{f.trades}</Td>
      <Td>{pct(f.averageReturnPct)}</Td>
      <Td>{pct(f.vsSpyPct)}</Td>
      <Td>{t(f.vsSpyT)}</Td>
      <Td>{pct(f.netReturnPct)}</Td>
      <Td>{f.maxDrawdownPct === null ? '—' : formatPct(f.maxDrawdownPct)}</Td>
    </tr>
  );
  const d = part.difference;
  return (
    <div className="overflow-x-auto">
      <p className="mb-1 font-medium">{title}</p>
      <Table label={title}>
        <thead>
          <tr>
            <Th>Version</Th>
            <Th>Trades</Th>
            <Th>Average</Th>
            <Th>vs SPY a trade</Th>
            <Th>t</Th>
            <Th>Net return</Th>
            <Th>Worst drawdown</Th>
          </tr>
        </thead>
        <tbody>
          {row('Current', part.base)}
          {row('Copy', part.candidate)}
          <tr>
            <Td>Copy less current</Td>
            <Td>{d.months} months</Td>
            <Td />
            <Td>{pct(d.differencePct)}</Td>
            <Td>{t(d.t)}</Td>
            <Td />
            <Td />
          </tr>
        </tbody>
      </Table>
    </div>
  );
}
