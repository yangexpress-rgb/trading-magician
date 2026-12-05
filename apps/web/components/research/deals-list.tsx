'use client';

import { ApiError, type DealListDto } from '@tm/contracts';
import { Alert, Badge, Card } from '@tm/ui';
import { useEffect, useState } from 'react';
import { dayColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { PAGE_SIZE, Pager } from '@/components/list/pager';
import type { ListColumn } from '@/lib/list-table';
import { apiClient } from '@/lib/api-client';

const STATUS: Record<DealListDto['deals'][number]['status'], string> = {
  announced: 'Announced',
  pending: 'Pending',
  closed: 'Closed',
  withdrawn: 'Withdrawn',
};

const money = (v: number | null) => (v === null ? '—' : `$${v.toFixed(2)}`);
const spread = (v: number | null) =>
  v === null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(2)}%`;

type Deal = DealListDto['deals'][number];

/** The Deals list's columns, with its own saved layouts (N599). */
const DEAL_COLUMNS: ListColumn<Deal>[] = [
  textColumn<Deal>('deal', 'Deal', (d) => d.dealId, {
    cell: (d) => (
      <>
        <a href={d.sourceFilingUrl} className="underline" target="_blank" rel="noreferrer">
          {d.dealId}
        </a>
        {/* The same deal's other filings, such as the acquirer's (N152). */}
        {d.filings.slice(1).map((f, n) => (
          <a
            key={f.accession}
            href={f.url}
            className="ml-2 text-xs text-ink-muted underline"
            target="_blank"
            rel="noreferrer"
            title={`Also filed ${f.filedDate}`}
          >
            filing {n + 2}
          </a>
        ))}
      </>
    ),
  }),
  textColumn<Deal>(
    'target',
    'Target',
    (d) => `${d.targetSymbol ? `${d.targetSymbol} · ` : ''}${d.targetName}`,
  ),
  textColumn<Deal>('acquirer', 'Acquirer', (d) => d.acquirerName ?? null),
  dayColumn<Deal>('announced', 'Announced', (d) => d.announcedDate),
  textColumn<Deal>('status', 'Status', (d) => STATUS[d.status]),
  textColumn<Deal>(
    'paidIn',
    'Paid in',
    (d) => (d.consideration === 'unknown' ? null : d.consideration),
    {
      cell: (d) => (
        <>
          {d.consideration === 'unknown' ? '—' : d.consideration}
          {d.confidence === 'low' && (
            <span title={d.parseNote ?? undefined} className="text-ink-muted">
              {' '}
              (low confidence)
            </span>
          )}
        </>
      ),
    },
  ),
  numberColumn<Deal>('offer', 'Offer', (d) => d.offerPrice, { cell: (d) => money(d.offerPrice) }),
  numberColumn<Deal>('close', 'Close', (d) => d.close, {
    cell: (d) => (
      <>
        {money(d.close)}
        {d.closeDate && <span className="sr-only"> on {d.closeDate}</span>}
      </>
    ),
  }),
  numberColumn<Deal>('spread', 'Spread', (d) => (d.spreadPct === null ? null : d.spreadPct * 100), {
    cell: (d) => spread(d.spreadPct),
  }),
];

/**
 * Research › Deals (free data feeds brief v1 §4; ADR 0058). The spread is
 * shown only for a high-confidence cash deal with a known offer price and a
 * stored daily close (N151): never zero in place of unknown. A deal filed by
 * both its target and its acquirer is one row with both filings (N152).
 */
export function DealsList() {
  const [all, setAll] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<DealListDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    apiClient.research
      .deals(all)
      .then((d) => live && setData(d))
      .catch((e: unknown) => {
        if (live) setError(e instanceof ApiError ? e.message : 'Could not load deals');
      });
    return () => {
      live = false;
    };
  }, [all]);

  const rebuild = data?.scan.find((s) => s.job === 'deals_rebuild');
  const daily = data?.scan.find((s) => s.job === 'deals_scan');
  return (
    <Card>
      <section aria-labelledby="deals-heading" className="space-y-4">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="deals-heading" className="section-title">
            Deals
          </h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            Include closed and withdrawn deals
          </label>
        </header>
        {error && <Alert>{error}</Alert>}
        {data && data.deals.length === 0 && (
          <p className="text-sm text-ink-muted">
            {rebuild?.coveredTo || daily?.coveredTo
              ? 'No deals found in the filings read so far.'
              : 'The tracker has not read EDGAR yet. It reads the merger filings each evening.'}
          </p>
        )}
        {data && data.deals.length > 0 && (
          <div className="overflow-x-auto">
            <LayoutList
              listId="research.deals"
              page={page}
              pageSize={PAGE_SIZE}
              footer={(total) => <Pager page={page} total={total} noun="deals" onPage={setPage} />}
              label="Deals"
              columns={DEAL_COLUMNS}
              rows={data.deals}
              rowKey={(d) => d.dealId}
            />
          </div>
        )}
        {data && (
          <footer className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
            <Badge>Deals from SEC EDGAR</Badge>
            <span>
              Spread is (offer − close) ÷ close, shown only for a cash offer read with high
              confidence. Close is the target&apos;s latest daily close from Alpaca, the close back
              tests use; a target without daily bars shows none.
            </span>
            {(rebuild?.coveredFrom ?? daily?.coveredFrom) && (
              <span>Filings read from {rebuild?.coveredFrom ?? daily?.coveredFrom}.</span>
            )}
          </footer>
        )}
      </section>
    </Card>
  );
}
