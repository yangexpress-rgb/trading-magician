'use client';

import type { ProcessRunReport } from '@tm/backtest';
import { useMemo } from 'react';
import { dayColumn, moneyColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import type { ListColumn } from '@/lib/list-table';
import {
  CLOSE_LABELS,
  closeKind,
  type ProcessCycle,
  type ProcessLedger,
} from '@/lib/process-cycles';

/**
 * An options process's back test (ADR 0132, N448): what each unit ended on,
 * every move in the run view's words, every contract a block opened, and the
 * shares assignments and Asset blocks moved.
 */

const SHARE_KIND_WORDS: Record<ProcessRunReport['shareTrades'][number]['kind'], string> = {
  assigned: 'Put assigned',
  called_away: 'Called away',
  asset_buy: 'Bought',
  asset_sell: 'Sold',
};

export function processSummary(report: ProcessRunReport): string {
  const name = (id: string) => report.blocks.find((b) => b.id === id)?.name ?? 'a removed block';
  const where =
    report.units === 1
      ? `The run ${report.finalTracks[0]?.ended ? 'ended at' : 'finished on'} ${name(report.finalTracks[0]?.blockId ?? '')}`
      : report.finalTracks
          .map((t) => `unit ${t.unit} ${t.ended ? 'ended at' : 'on'} ${name(t.blockId)}`)
          .join('; ')
          .replace(/^./, (c) => c.toUpperCase());
  const held = [
    report.sharesHeld > 0 ? `${report.sharesHeld} shares held` : '',
    report.contractsHeld > 0
      ? `${report.contractsHeld} contract position${report.contractsHeld === 1 ? '' : 's'} still open`
      : '',
  ].filter(Boolean);
  const lapsed =
    report.lapsedOrders > 0
      ? ` ${report.lapsedOrders} order${report.lapsedOrders === 1 ? '' : 's'} lapsed waiting for a contract to trade.`
      : '';
  return `${where}${held.length ? `, with ${held.join(' and ')}` : ''}.${lapsed}`;
}

type Move = ProcessRunReport['moves'][number] & {
  i: number;
  /** The cycle that closed that day and how, in the §4.4 words (P2, N704). */
  cycle: number | null;
  reason: string | null;
};
type Sale = ProcessRunReport['sales'][number] & {
  i: number;
  /** The cycle it belongs to and how that cycle closed, in the §4.4 words (N702). */
  cycle: number | null;
  ended: string | null;
  endedWords: string | null;
};
type ShareTrade = ProcessRunReport['shareTrades'][number] & { i: number };

function moveColumnsFor(units: number): ListColumn<Move>[] {
  return [
    dayColumn<Move>('day', 'Day', (m) => m.on),
    ...(units > 1 ? [numberColumn<Move>('unit', 'Unit', (m) => m.unit)] : []),
    numberColumn<Move>('cycle', 'Cycle', (m) => m.cycle),
    textColumn<Move>('reason', 'How the cycle ended', (m) => m.reason),
    textColumn<Move>('move', 'Move', (m) => m.text, { cellClassName: 'text-prose' }),
  ];
}

function saleColumnsFor(blocks: number): ListColumn<Sale>[] {
  return [
    numberColumn<Sale>('cycle', 'Cycle', (x) => x.cycle),
    ...(blocks > 1 ? [textColumn<Sale>('block', 'Block', (x) => x.block)] : []),
    textColumn<Sale>('contract', 'Contract', (x) => x.words, {
      cellClassName: 'whitespace-nowrap',
    }),
    textColumn<Sale>('side', 'Side', (x) => (x.side === 'sold' ? 'Sold' : 'Bought')),
    numberColumn<Sale>('contracts', 'Contracts', (x) => x.contracts),
    dayColumn<Sale>('opened', 'Opened', (x) => x.openedOn),
    moneyColumn<Sale>('openPrice', 'Opening price ($)', (x) => x.openPrice, {
      cell: (x) => fullPrice(x.openPrice),
    }),
    dayColumn<Sale>('closed', 'Closed', (x) => x.closedOn, {
      blankLabel: 'Still held',
      cell: (x) => x.closedOn ?? 'Still held',
    }),
    moneyColumn<Sale>('closePrice', 'Close price ($)', (x) => x.closePrice, {
      cell: (x) => fullPrice(x.closePrice),
    }),
    textColumn<Sale>('ended', 'How it ended', (x) => x.ended, {
      cell: (x) => (
        <>
          {x.ended ?? '—'}
          {x.endedWords && <span className="block text-xs text-ink-muted">{x.endedWords}</span>}
        </>
      ),
    }),
    moneyColumn<Sale>('result', 'Result ($)', (x) => x.result, { pnl: true }),
  ];
}

/** Detail tables show prices at full precision, as stored (§4.5, N704): $3.3497, $27.006. */
const fullPrice = (v: string | null) =>
  v === null || v === ''
    ? '—'
    : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const SHARE_TRADE_COLUMNS: ListColumn<ShareTrade>[] = [
  dayColumn<ShareTrade>('day', 'Day', (t) => t.on),
  textColumn<ShareTrade>('block', 'Block', (t) => t.block ?? null),
  textColumn<ShareTrade>('what', 'What', (t) => SHARE_KIND_WORDS[t.kind]),
  numberColumn<ShareTrade>('shares', 'Shares', (t) => t.shares, {
    cell: (t) => (t.shares > 0 ? `+${t.shares}` : t.shares),
  }),
  moneyColumn<ShareTrade>('price', 'Price ($)', (t) => t.price),
  moneyColumn<ShareTrade>('result', 'Result ($)', (t) => t.result, { pnl: true }),
];

/** Each list keeps its own saved layouts (list layouts rollout, N598). */
export function ProcessBacktestReport({
  report,
  ledger = null,
}: {
  report: ProcessRunReport;
  ledger?: ProcessLedger | null;
}) {
  const moveColumns = useMemo(() => moveColumnsFor(report.units), [report.units]);
  const saleColumns = useMemo(() => saleColumnsFor(report.blocks.length), [report.blocks.length]);
  const moves = useMemo(() => {
    const closedOn = new Map<string, ProcessCycle>();
    for (const c of ledger?.cycles ?? []) if (c.closedOn) closedOn.set(c.closedOn, c);
    return report.moves.map((m, i): Move => {
      const c = closedOn.get(m.on);
      return { ...m, i, cycle: c?.cycle ?? null, reason: c ? CLOSE_LABELS[c.kind] : null };
    });
  }, [report.moves, ledger]);
  const sales = useMemo(() => {
    const legs = new Map(
      (ledger?.cycles ?? []).flatMap((c) =>
        c.legs.map((l) => [`${l.symbol}|${l.openedOn}`, { c, l }] as const),
      ),
    );
    return report.sales.map((x, i): Sale => {
      const hit = legs.get(`${x.symbol}|${x.openedOn}`);
      // One label per event, the cycle's, in every table (§4.4).
      const kind = hit ? hit.c.kind : closeKind(x);
      return {
        ...x,
        i,
        cycle: hit?.c.cycle ?? null,
        ended: kind === 'open' ? null : CLOSE_LABELS[kind],
        endedWords: hit ? hit.l.closeWords : (x.closeWhy ?? null),
      };
    });
  }, [report.sales, ledger]);
  const shareTrades = useMemo(
    () => report.shareTrades.map((t, i) => ({ ...t, i })),
    [report.shareTrades],
  );
  return (
    <div className="space-y-6">
      <p className="text-sm text-content">{processSummary(report)}</p>

      <section aria-labelledby="pbt-moves" className="space-y-2">
        <h4 id="pbt-moves" className="text-sm font-semibold">
          Moves
        </h4>
        {report.moves.length === 0 ? (
          <p className="text-sm text-ink-muted">No unit moved between blocks in this run.</p>
        ) : (
          <LayoutList
            listId="backtest.process-moves"
            label="Moves"
            columns={moveColumns}
            rows={moves}
            rowKey={(m) => String(m.i)}
          />
        )}
      </section>

      <section aria-labelledby="pbt-sales" className="space-y-2">
        <h4 id="pbt-sales" className="text-sm font-semibold">
          Sales
        </h4>
        {report.sales.length === 0 ? (
          <p className="text-sm text-ink-muted">No contract was opened in this run.</p>
        ) : (
          <LayoutList
            listId="backtest.process-sales"
            label="Sales"
            columns={saleColumns}
            rows={sales}
            rowKey={(x) => String(x.i)}
          />
        )}
      </section>

      {report.shareTrades.length > 0 && (
        <section aria-labelledby="pbt-shares" className="space-y-2">
          <h4 id="pbt-shares" className="text-sm font-semibold">
            Share trades
          </h4>
          <LayoutList
            listId="backtest.process-share-trades"
            label="Share trades"
            columns={SHARE_TRADE_COLUMNS}
            rows={shareTrades}
            rowKey={(t) => String(t.i)}
          />
        </section>
      )}

      {report.decisions.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm font-semibold">
            Decisions that left something undone ({report.decisions.length})
          </summary>
          <ul className="mt-2 space-y-1 text-sm">
            {report.decisions.map((d) => (
              <li key={d.on}>
                <span className="font-medium">{d.on}:</span> {d.why.join('. ')}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
