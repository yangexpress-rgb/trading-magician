'use client';

import { BACKTEST_LOOKBACK_NAMES } from '@tm/backtest';
import type { BacktestRunSummaryDto } from '@tm/contracts';
import { Badge, Button, Table, Td, Th } from '@tm/ui';
import { useState } from 'react';
import { Signed } from '@/components/signed';
import { formatDay, formatPct, RUN_STATUS } from '@/lib/backtest-text';
import {
  heldFigures,
  massTestSets,
  setProgress,
  strategyFigures,
  summariseSeries,
  type MassTestSet,
  type PeriodFigures,
  type SeriesSummary,
} from '@/lib/mass-test';
import type { BacktestsState } from './backtest';

/**
 * Mass tests (N995, ADR 0257): each set of back tests one press queued, with every period's
 * figures beside SPY and QQQ held over the same days, and the set read together underneath.
 * Each run also stays in Back test history.
 */
export function MassTests({ state }: { state: BacktestsState }) {
  const sets = massTestSets(state.runs ?? []);
  if (sets.length === 0) return null;
  return (
    <section aria-labelledby="bt-mass-heading" className="mt-4" data-testid="bt-mass-tests">
      <h3 id="bt-mass-heading" className="mb-2 text-sm font-semibold">
        Mass tests
      </h3>
      <div className="space-y-2">
        {sets.map((set, i) => (
          <MassTestCard key={set.id} set={set} state={state} open={i === 0} />
        ))}
      </div>
    </section>
  );
}

function MassTestCard({
  set,
  state,
  open,
}: {
  set: MassTestSet;
  state: BacktestsState;
  open: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const { done, active } = setProgress(set);
  const latest = set.runs[0];
  const earliest = set.runs.at(-1);
  const rows = set.runs.map((r) => ({
    run: r,
    own: strategyFigures(r),
    spy: heldFigures(r, 'spy'),
    qqq: heldFigures(r, 'qqq'),
  }));
  const place = (r: BacktestRunSummaryDto) => r.massTest?.run ?? 0;
  const own = summariseSeries(rows.map((x) => ({ run: place(x.run), figures: x.own })));
  const spy = summariseSeries(rows.map((x) => ({ run: place(x.run), figures: x.spy })));
  const qqq = summariseSeries(rows.map((x) => ({ run: place(x.run), figures: x.qqq })));
  const periodOf = (run: number) => {
    const r = set.runs.find((x) => place(x) === run);
    return r ? `${formatDay(r.inputs.from)} to ${formatDay(r.inputs.to)}` : `run ${run}`;
  };

  return (
    <details open={open} className="rounded-md border border-line" data-testid="bt-mass-set">
      <summary className="cursor-pointer p-3 text-sm">
        <span className="font-medium">
          Mass test, {set.size} × {BACKTEST_LOOKBACK_NAMES[set.each]}
        </span>
        {latest && earliest && (
          <span className="text-content">
            {' '}
            · {formatDay(earliest.inputs.from)} to {formatDay(latest.inputs.to)} · version{' '}
            {latest.versionNo}
          </span>
        )}
        <span className="text-ink-muted">
          {' '}
          · started {new Date(set.createdAt).toLocaleString('en-US')} ·{' '}
          <span data-testid="bt-mass-progress">
            {done} of {set.runs.length} done
          </span>
        </span>
      </summary>
      <div className="border-t border-line p-3">
        {active > 0 && (
          <div className="mb-3">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await state.cancelMassTest(set.id);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Cancel set
            </Button>
          </div>
        )}
        <Table label="Mass test periods" sortable={false}>
          <thead>
            <tr>
              <Th>Period</Th>
              <Th>Status</Th>
              <Th numeric>Net return</Th>
              <Th numeric>Max drawdown</Th>
              <Th numeric>Cycles</Th>
              <Th numeric>Win rate</Th>
              <Th numeric>SPY held</Th>
              <Th numeric>QQQ held</Th>
              <Th>
                <span className="sr-only">Results</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ run, own: o, spy: s, qqq: q }) => (
              <tr key={run.id} aria-selected={state.selectedId === run.id}>
                <Td>
                  {formatDay(run.inputs.from)} to {formatDay(run.inputs.to)}
                </Td>
                <Td>
                  <Badge tone={RUN_STATUS[run.status].tone}>{RUN_STATUS[run.status].label}</Badge>
                </Td>
                <Td numeric>
                  <PctCell figures={o} />
                </Td>
                <Td numeric>{o ? formatPct(String(o.maxDrawdownPct)) : '—'}</Td>
                <Td numeric>{run.metrics ? run.metrics.cycles.toLocaleString('en-US') : '—'}</Td>
                <Td numeric>{run.metrics?.winRatePct ? formatPct(run.metrics.winRatePct) : '—'}</Td>
                <Td numeric>
                  <PctCell figures={s} />
                </Td>
                <Td numeric>
                  <PctCell figures={q} />
                </Td>
                <Td>
                  {run.status === 'completed' && (
                    <Button size="sm" variant="ghost" onClick={() => state.select(run.id)}>
                      Results
                    </Button>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
        <dl
          className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm"
          data-testid="bt-mass-summary"
        >
          <SummaryLine label="Strategy" summary={own} periodOf={periodOf} />
          <SummaryLine label="SPY held" summary={spy} periodOf={periodOf} />
          <SummaryLine label="QQQ held" summary={qqq} periodOf={periodOf} />
        </dl>
        {own && (spy === null || qqq === null) && (
          <p className="mt-1 text-xs text-ink-muted">
            SPY and QQQ held follow a few seconds after each run finishes.
          </p>
        )}
      </div>
    </details>
  );
}

function PctCell({ figures }: { figures: PeriodFigures | null }) {
  if (!figures) return <>—</>;
  return (
    <Signed value={figures.netReturnPct}>{formatPct(String(figures.netReturnPct), true)}</Signed>
  );
}

function SummaryLine({
  label,
  summary,
  periodOf,
}: {
  label: string;
  summary: SeriesSummary | null;
  periodOf: (run: number) => string;
}) {
  return (
    <>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="text-content">
        {summary ? (
          <>
            Positive in {summary.positive} of {summary.periods}{' '}
            {summary.periods === 1 ? 'period' : 'periods'} · average{' '}
            <Signed value={summary.averagePct}>{formatPct(summary.averagePct, true)}</Signed> ·
            median <Signed value={summary.medianPct}>{formatPct(summary.medianPct, true)}</Signed> ·
            worst <Signed value={summary.worstPct}>{formatPct(summary.worstPct, true)}</Signed> (
            {periodOf(summary.worstRun)}) · deepest drawdown {formatPct(summary.worstDrawdownPct)}
          </>
        ) : (
          '—'
        )}
      </dd>
    </>
  );
}
