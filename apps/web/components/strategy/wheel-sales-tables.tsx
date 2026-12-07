'use client';

import type { WheelRunSales, WheelSaleView } from '@tm/db';
import { formatDateTime, type DisplayPreferences, type WheelCampaign } from '@tm/domain';
import { Badge } from '@tm/ui';
import { useMemo, type ReactNode } from 'react';
import { moneyColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import { CAMPAIGN_END } from '@/lib/cycle-records';
import { dayIn, type ListColumn } from '@/lib/list-table';

/**
 * The Sales section's three lists (Wheel brief v0.5 G1, process brief P3,
 * cycle-records brief §4.4), each with its own saved layouts (list layouts
 * rollout, N598): Campaigns, the sales, and the Asset blocks' share trades.
 */

const STATUS: Record<
  WheelSaleView['status'],
  { label: string; tone: 'ok' | 'info' | 'warn' | 'neutral' | 'danger' }
> = {
  open: { label: 'Held', tone: 'info' },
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

const money = (v: string) => <Signed value={v}>{formatSignedMoney(v)}</Signed>;
const cost = (v: string) => money(v === '0.00' ? v : `-${v}`);
const minus = (v: string) => (v === '0.00' ? v : `-${v}`);

/** A sale as the list shows it: the page works out its campaign and block. */
export type SaleRow = WheelSaleView & {
  campaign: string | null;
  campaignRank: number;
  block: string | null;
};

export function SalesTable({
  sales,
  wheel,
  hasLong,
  showBlock,
  showCampaign,
  prefs,
}: {
  sales: SaleRow[];
  wheel: boolean;
  hasLong: boolean;
  showBlock: boolean;
  showCampaign: boolean;
  prefs: DisplayPreferences;
}) {
  const columns = useMemo<ListColumn<SaleRow>[]>(
    () => [
      ...(showCampaign
        ? [
            textColumn<SaleRow>('campaign', 'Campaign', (s) => s.campaign ?? 'Unit not recorded', {
              cellClassName: 'whitespace-nowrap',
              sortValue: (s) => s.campaignRank,
            }),
          ]
        : []),
      {
        id: 'opened',
        label: hasLong ? 'Opened' : 'Sold',
        cellClassName: 'whitespace-nowrap',
        sortValue: (s) => s.openedAt,
        filter: { kind: 'date', value: (s) => dayIn(new Date(s.openedAt), prefs.timeZone) },
        cell: (s) => formatDateTime(s.openedAt, prefs),
      },
      ...(showBlock ? [textColumn<SaleRow>('block', 'Block', (s) => s.block)] : []),
      textColumn<SaleRow>('contract', 'Contract', (s) => s.words, {
        cell: (s) => (
          <>
            {hasLong && (
              <span className="mr-1 text-ink-muted">{s.side === 'long' ? 'Bought' : 'Sold'}</span>
            )}
            {s.words}
          </>
        ),
      }),
      numberColumn<SaleRow>('contracts', 'Contracts', (s) => s.contracts),
      moneyColumn<SaleRow>('premium', 'Premium', (s) => s.premium, {
        cell: (s) => (s.side === 'long' ? money(s.premium) : formatMoney(s.premium)),
      }),
      textColumn<SaleRow>('became', 'What became of it', (s) => STATUS[s.status].label, {
        cell: (s) => (
          <>
            <Badge tone={STATUS[s.status].tone} icon={false}>
              {STATUS[s.status].label}
            </Badge>
            {s.closedAt && (
              <span className="ml-2 text-xs text-ink-muted">
                {formatDateTime(s.closedAt, prefs)}
              </span>
            )}
            {s.status === 'bought_back' && (
              <span className="ml-2 text-xs text-ink-muted">for {formatMoney(s.closeCost)}</span>
            )}
            {(s.status === 'bought_back' || s.status === 'sold') && (
              // §3.2: why, from the order that closed it; older rows didn't keep it.
              <p className="text-xs text-ink-muted" title={s.closeReason?.detail ?? undefined}>
                {s.closeReason?.label ?? 'Reason not recorded'}
              </p>
            )}
            {s.side === 'long' && s.closeCost !== '0.00' && (
              <span className="ml-2 text-xs text-ink-muted">
                for {formatMoney(String(-Number(s.closeCost)))}
              </span>
            )}
            {CONFIRMATION[s.confirmation] && (
              <p className="text-xs text-ink-muted">{CONFIRMATION[s.confirmation]}</p>
            )}
          </>
        ),
      }),
      moneyColumn<SaleRow>('shareLeg', 'Share leg', (s) => s.sharePl, {
        pnl: true,
        cell: (s) =>
          s.sharePl ? (
            <span title={`Shares' average cost ${s.shareBasis}`}>{money(s.sharePl)}</span>
          ) : (
            <span className="text-ink-muted">—</span>
          ),
      }),
    ],
    [showCampaign, showBlock, hasLong, prefs],
  );
  return (
    <LayoutList
      listId="strategy.sales"
      label={wheel ? 'Wheel sales' : 'Sales'}
      columns={columns}
      rows={sales}
      rowKey={(s) => s.id}
      timeZone={prefs.timeZone}
    />
  );
}

type ShareTrade = NonNullable<WheelRunSales['assetTrades']>[number] & { block: string | null };

export function ShareTradesTable({
  trades,
  showBlock,
  prefs,
}: {
  trades: ShareTrade[];
  showBlock: boolean;
  prefs: DisplayPreferences;
}) {
  const columns = useMemo<ListColumn<ShareTrade>[]>(
    () => [
      {
        id: 'filled',
        label: 'Filled',
        cellClassName: 'whitespace-nowrap',
        sortValue: (t) => t.at,
        filter: { kind: 'date', value: (t) => dayIn(new Date(t.at), prefs.timeZone) },
        cell: (t) => formatDateTime(t.at, prefs),
      },
      ...(showBlock ? [textColumn<ShareTrade>('block', 'Block', (t) => t.block)] : []),
      textColumn<ShareTrade>('trade', 'Trade', (t) =>
        t.side === 'sell' ? 'Sold shares' : 'Bought shares',
      ),
      numberColumn<ShareTrade>('shares', 'Shares', (t) => t.shares),
      moneyColumn<ShareTrade>('price', 'Price', (t) => t.price),
      moneyColumn<ShareTrade>('fee', 'Fee', (t) => t.fee),
      moneyColumn<ShareTrade>('result', 'Result', (t) => t.pl, {
        pnl: true,
        cell: (t) =>
          t.pl ? (
            <span title={t.basis ? `Shares' average cost ${t.basis}` : undefined}>
              {money(t.pl)}
            </span>
          ) : (
            <span className="text-ink-muted">—</span>
          ),
      }),
    ],
    [showBlock, prefs],
  );
  const rows = useMemo(() => [...trades].reverse(), [trades]);
  return (
    <LayoutList
      listId="strategy.share-trades"
      label="Share trades"
      columns={columns}
      rows={rows}
      rowKey={(t) => t.intentId}
      timeZone={prefs.timeZone}
    />
  );
}

type Rest = NonNullable<WheelRunSales['campaigns']>['unsegmented'];
type CampaignRow = {
  key: string;
  label: string;
  rank: number;
  openedAt: string | null;
  closedAt: string | null;
  endedBy: WheelCampaign['endedBy'] | null;
  running: boolean;
  sales: number;
  creditsKept: string;
  buyBacks: string;
  shareLeg: string;
  longLegs: string;
  assetTrades: string;
  total: string;
};

export function CampaignsList({
  campaigns,
  rest,
  several,
  hasLong,
  hasAssets,
  prefs,
}: {
  campaigns: readonly WheelCampaign[];
  rest: Rest;
  several: boolean;
  hasLong: boolean;
  hasAssets: boolean;
  prefs: DisplayPreferences;
}) {
  const rows = useMemo<CampaignRow[]>(() => {
    const out: CampaignRow[] = [...campaigns].reverse().map((c, i) => ({
      key: `${c.unit}-${c.seq}`,
      label: several ? `Unit ${c.unit} · ${c.seq}` : String(c.seq),
      rank: campaigns.length - i,
      openedAt: c.openedAt,
      closedAt: c.closedAt ?? null,
      endedBy: c.endedBy ?? null,
      running: !c.closedAt,
      sales: c.saleIds.length,
      creditsKept: c.creditsKept,
      buyBacks: c.buyBacks,
      shareLeg: c.shareLeg,
      longLegs: c.longLegs,
      assetTrades: c.assetTrades,
      total: c.total,
    }));
    if (rest)
      out.push({
        key: 'rest',
        label: 'Unit not recorded',
        rank: 0,
        openedAt: null,
        closedAt: null,
        endedBy: null,
        running: false,
        sales: rest.saleIds.length,
        creditsKept: rest.creditsKept,
        buyBacks: rest.buyBacks,
        shareLeg: rest.shareLeg,
        longLegs: rest.longLegs,
        assetTrades: rest.assetTrades,
        total: rest.total,
      });
    return out;
  }, [campaigns, rest, several]);
  const columns = useMemo<ListColumn<CampaignRow>[]>(() => {
    const signed = (id: string, label: string, v: (c: CampaignRow) => string) =>
      moneyColumn<CampaignRow>(id, label, v, { pnl: true });
    const when = (iso: string | null): ReactNode =>
      iso ? <span className="whitespace-nowrap">{formatDateTime(iso, prefs)}</span> : '—';
    return [
      textColumn<CampaignRow>('campaign', 'Campaign', (c) => c.label, {
        cellClassName: 'whitespace-nowrap',
        sortValue: (c) => c.rank,
      }),
      {
        id: 'started',
        label: 'Started',
        sortValue: (c) => c.openedAt,
        filter: {
          kind: 'date',
          value: (c) => (c.openedAt ? dayIn(new Date(c.openedAt), prefs.timeZone) : null),
        },
        cell: (c) => when(c.openedAt),
      },
      {
        id: 'ended',
        label: 'Ended',
        sortValue: (c) => c.closedAt,
        filter: {
          kind: 'date',
          value: (c) => (c.closedAt ? dayIn(new Date(c.closedAt), prefs.timeZone) : null),
          blankLabel: 'Running',
        },
        cell: (c) =>
          c.running ? (
            <Badge tone="info" icon={false}>
              Running
            </Badge>
          ) : c.closedAt ? (
            <>
              {when(c.closedAt)}
              {c.endedBy && (
                <span className="block text-xs text-ink-muted">{CAMPAIGN_END[c.endedBy]}</span>
              )}
            </>
          ) : (
            '—'
          ),
      },
      numberColumn<CampaignRow>('sales', 'Sales', (c) => c.sales),
      signed('creditsKept', 'Credits kept', (c) => c.creditsKept),
      moneyColumn<CampaignRow>('buyBacks', 'Buy-backs', (c) => minus(c.buyBacks), {
        pnl: true,
        cell: (c) => cost(c.buyBacks),
      }),
      signed('shareLeg', 'Share leg', (c) => c.shareLeg),
      ...(hasLong ? [signed('longLegs', 'Long legs', (c) => c.longLegs)] : []),
      ...(hasAssets ? [signed('assetTrades', 'Asset trades', (c) => c.assetTrades)] : []),
      { ...signed('total', 'Total', (c) => c.total), cellClassName: 'font-medium' },
    ];
  }, [hasLong, hasAssets, prefs]);
  return (
    <LayoutList
      listId="strategy.campaigns"
      label="Campaigns"
      columns={columns}
      rows={rows}
      rowKey={(c) => c.key}
      timeZone={prefs.timeZone}
    />
  );
}
