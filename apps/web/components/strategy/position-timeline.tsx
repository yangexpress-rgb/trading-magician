'use client';

import type {
  EndBook,
  EquityPoint,
  ProcessTimelineHolding,
  ProcessTimelineRow,
} from '@tm/backtest';
import { Button, Table, Td, Th } from '@tm/ui';
import { Fragment, useCallback, useEffect, useState } from 'react';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatDay, formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import { markRows, type MarkedHolding, type MarkedRow } from '@/lib/position-marks';

/**
 * The back test's position timeline (ADR 0133, N451, N452): one row per
 * transaction with the book right after it. The default view is one plain
 * table; a row opens to every holding, the reserved cash and the exposure.
 * A process run carries its rows on the result; a rules or state-machine
 * run's rows are stored in pages and fetched as the reader asks for more.
 */

const PAGE = 50;

/** "100 SPY shares", "short 1 SPY 771 call, expiring Fri Nov 30". */
function holdingWords(h: ProcessTimelineHolding): string {
  if (h.label.endsWith(' shares')) return `${h.qty} ${h.label}`;
  return `${h.qty < 0 ? 'short' : 'long'} ${Math.abs(h.qty)} ${h.label}`;
}

export function positionWords(holdings: readonly ProcessTimelineHolding[]): string {
  if (holdings.length === 0) return 'Flat';
  const text = holdings.map(holdingWords).join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function PositionTimeline({ rows }: { rows: readonly ProcessTimelineRow[] }) {
  const [shown, setShown] = useState(PAGE);
  return (
    <TimelineTable
      rows={rows.slice(0, shown)}
      left={rows.length - Math.min(shown, rows.length)}
      onMore={() => setShown((n) => n + PAGE)}
    />
  );
}

/** A rules or state-machine run's timeline, read a page at a time (N452). */
export function StoredPositionTimeline({
  runId,
  total,
  equity,
  end,
}: {
  runId: string;
  total: number;
  /** The run's equity curve: older runs' rows are valued at their date's close from it (N460). */
  equity?: readonly EquityPoint[] | undefined;
  /** The book at the end of the test (N460), from the last row once it is loaded. */
  end?: ((lastRow: ProcessTimelineRow | undefined) => EndBook | null) | undefined;
}) {
  const [rows, setRows] = useState<ProcessTimelineRow[]>([]);
  const [next, setNext] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    (page: number) => {
      setLoading(true);
      setFailed(false);
      apiClient.backtests.positions(runId, page).then(
        (p) => {
          setRows((r) => (page === 0 ? p.rows : [...r, ...p.rows]));
          setNext(page + 1);
          setLoading(false);
        },
        () => {
          setFailed(true);
          setLoading(false);
        },
      );
    },
    [runId],
  );
  useEffect(() => {
    setRows([]);
    setNext(0);
    if (total > 0) load(0);
  }, [load, total]);
  if (total > 0 && next === 0)
    return (
      <p className="text-sm text-ink-muted">
        {failed ? 'The positions could not be loaded.' : 'Loading the positions…'}
      </p>
    );
  return (
    <TimelineTable
      rows={rows}
      left={Math.max(0, total - rows.length)}
      loading={loading}
      onMore={() => load(next)}
      end={end}
      equity={equity ?? []}
      note="Each row is valued at its date's close, the price the equity curve uses for that date; a mark from another close says which. The end-of-test row values the book at the last close of the test."
    />
  );
}

