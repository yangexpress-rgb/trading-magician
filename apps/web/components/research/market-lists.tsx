'use client';

import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Table, Td, TdNumeric, Th } from '@tm/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useDisplayPrefs } from '@/components/display-prefs';

/**
 * Research › Movers (N665, ADR 0181): Alpaca's lists of the day's most active
 * stocks (by shares and by trades) and top gainers and losers, from the SIP
 * tape, as the worker last stored them. The page reloads its data each minute.
 */

export interface MarketListRowView {
  symbol: string;
  /** The app's instrument for the symbol, when it has one: the symbol then opens its chart. */
  instrumentId: string | null;
  price?: number;
  change?: number;
  percentChange?: number;
  volume?: number;
  trades?: number;
}

export type MarketListKindView = 'most_active_volume' | 'most_active_trades' | 'gainers' | 'losers';

export interface MarketListView {
  kind: MarketListKindView;
  rows: MarketListRowView[];
  /** When Alpaca last updated it, ISO time; null when unknown. */
  asOf: string | null;
}

const TITLES: Record<MarketListKindView, string> = {
  gainers: 'Top gainers',
  losers: 'Top losers',
  most_active_volume: 'Most active by volume',
  most_active_trades: 'Most active by trades',
};

const ORDER: MarketListKindView[] = [
  'gainers',
  'losers',
  'most_active_volume',
  'most_active_trades',
];

const money = (n: number | undefined) =>
  n === undefined
    ? '—'
    : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number | undefined) =>
  n === undefined ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
const count = (n: number | undefined) => (n === undefined ? '—' : n.toLocaleString('en-US'));

function timeOf(iso: string | null, prefs: DisplayPreferences): string {
  if (!iso) return 'time unknown';
  return formatDateTime(iso, prefs, { hour: 'numeric', minute: '2-digit' });
}

function SymbolCell({ row }: { row: MarketListRowView }) {
  return row.instrumentId ? (
    <Link
      className="font-medium text-accent hover:underline"
      href={`/research?instrument=${encodeURIComponent(row.instrumentId)}`}
    >
      {row.symbol}
    </Link>
  ) : (
    <span className="font-medium">{row.symbol}</span>
  );
}

function ListTable({ list }: { list: MarketListView }) {
  const prefs = useDisplayPrefs();
  const movers = list.kind === 'gainers' || list.kind === 'losers';
  return (
    <section aria-labelledby={`list-${list.kind}`} className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 id={`list-${list.kind}`} className="text-sm font-semibold">
          {TITLES[list.kind]}
        </h2>
        <span className="text-xs text-ink-muted">As of {timeOf(list.asOf, prefs)}</span>
      </div>
      {list.rows.length === 0 ? (
        <p className="text-sm text-ink-muted">Nothing yet today.</p>
      ) : (
        <Table label={TITLES[list.kind]}>
          <thead>
            <tr>
              <Th>Symbol</Th>
              {movers ? (
                <>
                  <Th numeric>Price ($)</Th>
                  <Th numeric>Change ($)</Th>
                  <Th numeric>Change (%)</Th>
                </>
              ) : (
                <>
                  <Th numeric>Volume (shares)</Th>
                  <Th numeric>Trades</Th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {list.rows.map((r) => (
              <tr key={r.symbol}>
                <Td>
                  <SymbolCell row={r} />
                </Td>
                {movers ? (
                  <>
                    <TdNumeric>{money(r.price)}</TdNumeric>
                    <TdNumeric>{money(r.change)}</TdNumeric>
                    <TdNumeric>{pct(r.percentChange)}</TdNumeric>
                  </>
                ) : (
                  <>
                    <TdNumeric>{count(r.volume)}</TdNumeric>
                    <TdNumeric>{count(r.trades)}</TdNumeric>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}

export function MarketLists({ lists }: { lists: MarketListView[] }) {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), 60_000);
    return () => clearInterval(timer);
  }, [router]);
  const byKind = new Map(lists.map((l) => [l.kind, l]));
  if (lists.length === 0)
    return (
      <p className="text-sm text-ink-muted">
        No lists yet. Alpaca&rsquo;s most active and movers lists are read once a minute while the
        market is open, with the app&rsquo;s Alpaca key.
      </p>
    );
  return (
    <div className="space-y-3">
      <p className="text-xs text-ink-muted">
        From Alpaca&rsquo;s screener on the consolidated tape (SIP), as Alpaca builds the lists.
      </p>
      <div className="grid gap-6 lg:grid-cols-2">
        {ORDER.map((kind) => (
          <ListTable key={kind} list={byKind.get(kind) ?? { kind, rows: [], asOf: null }} />
        ))}
      </div>
    </div>
  );
}
