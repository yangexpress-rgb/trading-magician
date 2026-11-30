'use client';

import type { ProcessRunReport } from '@tm/backtest';
import { Table, Td, Th } from '@tm/ui';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';

/**
 * An options process's back test (ADR 0132, N448): what each unit ended on,
 * every move in the run view's words, every contract a block opened, and the
 * shares assignments and Asset blocks moved.
 */

const OUTCOME_WORDS: Record<NonNullable<ProcessRunReport['sales'][number]['outcome']>, string> = {
  expired: 'Expired',
  assigned: 'Assigned',
  closedEarly: 'Closed early',
  rolled: 'Rolled',
};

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

export function ProcessBacktestReport({ report }: { report: ProcessRunReport }) {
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
          <Table label="Moves">
            <thead>
              <tr>
                <Th>Day</Th>
                {report.units > 1 && <Th numeric>Unit</Th>}
                <Th>Move</Th>
              </tr>
            </thead>
            <tbody>
              {report.moves.map((m, i) => (
                <tr key={i}>
                  <Td>{m.on}</Td>
                  {report.units > 1 && <Td numeric>{m.unit}</Td>}
                  <Td className="text-prose">{m.text}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      <section aria-labelledby="pbt-sales" className="space-y-2">
        <h4 id="pbt-sales" className="text-sm font-semibold">
          Sales
        </h4>
        {report.sales.length === 0 ? (
          <p className="text-sm text-ink-muted">No contract was opened in this run.</p>
        ) : (
          <Table label="Sales">
            <thead>
              <tr>
                {report.blocks.length > 1 && <Th>Block</Th>}
                <Th>Contract</Th>
                <Th>Side</Th>
                <Th numeric>Contracts</Th>
                <Th>Opened</Th>
                <Th numeric>Open price ($)</Th>
                <Th>Closed</Th>
                <Th numeric>Close price ($)</Th>
                <Th>How it ended</Th>
                <Th numeric>Result ($)</Th>
              </tr>
            </thead>
            <tbody>
              {report.sales.map((s, i) => (
                <tr key={i}>
                  {report.blocks.length > 1 && <Td>{s.block}</Td>}
                  <Td className="whitespace-nowrap">{s.words}</Td>
                  <Td>{s.side === 'sold' ? 'Sold' : 'Bought'}</Td>
                  <Td numeric>{s.contracts}</Td>
                  <Td>{s.openedOn}</Td>
                  <Td numeric>{formatMoney(s.openPrice)}</Td>
                  <Td>{s.closedOn ?? 'Still held'}</Td>
                  <Td numeric>{s.closePrice === null ? '—' : formatMoney(s.closePrice)}</Td>
                  <Td>
                    {s.outcome ? OUTCOME_WORDS[s.outcome] : '—'}
                    {s.closeWhy && s.closeWhy !== OUTCOME_WORDS[s.outcome ?? 'expired'] && (
                      <span className="block text-xs text-ink-muted">{s.closeWhy}</span>
                    )}
                  </Td>
                  <Td numeric>
                    {s.result === null ? (
                      '—'
                    ) : (
                      <Signed value={s.result}>{formatSignedMoney(s.result)}</Signed>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      {report.shareTrades.length > 0 && (
        <section aria-labelledby="pbt-shares" className="space-y-2">
          <h4 id="pbt-shares" className="text-sm font-semibold">
            Share trades
          </h4>
          <Table label="Share trades">
            <thead>
              <tr>
                <Th>Day</Th>
                <Th>Block</Th>
                <Th>What</Th>
                <Th numeric>Shares</Th>
                <Th numeric>Price ($)</Th>
                <Th numeric>Result ($)</Th>
              </tr>
            </thead>
            <tbody>
              {report.shareTrades.map((t, i) => (
                <tr key={i}>
                  <Td>{t.on}</Td>
                  <Td>{t.block ?? '—'}</Td>
                  <Td>{SHARE_KIND_WORDS[t.kind]}</Td>
                  <Td numeric>{t.shares > 0 ? `+${t.shares}` : t.shares}</Td>
                  <Td numeric>{formatMoney(t.price)}</Td>
                  <Td numeric>
                    {t.result === null ? (
                      '—'
                    ) : (
                      <Signed value={t.result}>{formatSignedMoney(t.result)}</Signed>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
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
