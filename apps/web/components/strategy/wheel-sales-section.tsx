import type { WheelRunSales, WheelSaleView } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';

export interface WheelSalesRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  sales: WheelRunSales;
}

const STATUS: Record<
  WheelSaleView['status'],
  { label: string; tone: 'ok' | 'info' | 'warn' | 'neutral' | 'danger' }
> = {
  open: { label: 'Open', tone: 'info' },
  expired: { label: 'Expired worthless', tone: 'ok' },
  assigned: { label: 'Assigned', tone: 'neutral' },
  called_away: { label: 'Called away', tone: 'neutral' },
  bought_back: { label: 'Bought back', tone: 'neutral' },
  // A contract a process bought, sold before expiry (N421).
  sold: { label: 'Sold early', tone: 'neutral' },
  superseded: { label: 'Superseded', tone: 'danger' },
};

const CONFIRMATION: Record<WheelSaleView['confirmation'], string | null> = {
  none: null,
  awaiting: "Waiting for the broker's record",
  confirmed: 'Confirmed by the broker',
  superseded: "Never in the broker's record: check the account",
};

/**
 * A Wheel's sales and where its result came from (Wheel brief v0.5, G1, N407,
 * N408, ADR 0126): the latest daily decision with its Why lines, the realised
 * result by source (put premium, call premium, buy-backs, share leg), and each
 * put or call sold, newest first, with what became of it.
 */
export function WheelSalesSection({
  runs,
  prefs,
}: {
  runs: readonly WheelSalesRun[];
  prefs: DisplayPreferences;
}) {
  if (runs.length === 0) return null;
  return (
    <section aria-labelledby="wheel-sales-heading" className="mb-6 space-y-3">
      <h2 id="wheel-sales-heading" className="section-title">
        Wheel sales
      </h2>
      {runs.map((r) => (
        <WheelRunCard key={r.runtimeId} run={r} prefs={prefs} several={runs.length > 1} />
      ))}
    </section>
  );
}

function WheelRunCard({
  run,
  prefs,
  several,
}: {
  run: WheelSalesRun;
  prefs: DisplayPreferences;
  several: boolean;
}) {
  const { sales, attribution: a, last } = run.sales;
  const money = (v: string) => <Signed value={v}>{formatSignedMoney(v)}</Signed>;
  return (
    <Card className="space-y-3">
      {several && <AccountLabel name={run.accountName} mode={run.accountMode} />}
      {last && (
        <div className="text-sm">
          <p>
            <span className="font-semibold">Latest decision, {last.day}:</span> {last.facts}. Sold{' '}
            {last.calls} {last.calls === 1 ? 'call' : 'calls'} and {last.puts}{' '}
            {last.puts === 1 ? 'put' : 'puts'}.
          </p>
          {last.why.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-ink-muted">
              {last.why.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <dl
        aria-label="Where the result came from"
        className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-5"
      >
        {(
          [
            ['Put premium', money(a.putPremium)],
            ['Call premium', money(a.callPremium)],
            ['Buy-backs', money(a.buyBacks === '0.00' ? a.buyBacks : `-${a.buyBacks}`)],
            ['Share leg', money(a.shareLeg)],
            ['Realised', money(a.total)],
          ] as const
        ).map(([term, value]) => (
          <div key={term}>
            <dt className="text-ink-muted">{term}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-ink-muted">
        {a.sales} {a.sales === 1 ? 'sale' : 'sales'}: {a.assigned} assigned, {a.calledAway} called
        away, {a.expired} expired worthless. Realised is premium kept less buy-backs, plus what the
        shares made when called away; shares still held are valued under Positions.
      </p>
      {sales.length > 0 && (
        <Table label="Wheel sales">
          <thead>
            <tr>
              <Th>Sold</Th>
              <Th>Contract</Th>
              <Th numeric>Contracts</Th>
              <Th numeric>Premium</Th>
              <Th>What became of it</Th>
              <Th numeric>Share leg</Th>
            </tr>
          </thead>
          <tbody>
            {sales.map((s) => (
              <tr key={s.id}>
                <Td sortValue={s.openedAt} className="whitespace-nowrap">
                  {formatDateTime(s.openedAt, prefs)}
                </Td>
                <Td>{s.words}</Td>
                <Td numeric>{s.contracts}</Td>
                <Td numeric sortValue={Number(s.premium)}>
                  {formatMoney(s.premium)}
                </Td>
                <Td>
                  <Badge tone={STATUS[s.status].tone} icon={false}>
                    {STATUS[s.status].label}
                  </Badge>
                  {s.closedAt && (
                    <span className="ml-2 text-xs text-ink-muted">
                      {formatDateTime(s.closedAt, prefs)}
                    </span>
                  )}
                  {s.status === 'bought_back' && (
                    <span className="ml-2 text-xs text-ink-muted">
                      for {formatMoney(s.closeCost)}
                    </span>
                  )}
                  {CONFIRMATION[s.confirmation] && (
                    <p className="text-xs text-ink-muted">{CONFIRMATION[s.confirmation]}</p>
                  )}
                </Td>
                <Td numeric sortValue={s.sharePl ? Number(s.sharePl) : undefined}>
                  {s.sharePl ? (
                    <span title={`Shares' average cost ${s.shareBasis}`}>{money(s.sharePl)}</span>
                  ) : (
                    <span className="text-ink-muted">—</span>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
