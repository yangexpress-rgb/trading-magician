import type { PerformanceSummaryDto } from '@tm/contracts';
import { Table, Td, TdNumeric, Th } from '@tm/ui';
import { formatDay, formatSignedMoney } from '@/lib/backtest-text';

/**
 * N779 (spec Dec 18 P1-1): each account's P/L as its strategies' sum plus what no
 * strategy accounts for, so the lines add up to the account to the cent. On the
 * broker's equity when it reported it, else on the app's own valuation.
 */
export function AccountSplit({ rows }: { rows: PerformanceSummaryDto['portfolio'] }) {
  if (rows.length === 0) return null;
  return (
    <div className="space-y-1" data-testid="account-split">
      <Table label="Each account: its strategies and what no strategy accounts for" phoneStack>
        <thead>
          <tr>
            <Th sortable={false}>Account</Th>
            <Th numeric sortable={false}>
              Strategies (USD)
            </Th>
            <Th numeric sortable={false}>
              Not assigned to a strategy (USD)
            </Th>
            <Th numeric sortable={false}>
              Account (USD)
            </Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.accountId}>
              <Td>
                {r.accountName}
                <span className="block text-xs text-ink-muted">
                  {r.basis === 'broker' ? "Broker's equity" : "App's valuation"} to{' '}
                  {formatDay(r.sessionDate)}
                </span>
              </Td>
              <TdNumeric>{formatSignedMoney(r.strategies)}</TdNumeric>
              <TdNumeric>{formatSignedMoney(r.notAssigned)}</TdNumeric>
              <TdNumeric>{formatSignedMoney(r.total)}</TdNumeric>
            </tr>
          ))}
        </tbody>
      </Table>
      <p className="text-xs text-ink-muted">
        Not assigned: the part of the account&apos;s change no strategy&apos;s books explain, such
        as a gap to the broker&apos;s figures, fees charged outside the app&apos;s trades, or
        holdings the app doesn&apos;t track.
      </p>
    </div>
  );
}