function TimelineTable({
  rows,
  left,
  loading = false,
  onMore,
  end,
  equity,
  note = "Values are at that day's close.",
}: {
  /** A rules or state-machine run's equity curve (N460); none for a process run. */
  equity?: readonly EquityPoint[];
  rows: readonly ProcessTimelineRow[];
  left: number;
  loading?: boolean;
  onMore: () => void;
  note?: string;
  end?: ((lastRow: ProcessTimelineRow | undefined) => EndBook | null) | undefined;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [endOpen, setEndOpen] = useState(false);
  // The end of the test (N460): shown once every fill's row is.
  const endBook = left === 0 && end ? end(rows.at(-1)) : null;
  // Each row at its date's close, as the equity curve values that date (N460).
  const marked = markRows(rows, equity, left === 0);
  if (rows.length === 0)
    return <p className="text-sm text-ink-muted">Nothing was bought or sold in this run.</p>;
  return (
    <div className="space-y-2">
      <Table label="Positions" sortable={false}>
        <thead>
          <tr>
            <Th>Date</Th>
            <Th>What happened</Th>
            <Th numeric>Cash after ($)</Th>
            <Th>Position after</Th>
            <Th numeric>Equity after ($)</Th>
          </tr>
        </thead>
        <tbody>
          {marked.map((r) => (
            <Fragment key={r.seq}>
              <tr>
                <Td className="whitespace-nowrap">
                  <button
                    type="button"
                    className="text-left underline-offset-2 hover:underline"
                    aria-expanded={open === r.seq}
                    aria-controls={`position-${r.seq}`}
                    onClick={() => setOpen(open === r.seq ? null : r.seq)}
                  >
                    <span aria-hidden="true">{open === r.seq ? '▾' : '▸'} </span>
                    {r.on}
                  </button>
                </Td>
                <Td className="text-prose">{r.text}</Td>
                <Td numeric>{formatMoney(r.after.cash)}</Td>
                <Td className="text-prose">{positionWords(r.after.holdings)}</Td>
                <Td numeric>{formatMoney(r.equityShown)}</Td>
              </tr>
              {open === r.seq && (
                <tr id={`position-${r.seq}`}>
                  <td colSpan={5} className="bg-surface-2 px-3 py-2">
                    <Snapshot row={r} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          {endBook && (
            <Fragment>
              <tr>
                <Td className="whitespace-nowrap">
                  <button
                    type="button"
                    className="text-left underline-offset-2 hover:underline"
                    aria-expanded={endOpen}
                    aria-controls="position-end"
                    onClick={() => setEndOpen(!endOpen)}
                  >
                    <span aria-hidden="true">{endOpen ? '▾' : '▸'} </span>
                    {endBook.on}
                  </button>
                </Td>
                <Td className="text-prose">
                  End of test ({formatDay(endBook.on)}): still held, valued at the last close
                </Td>
                <Td numeric>{formatMoney(endBook.after.cash)}</Td>
                <Td className="text-prose">{positionWords(endBook.after.holdings)}</Td>
                <Td numeric>{formatMoney(endBook.after.equity)}</Td>
              </tr>
              {endOpen && (
                <tr id="position-end">
                  <td colSpan={5} className="bg-surface-2 px-3 py-2">
                    <EndSnapshot book={endBook} />
                  </td>
                </tr>
              )}
            </Fragment>
          )}
        </tbody>
      </Table>
      {left > 0 && (
        <Button size="sm" variant="ghost" disabled={loading} onClick={onMore}>
          {loading ? 'Loading…' : `Show more (${left} more)`}
        </Button>
      )}
      <p className="text-xs text-ink-muted">{note}</p>
    </div>
  );
}

/** The book when the test ended (N460): each holding at its last close. */
function EndSnapshot({ book }: { book: EndBook }) {
  const a = book.after;
  const priced = a.holdings.every((h) => h.value !== '');
  return (
    <div className="space-y-2 text-sm">
      <p>
        Cash {formatMoney(a.cash)} plus the holdings at the last close of the test make the final
        equity of {formatMoney(a.equity)}. Gross exposure {formatMoney(a.exposure)}.
        {!priced && ' This run predates per-holding end marks: re-run it to see each one.'}
      </p>
      <HoldingsTable label="Holdings at the end of the test" holdings={asShown(a.holdings)} />
    </div>
  );
}

/** Plain holdings, shown at their own marks. */
const asShown = (holdings: readonly ProcessTimelineHolding[]): MarkedHolding[] =>
  holdings.map((h) => ({ ...h, shownMark: h.mark, shownValue: h.value }));

function HoldingsTable({ label, holdings }: { label: string; holdings: readonly MarkedHolding[] }) {
  if (holdings.length === 0) return null;
  return (
    <Table label={label} sortable={false}>
      <thead>
        <tr>
          <Th>Holding</Th>
          <Th numeric>Quantity</Th>
          <Th numeric>Cost ($)</Th>
          <Th numeric>Mark ($)</Th>
          <Th numeric>Value ($)</Th>
        </tr>
      </thead>
      <tbody>
        {holdings.map((h) => (
          <tr key={h.symbol + h.label}>
            <Td className="whitespace-nowrap">{h.label}</Td>
            <Td numeric>{h.qty}</Td>
            <Td numeric>{formatMoney(h.cost)}</Td>
            <Td numeric>
              {h.shownMark === null ? '—' : formatMoney(h.shownMark)}
              {h.markFrom && (
                <div className="text-xs text-ink-muted">
                  {h.markFrom === 'fill' ? 'close when filled' : `${formatDay(h.markFrom)} close`}
                </div>
              )}
            </Td>
            <Td numeric>
              {h.shownValue === '' ? (
                '—'
              ) : (
                <Signed value={h.shownValue}>{formatSignedMoney(h.shownValue)}</Signed>
              )}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Snapshot({ row }: { row: MarkedRow }) {
  const a = row.after;
  return (
    <div className="space-y-2 text-sm">
      <p>
        Cash {formatMoney(a.cash)}, of which {formatMoney(a.reserved)} is held against open sold
        positions, leaving {formatMoney(a.free)} free. Gross exposure{' '}
        {formatMoney(row.exposureShown)}
        {row.atDateClose ? ` at the ${formatDay(row.on)} close` : ''}. This transaction moved the
        cash by{' '}
        <Signed value={row.change.cashEffect}>{formatSignedMoney(row.change.cashEffect)}</Signed>
        {row.carry && (
          <>
            , after borrow fees since the previous transaction of{' '}
            <Signed value={row.carry}>{formatSignedMoney(row.carry)}</Signed>
          </>
        )}
        .
      </p>
      <HoldingsTable label={`Holdings after transaction ${row.seq}`} holdings={row.holdingsShown} />
    </div>
  );
}
