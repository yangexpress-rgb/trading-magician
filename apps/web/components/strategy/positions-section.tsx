import type { RunPositions } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { CollapsibleSection } from '@/components/strategy/page-sections';
import { formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { coveringText, formatQuantity } from '@/lib/holdings-text';

export interface PositionsRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  status: 'running' | 'paused';
  positions: RunPositions;
}

/**
 * What each started run holds (Wheel brief v0.5 §11, N409 to N411, ADR 0126), always
 * on the strategy page, for every strategy type: one row per holding with its average
 * cost from the run's own fills, the latest mark, market value, unrealized P/L and its
 * share of the run's equity; then cash and total equity. Marks are the ones Performance
 * uses, so the total less the starting capital is the run's P/L there (O278). A holding
 * with no price is flagged and left out of the total, never counted as zero.
 */
export function PositionsSection({
  runs,
  prefs,
  title = 'Positions',
  fixed = false,
}: {
  runs: readonly PositionsRun[];
  prefs: DisplayPreferences;
  title?: string;
  /** Always open (the strategy's execution page, N615). */
  fixed?: boolean;
}) {
  if (runs.length === 0) return null;
  return (
    <CollapsibleSection id="positions" title={title} className="mb-6" fixed={fixed}>
      {runs.map((r) => (
        <RunPositionsCard key={r.runtimeId} run={r} prefs={prefs} several={runs.length > 1} />
      ))}
    </CollapsibleSection>
  );
}

function RunPositionsCard({
  run,
  prefs,
  several,
}: {
  run: PositionsRun;
  prefs: DisplayPreferences;
  several: boolean;
}) {
  const p = run.positions;
  const label = several ? `Positions on ${run.accountName}` : 'Positions';
  return (
    <Card className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="flex flex-wrap items-center gap-2">
          <AccountLabel name={run.accountName} mode={run.accountMode} />
          {run.status === 'paused' && <Badge tone="warn">Paused</Badge>}
          <span className="text-ink-muted">{formatMoney(p.startingCapital)} starting capital</span>
        </span>
        <span className="text-xs text-ink-muted">
          {p.asOf
            ? `Prices as of ${formatDateTime(p.asOf, prefs)}`
            : 'No valuation yet: prices appear after the next one'}
        </span>
      </div>
      <Table label={label} sortable={false} phoneStack>
        <thead>
          <tr>
            <Th>Holding</Th>
            <Th numeric>Quantity</Th>
            <Th numeric>Average cost ($)</Th>
            <Th numeric>Price ($)</Th>
            <Th numeric>Market value ($)</Th>
            <Th numeric>Unrealized P/L</Th>
            <Th numeric>% of equity</Th>
          </tr>
        </thead>
        <tbody>
          {p.lines.length === 0 && (
            <tr>
              <Td className="text-ink-muted">Holds nothing: all cash</Td>
              <Td numeric />
              <Td numeric />
              <Td numeric />
              <Td numeric />
              <Td numeric />
              <Td numeric />
            </tr>
          )}
          {p.lines.map((l) => {
            const covering = coveringText(l.coveringCalls);
            return (
              <tr key={l.instrumentId}>
                <Td>
                  <span className="font-medium">{l.words}</span>
                  {covering && (
                    <Badge tone="info" icon={false} className="ml-2">
                      {covering}
                    </Badge>
                  )}
                  {l.unmarked && (
                    <Badge tone="warn" className="ml-2">
                      No current price
                    </Badge>
                  )}
                  {l.markStale && !l.unmarked && (
                    <span className="ml-2 text-xs text-ink-muted">
                      ({l.option ? 'quote' : 'price'} from{' '}
                      {l.markAt ? formatDateTime(l.markAt, prefs) : 'earlier'}
                      {l.option ? ', older than 60 seconds' : ''})
                    </span>
                  )}
                  {/* N786 (spec Dec 18 P2-7): an option's mark is the bid/ask mid at its quote's time. */}
                  {l.option && !l.unmarked && !l.brokerPriced && !l.markStale && l.markAt && (
                    <span className="ml-2 text-xs text-ink-muted" data-testid="option-mark-time">
                      (bid/ask mid, quoted {formatDateTime(l.markAt, prefs)})
                    </span>
                  )}
                  {l.brokerPriced && !l.markStale && l.markAt && (
                    <span className="ml-2 text-xs text-ink-muted">
                      (broker&apos;s price, {formatDateTime(l.markAt, prefs)})
                    </span>
                  )}
                </Td>
                <Td numeric>{formatQuantity(l.quantity)}</Td>
                <Td numeric>{l.averageCost ? formatMoney(l.averageCost) : '—'}</Td>
                <Td numeric>{l.mark ? formatMoney(l.mark) : '—'}</Td>
                <Td numeric>
                  {l.marketValue ? (
                    <Signed value={l.marketValue}>{formatSignedMoney(l.marketValue)}</Signed>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td numeric>
                  {l.unrealized ? (
                    <>
                      <Signed value={l.unrealized}>{formatSignedMoney(l.unrealized)}</Signed>
                      <div className="text-xs">
                        <Signed value={l.unrealizedPct}>{formatPct(l.unrealizedPct, true)}</Signed>
                      </div>
                    </>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td numeric>{formatPct(l.pctOfEquity)}</Td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr>
            <Td className="font-medium">Cash</Td>
            <Td numeric />
            <Td numeric />
            <Td numeric />
            <Td numeric>{formatMoney(p.cash)}</Td>
            <Td numeric />
            <Td numeric />
          </tr>
          <tr>
            <Td className="font-semibold">Total equity</Td>
            <Td numeric />
            <Td numeric />
            <Td numeric />
            <Td numeric className="font-semibold">
              {formatMoney(p.equity)}
            </Td>
            <Td numeric>
              <Signed value={p.pnl}>{formatSignedMoney(p.pnl)}</Signed>
              <div className="text-xs text-ink-muted">since Start</div>
            </Td>
            <Td numeric />
          </tr>
        </tfoot>
      </Table>
      {p.unmarked > 0 && (
        <p className="text-xs text-ink-muted">
          {p.unmarked === 1 ? 'One holding has' : `${p.unmarked} holdings have`} no current price,
          so the total leaves {p.unmarked === 1 ? 'it' : 'them'} out rather than count{' '}
          {p.unmarked === 1 ? 'it' : 'them'} as worth nothing.
        </p>
      )}
    </Card>
  );
}
