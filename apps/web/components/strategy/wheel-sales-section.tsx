import type { WheelRunSales, WheelSaleView } from '@tm/db';
import {
  blockName,
  formatDateTime,
  isWheelShaped,
  processBlocks,
  type DisplayPreferences,
  type StrategyDefinition,
} from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import type { ReactNode } from 'react';

export interface WheelSalesRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  sales: WheelRunSales;
  /** The definition of the version the run is pinned to: names each sale's block (P3). */
  definition?: StrategyDefinition | undefined;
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
 * put or call sold, newest first, with what became of it. For any other
 * options process it is "Sales" (process brief v0.1 §6, P3, N430): each
 * contract with the block that opened it, the long legs a Buy block bought,
 * and an Asset block's share trades with their line in the result.
 */
export function WheelSalesSection({
  runs,
  prefs,
}: {
  runs: readonly WheelSalesRun[];
  prefs: DisplayPreferences;
}) {
  if (runs.length === 0) return null;
  const wheel = runs.every((r) => !r.definition || isWheelShaped(r.definition));
  return (
    <section aria-labelledby="wheel-sales-heading" className="mb-6 space-y-3">
      <h2 id="wheel-sales-heading" className="section-title">
        {wheel ? 'Wheel sales' : 'Sales'}
      </h2>
      {runs.map((r) => (
        <WheelRunCard
          key={r.runtimeId}
          run={r}
          prefs={prefs}
          several={runs.length > 1}
          wheel={wheel}
        />
      ))}
    </section>
  );
}

function WheelRunCard({
  run,
  prefs,
  several,
  wheel = true,
}: {
  run: WheelSalesRun;
  prefs: DisplayPreferences;
  several: boolean;
  wheel?: boolean;
}) {
  const { sales, attribution: a, last } = run.sales;
  const assetTrades = run.sales.assetTrades ?? [];
  const def = run.definition;
  const money = (v: string) => <Signed value={v}>{formatSignedMoney(v)}</Signed>;
  // Which block opened it, wherever the process has more than one (§5, P3).
  const showBlock = def !== undefined && processBlocks(def).length > 1;
  const blockOf = (id: string | null) => (def && id ? blockName(def, id) : '—');
  const hasLong = sales.some((s) => s.side === 'long') || a.longLegs !== '0.00';
  const hasAssets =
    assetTrades.length > 0 ||
    a.assetTrades !== '0.00' ||
    (def !== undefined && processBlocks(def).some((b) => b.block.kind === 'asset'));
  const sources: (readonly [string, ReactNode])[] = [
    ['Put premium', money(a.putPremium)],
    ['Call premium', money(a.callPremium)],
    ['Buy-backs', money(a.buyBacks === '0.00' ? a.buyBacks : `-${a.buyBacks}`)],
    ['Share leg', money(a.shareLeg)],
    ...(hasLong ? ([['Long legs', money(a.longLegs)]] as const) : []),
    ...(hasAssets ? ([['Asset trades', money(a.assetTrades)]] as const) : []),
    ['Realised', money(a.total)],
  ];
  return (
    <Card className="space-y-3">
      {several && <AccountLabel name={run.accountName} mode={run.accountMode} />}
      {last && (
        <div className="text-sm">
          <p>
            <span className="font-semibold">Latest decision, {last.day}:</span> {last.facts}.{' '}
            {/* N576: worded by how each order ended; a decision from before N512 says what it sent. */}
            {last.line ??
              `Sent ${last.calls} ${last.calls === 1 ? 'call' : 'calls'} and ${last.puts} ${
                last.puts === 1 ? 'put' : 'puts'
              }${last.buys ? `; bought ${last.buys} ${last.buys === 1 ? 'contract' : 'contracts'}` : ''}`}
            .
          </p>
          {last.outcome && last.outcome.length > 0 && (
            // N512: what each of the decision's orders or outcomes ended in, from its rows.
            <ul aria-label="How the decision ended" className="mt-1 list-disc pl-5">
              {last.outcome.map((o, i) => (
                <li key={`${i}-${o}`}>{o}</li>
              ))}
            </ul>
          )}
          {last.dayOver && (
            // N575: a placement that ended unfilled ends the day's entries; said, not inferred.
            <p className="mt-1">{last.dayOver.text}</p>
          )}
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
        className={`grid grid-cols-2 gap-x-4 gap-y-1 text-sm ${
          sources.length > 5 ? 'sm:grid-cols-4 lg:grid-cols-7' : 'sm:grid-cols-5'
        }`}
      >
        {sources.map(([term, value]) => (
          <div key={term}>
            <dt className="text-ink-muted">{term}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-ink-muted">
        {a.sales} {a.sales === 1 ? 'sale' : 'sales'}: {a.assigned} assigned, {a.calledAway} called
        away, {a.expired} expired worthless. Realised is premium kept less buy-backs, plus what the
        shares made when called away
        {hasLong ? ', plus what bought contracts brought in less what they cost' : ''}
        {hasAssets ? ', plus what the Asset blocks’ share sales made, net of fees' : ''}; shares
        still held are valued under Positions.
      </p>
      {sales.length > 0 && (
        <Table label={wheel ? 'Wheel sales' : 'Sales'}>
          <thead>
            <tr>
              <Th>{hasLong ? 'Opened' : 'Sold'}</Th>
              {showBlock && <Th>Block</Th>}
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
                {showBlock && <Td>{blockOf(s.blockId)}</Td>}
                <Td>
                  {hasLong && (
                    <span className="mr-1 text-ink-muted">
                      {s.side === 'long' ? 'Bought' : 'Sold'}
                    </span>
                  )}
                  {s.words}
                </Td>
                <Td numeric>{s.contracts}</Td>
                <Td numeric sortValue={Number(s.premium)}>
                  {s.side === 'long' ? money(s.premium) : formatMoney(s.premium)}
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
                  {s.side === 'long' && s.closeCost !== '0.00' && (
                    <span className="ml-2 text-xs text-ink-muted">
                      for {formatMoney(String(-Number(s.closeCost)))}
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
      {assetTrades.length > 0 && (
        <Table label="Share trades">
          <thead>
            <tr>
              <Th>Filled</Th>
              {showBlock && <Th>Block</Th>}
              <Th>Trade</Th>
              <Th numeric>Shares</Th>
              <Th numeric>Price</Th>
              <Th numeric>Fee</Th>
              <Th numeric>Result</Th>
            </tr>
          </thead>
          <tbody>
            {[...assetTrades].reverse().map((t) => (
              <tr key={t.intentId}>
                <Td sortValue={t.at} className="whitespace-nowrap">
                  {formatDateTime(t.at, prefs)}
                </Td>
                {showBlock && <Td>{blockOf(t.blockId)}</Td>}
                <Td>{t.side === 'sell' ? 'Sold shares' : 'Bought shares'}</Td>
                <Td numeric>{t.shares}</Td>
                <Td numeric sortValue={Number(t.price)}>
                  {formatMoney(t.price)}
                </Td>
                <Td numeric sortValue={Number(t.fee)}>
                  {formatMoney(t.fee)}
                </Td>
                <Td numeric sortValue={t.pl ? Number(t.pl) : undefined}>
                  {t.pl ? (
                    <span title={t.basis ? `Shares' average cost ${t.basis}` : undefined}>
                      {money(t.pl)}
                    </span>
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
