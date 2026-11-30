'use client';

import type { ProcessTimelineHolding, ProcessTimelineRow } from '@tm/backtest';
import { Button, Table, Td, Th } from '@tm/ui';
import { Fragment, useState } from 'react';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';

/**
 * The back test's position timeline (ADR 0133, N451): one row per
 * transaction with the book right after it. The default view is one plain
 * table; a row opens to every holding, the reserved cash and the exposure.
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
  const [open, setOpen] = useState<number | null>(null);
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
          {rows.slice(0, shown).map((r) => (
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
                <Td numeric>{formatMoney(r.after.equity)}</Td>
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
        </tbody>
      </Table>
      {rows.length > shown && (
        <Button size="sm" variant="ghost" onClick={() => setShown((n) => n + PAGE)}>
          Show more ({rows.length - shown} more)
        </Button>
      )}
      <p className="text-xs text-ink-muted">Values are at that day&apos;s close.</p>
    </div>
  );
}

function Snapshot({ row }: { row: ProcessTimelineRow }) {
  const a = row.after;
  return (
    <div className="space-y-2 text-sm">
      <p>
        Cash {formatMoney(a.cash)}, of which {formatMoney(a.reserved)} is held against open sold
        positions, leaving {formatMoney(a.free)} free. Gross exposure {formatMoney(a.exposure)}.
        This transaction moved the cash by{' '}
        <Signed value={row.change.cashEffect}>{formatSignedMoney(row.change.cashEffect)}</Signed>.
      </p>
      {a.holdings.length > 0 && (
        <Table label={`Holdings after transaction ${row.seq}`} sortable={false}>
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
            {a.holdings.map((h) => (
              <tr key={h.symbol + h.label}>
                <Td className="whitespace-nowrap">{h.label}</Td>
                <Td numeric>{h.qty}</Td>
                <Td numeric>{formatMoney(h.cost)}</Td>
                <Td numeric>{formatMoney(h.mark)}</Td>
                <Td numeric>
                  <Signed value={h.value}>{formatSignedMoney(h.value)}</Signed>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  );
}
