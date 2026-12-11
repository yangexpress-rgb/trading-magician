'use client';

import { Button, cx, SelectField, Table, Td, Th } from '@tm/ui';
import { useId, useState } from 'react';
import { Signed } from '@/components/signed';
import { formatDay, formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import {
  CLOSE_LABELS,
  filterSortCycles,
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

export function ledgerSummaryLine(ledger: ProcessLedger): string {
  const s = ledger.summary;
  return [
    `${s.cycles} ${s.cycles === 1 ? 'cycle' : 'cycles'}: ${s.closed} closed${s.open > 0 ? `, ${s.open} open` : ''}`,
    `${s.won} won, ${s.lost} lost`,
    `closed net ${formatSignedMoney(s.closedNet)}`,
    ...(s.open > 0 ? [`open P/L ${s.openPnl === null ? '—' : formatSignedMoney(s.openPnl)}`] : []),
    `run net ${formatSignedMoney(s.runNet)}`,
  ].join(' · ');
}

export function ProcessCyclesLedger({
  ledger,
  versionNo,
}: {
  ledger: ProcessLedger;
  versionNo: number;
}) {
  const id = useId();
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
              <CycleRow key={r.cycle.cycle} c={r.cycle} />
            ),
          )}
        </tbody>
      </Table>
    </div>
  );
}

function CycleRow({ c }: { c: ProcessCycle }) {
  const open = c.status === 'open';
  const figure = open ? c.openPnl : c.net;
  return (
    <tr
      id={cycleAnchor(c.cycle)}
      className={cx('scroll-mt-24 target:bg-info-soft', open && 'bg-warn-soft/30')}
    >
      <Td className="whitespace-nowrap font-semibold">
        Cycle {c.cycle}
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
