'use client';

import { Button, cx, SelectField, Table, Td, Th } from '@tm/ui';
import type { ProcessRunReport } from '@tm/backtest';
import { processBlocks, type StrategyDefinition } from '@tm/domain';
import { Fragment, useEffect, useId, useMemo, useState } from 'react';
import { ProcessCycleStory } from '@/components/strategy/process-cycle-story';
import { Signed } from '@/components/signed';
import { formatDay, formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { apiClient } from '@/lib/api-client';
import { cycleStory, type CycleStory } from '@/lib/process-cycle-story';
import {
  CLOSE_LABELS,
  filterSortCycles,
  ledgerSummaryLine,
  ledgerRows,
  processCyclesCsv,
  skipWords,
  structureWords,
  type LedgerFilter,
  type LedgerSort,
  type ProcessCycle,
  type ProcessLedger,
} from '@/lib/process-cycles';

/**
 * The Cycles ledger of an options process back test (brief v0.1 §4.2, N702):
 * one row per cycle, the still-open cycle on top, skipped entries in their
 * place as stretches. Figures come from the run's stored result.
 */

/** The anchor a cycle row has, for the summary's best/worst links. */
export const cycleAnchor = (n: number) => `process-cycle-${n}`;

const perShare = (n: number, credit: boolean) =>
  `${formatMoney(Math.abs(n))} ${n === 0 ? '' : n > 0 === credit ? 'credit' : 'debit'}`.trim();

export function ProcessCyclesLedger({
  ledger,
  versionNo,
  story,
}: {
  ledger: ProcessLedger;
  versionNo: number;
  /** A cycle's story (P2, N704), shown when its row is expanded. */
  story?: ((c: ProcessCycle) => CycleStory) | undefined;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const toggle = (n: number) =>
    setExpanded((was) => {
      const next = new Set(was);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  // The best and worst tiles link to a cycle's row: it opens its story too.
  useEffect(() => {
    const open = () => {
      const m = /^#process-cycle-(\d+)$/.exec(window.location.hash);
      if (m) setExpanded((was) => new Set([...was, Number(m[1])]));
    };
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, []);
  const [filter, setFilter] = useState<LedgerFilter>('all');
  const [sort, setSort] = useState<LedgerSort>('cycle');
  const s = ledger.summary;

  if (ledger.cycles.length === 0 && ledger.skips.length === 0)
    return <p className="text-sm text-ink-muted">No contract was opened in this run.</p>;

  // Skipped stretches sit in date order, so they show with every cycle, by cycle number.
  const chronological = filter === 'all' && sort === 'cycle';
  const cycles = filterSortCycles(ledger.cycles, filter, sort);
  const rows = chronological
    ? [
        ...cycles
          .filter((c) => c.status === 'open')
          .map((c) => ({ type: 'cycle' as const, cycle: c })),
        ...ledgerRows(ledger).filter((r) => r.type === 'skip' || r.cycle.status !== 'open'),
      ]
    : cycles.map((c) => ({ type: 'cycle' as const, cycle: c }));

  const download = () => {
    const blob = new Blob([processCyclesCsv(ledger)], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cycles-and-legs-v${versionNo}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const chip = (value: LedgerFilter, label: string, n: number) => (
    <Button
      key={value}
      size="sm"
      variant={filter === value ? 'primary' : 'secondary'}
      aria-pressed={filter === value}
      onClick={() => setFilter(value)}
    >
      {label} {n}
    </Button>
  );

  const skipDays = ledger.skips.reduce((n, x) => n + x.days.length, 0);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-sm text-content" data-testid="process-ledger-summary">
          {ledgerSummaryLine(ledger)}
        </p>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={download}>
          Download cycles and legs (CSV)
        </Button>
      </div>
      {Math.abs(s.roundingGap) >= 0.01 && (
        <p className="text-xs text-ink-muted">
          Credit collected {formatMoney(s.creditCollected)} − paid to close{' '}
          {formatMoney(s.paidToClose)} = {formatSignedMoney(s.creditCollected - s.paidToClose)}. The
          closed net is {formatSignedMoney(s.closedNet)}: each fill&apos;s cash is rounded to the
          cent on its own, while cycle nets come from the run&apos;s running cash, rounded once, so
          they add up to the run exactly. The {formatMoney(Math.abs(s.roundingGap))} is that
          rounding.
        </p>
      )}
      <p className="text-xs text-ink-muted">
        Return is the cycle&apos;s net (open P/L while open) on the reserve the book held against
        the set at entry. Days are calendar days.
        {skipDays > 0 &&
          ` Entries skipped on ${skipDays} ${skipDays === 1 ? 'session' : 'sessions'} show in their place, grouped into stretches.`}
      </p>

      <div className="flex flex-wrap items-end gap-3">
        <div role="group" aria-label="Show cycles" className="flex flex-wrap gap-2">
          {chip('all', 'All', s.cycles)}
          {chip('won', 'Won', s.won)}
          {chip('lost', 'Lost', s.lost)}
          {s.open > 0 && chip('open', 'Open', s.open)}
        </div>
        <SelectField
          name={`${id}-sort`}
          label="Sort"
          value={sort}
          onChange={(e) => setSort(e.target.value as LedgerSort)}
        >
          <option value="cycle">Cycle number</option>
          <option value="net">Net P/L, biggest loss first</option>
          <option value="return">Return, worst first</option>
          <option value="held">Days held, longest first</option>
        </SelectField>
      </div>

      <Table label="Options cycles" sortable={false}>
        <thead>
          <tr>
            <Th>Cycle</Th>
            <Th>Structure</Th>
            <Th>Entry and exit</Th>
            <Th numeric>Held days</Th>
            <Th numeric>Credit ($)</Th>
            <Th>Exit reason</Th>
            <Th numeric>Net P/L ($)</Th>
            <Th numeric>Return</Th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <Td className="text-ink-muted">No cycles match.</Td>
            </tr>
          )}
          {rows.map((r) =>
            r.type === 'skip' ? (
              <tr key={`skip-${r.skip.from}`} className="bg-surface-2/40">
                <Td className="text-ink-muted whitespace-nowrap">Skipped</Td>
                <Td className="text-ink-muted" />
                <Td className="whitespace-nowrap">
                  {r.skip.from === r.skip.to
                    ? formatDay(r.skip.from)
                    : `${formatDay(r.skip.from)} – ${formatDay(r.skip.to)}`}
                </Td>
                <Td numeric className="text-ink-muted">
                  {r.skip.days.length > 1 ? `${r.skip.days.length} sessions` : ''}
                </Td>
                <Td className="text-ink-muted" />
                <Td>
                  {r.skip.days.length === 1 ? (
                    <span>Entry skipped — {skipWords(r.skip)}</span>
                  ) : (
                    <details>
                      <summary className="cursor-pointer">
                        Entry skipped on {r.skip.days.length} sessions — first: {skipWords(r.skip)}
                      </summary>
                      <ul className="mt-1 space-y-0.5 text-xs text-ink-muted">
                        {r.skip.days.map((d) => (
                          <li key={d.on}>
                            {formatDay(d.on)}: {d.why}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </Td>
                <Td />
                <Td />
              </tr>
            ) : (
              <Fragment key={r.cycle.cycle}>
                <CycleRow
                  c={r.cycle}
                  expanded={expanded.has(r.cycle.cycle)}
                  onToggle={story ? () => toggle(r.cycle.cycle) : undefined}
                />
                {story && expanded.has(r.cycle.cycle) && (
                  <tr id={`${cycleAnchor(r.cycle.cycle)}-story`}>
                    <td colSpan={8} className="bg-surface-2/30 px-3 py-3">
                      <ProcessCycleStory story={story(r.cycle)} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ),
          )}
        </tbody>
      </Table>
    </div>
  );
}

function CycleRow({
  c,
  expanded,
  onToggle,
}: {
  c: ProcessCycle;
  expanded: boolean;
  onToggle?: (() => void) | undefined;
}) {
  const open = c.status === 'open';
  const figure = open ? c.openPnl : c.net;
  return (
    <tr
      id={cycleAnchor(c.cycle)}
      className={cx('scroll-mt-24 target:bg-info-soft', open && 'bg-warn-soft/30')}
    >
      <Td className="whitespace-nowrap font-semibold">
        {onToggle ? (
          <button
            type="button"
            className="font-semibold underline-offset-2 hover:underline"
            aria-expanded={expanded}
            aria-controls={`${cycleAnchor(c.cycle)}-story`}
            onClick={onToggle}
          >
            <span aria-hidden="true">{expanded ? '▾' : '▸'}</span> Cycle {c.cycle}
          </button>
        ) : (
          <>Cycle {c.cycle}</>
        )}
        {open && <div className="text-xs font-normal text-ink-muted">Open</div>}
      </Td>
      <Td className="whitespace-nowrap">{structureWords(c)}</Td>
      <Td className="whitespace-nowrap">
        <div>
          {formatDay(c.filledOn)} · {perShare(c.entryPerShare, true)}
        </div>
        {c.closedOn && c.exitPerShare !== null ? (
          <div>
            {formatDay(c.closedOn)} · {perShare(c.exitPerShare, false)}
          </div>
        ) : (
          open &&
          c.markValue !== null && (
            <div className="text-ink-muted">
              Worth {formatMoney(Math.abs(c.markValue))} at the last close (open)
            </div>
          )
        )}
      </Td>
      <Td numeric>{c.heldDays}</Td>
      <Td numeric>{formatMoney(c.credit).replace('$', '')}</Td>
      <Td>{CLOSE_LABELS[c.kind]}</Td>
      <Td numeric sortValue={figure ?? undefined}>
        {figure === null ? (
          '—'
        ) : (
          <Signed value={figure}>
            {formatSignedMoney(figure).replace('$', '')}
            {open && ' open'}
          </Signed>
        )}
      </Td>
      <Td numeric>
        {c.returnPct === null ? (
          '—'
        ) : (
          <Signed value={c.returnPct}>
            {formatPct(c.returnPct, true)}
            {open && ' open'}
          </Signed>
        )}
      </Td>
    </tr>
  );
}

/**
 * The ledger with each cycle's story (P2, N704). The story's exit rules are the
 * run's own version's, read once; until they load, or if they can't be read,
 * the Held beat says so instead of guessing from the current draft.
 */
export function ProcessCyclesSection({
  ledger,
  report,
  strategyId,
  versionNo,
}: {
  ledger: ProcessLedger;
  report: ProcessRunReport;
  strategyId: string;
  versionNo: number;
}) {
  const [definition, setDefinition] = useState<{
    key: string;
    def: StrategyDefinition | null;
  } | null>(null);
  const key = `${strategyId}|${versionNo}`;
  useEffect(() => {
    let cancelled = false;
    apiClient.strategies.getVersion(strategyId, versionNo).then(
      (v) => !cancelled && setDefinition({ key, def: v.definition }),
      () => !cancelled && setDefinition({ key, def: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [key, strategyId, versionNo]);
  const def = definition?.key === key ? definition.def : null;
  const story = useMemo(() => {
    const blocks = def?.process ? processBlocks(def) : [];
    const blockFor = (c: ProcessCycle) => {
      const id =
        report.readings?.entries.find((e) => e.cycle === c.cycle)?.blockId ??
        report.blocks.find((b) => b.name === c.block)?.id;
      return blocks.find((b) => b.block.id === id);
    };
    const index = new Map(ledger.cycles.map((c, i) => [c.cycle, i]));
    return (c: ProcessCycle) => {
      const b = blockFor(c);
      const i = index.get(c.cycle) ?? 0;
      return cycleStory({
        cycle: c,
        previous: i > 0 ? (ledger.cycles[i - 1] ?? null) : null,
        skips: ledger.skips,
        report,
        exits: b ? (b.block.exits ?? []).filter((e) => e.kind !== 'optionRoll') : null,
        ivGate: Boolean(b?.block.ivGate),
      });
    };
  }, [def, ledger, report]);
  return <ProcessCyclesLedger ledger={ledger} versionNo={versionNo} story={story} />;
}
