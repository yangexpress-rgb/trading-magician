import type { RetainedRun } from '@tm/db';
import { formatDateTime, nyDate, type DisplayPreferences } from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import Link from 'next/link';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { executionPath } from '@/lib/execution-tabs';
import { closeAttemptText } from '@/lib/order-text';

/**
 * N725 (stopped-run holdings defect note v0.1, Dec 14 2026): a stopped run that
 * kept its holdings ("Close positions" unticked at Stop) shows them on the
 * strategy's execution page, plainly marked retained and unmanaged. They are
 * the run's own fills, priced as Execution › Positions prices them (N650), so
 * the two pages agree. Display only: nothing here changes a run.
 */
export function RetainedPositions({
  runs,
  strategyId,
  prefs,
  now = Date.now(),
}: {
  runs: readonly RetainedRun[];
  strategyId: string;
  prefs: DisplayPreferences;
  now?: number;
}) {
  if (runs.length === 0) return null;
  const today = nyDate(new Date(now));
  return (
    <section aria-labelledby="retained-heading" className="mb-6">
      <h2 id="retained-heading" className="section-title">
        Retained after Stop
      </h2>
      <div className="mt-2 space-y-3">
        {runs.map((r) => (
          <Card key={r.runtimeId} className="space-y-2 text-sm">
            <p className="flex flex-wrap items-center gap-2">
              <AccountLabel name={r.accountName} mode={r.accountMode} oneLine />
              <Badge tone="warn">Stopped — positions retained and unmanaged</Badge>
              {r.stoppedAt && (
                <span className="text-ink-muted">Stopped {formatDateTime(r.stoppedAt, prefs)}</span>
              )}
            </p>
            <p className="text-content">
              {Object.keys(r.closes).length > 0
                ? 'A close was asked for, but these positions are still open at the broker (see each line for how the close went).'
                : 'This run was stopped without closing its positions, so they are still open at the broker.'}{' '}
              No exit, roll, expiry or assignment handling will run for them. Close them yourself
              from{' '}
              <Link
                href={executionPath('positions', `?strategy=${strategyId}`)}
                className="underline"
              >
                Execution › Positions
              </Link>
              .
            </p>
            <Table label="Positions retained after Stop" sortable={false} phoneStack>
              <thead>
                <tr>
                  <Th>Contract / shares</Th>
                  <Th numeric>Quantity</Th>
                  <Th>Expiry</Th>
                  <Th numeric>Entry ($)</Th>
                  <Th numeric>Current mark ($)</Th>
                  <Th numeric>Market value ($)</Th>
                  <Th numeric>Open P/L</Th>
                </tr>
              </thead>
              <tbody>
                {r.positions.lines.map((l) => {
                  const short = Number(l.quantity) < 0;
                  const expiry = l.option?.expiry ?? null;
                  const expired = expiry !== null && expiry < today;
                  return (
                    <tr key={l.instrumentId}>
                      <Td>
                        <span className="font-medium">{l.words}</span>
                        <div className="text-xs text-ink-muted">{l.symbol}</div>
                        {/* N827: the last close asked for on it, with outcome, reason and time. */}
                        {(() => {
                          const close = r.closes[l.instrumentId];
                          return close ? (
                            <div className="mt-1 max-w-xs text-xs break-words text-warn">
                              {closeAttemptText(close, (iso) => formatDateTime(iso, prefs))}
                            </div>
                          ) : null;
                        })()}
                      </Td>
                      <Td numeric>
                        {short ? 'Short' : 'Long'}{' '}
                        {Math.abs(Number(l.quantity)).toLocaleString('en-US')}
                      </Td>
                      <Td>
                        {expiry ? dayText(expiry) : '—'}
                        {expired && (
                          <div className="text-xs text-ink-muted">
                            Past expiry: the app has not recorded what the broker did with it
                          </div>
                        )}
                      </Td>
                      <Td numeric>
                        {l.averageCost ? (
                          <>
                            {short ? 'Sold at ' : 'Bought at '}
                            {formatMoney(l.averageCost)}
                          </>
                        ) : (
                          '—'
                        )}
                      </Td>
                      <Td numeric>
                        {l.mark ? formatMoney(l.mark) : 'No current price'}
                        {l.mark && l.markAt && (l.markStale || l.brokerPriced) && (
                          <div className="text-xs text-ink-muted">
                            {l.markStale ? 'Stale, ' : "Broker's price, "}
                            {formatDateTime(l.markAt, prefs)}
                          </div>
                        )}
                      </Td>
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
                              <Signed value={l.unrealizedPct}>
                                {formatPct(l.unrealizedPct, true)}
                              </Signed>
                            </div>
                          </>
                        ) : (
                          '—'
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          </Card>
        ))}
      </div>
    </section>
  );
}

const dayText = (day: string) =>
  new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${day}T12:00:00Z`));
