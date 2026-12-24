'use client';

import type { OrderColumnFiltersDto, OrderRowDto, OrderSortDto } from '@tm/contracts';
import { Badge, cx } from '@tm/ui';
import Link from 'next/link';
import { accountTail, accountText, firstWords } from '@/components/accounts/account-label';
import {
  dateBounds,
  dayIn,
  isFilterSet,
  type ColumnFilters,
  type ListColumn,
  type ListSort,
} from '@/lib/list-table';
import {
  formatPrice,
  ORDER_STATE,
  orderOutcomeText,
  PHASE_LABELS,
  SOURCE_LABELS,
} from '@/lib/order-text';
import { ORDER_TYPE_LABELS, SIDE_LABELS } from '@/lib/strategy-text';
import { strategyLabel } from './strategy-ref';
import { Ticker } from '@/components/ticker/ticker';
import { strategyExecutionPath } from '@/lib/execution-tabs';

/** The Orders list's id for saved layouts (brief v0.2 §4). */
export const ORDERS_LIST = 'execution.orders';

const label = (map: Record<string, string>) => (key: string) => map[key] ?? key;
const dash = <span className="text-ink-muted">—</span>;
const fill = (o: OrderRowDto) => (o.averagePrice === null ? null : Number(o.averagePrice));

/** An order's strategy as its S number alone, linked, with the name on hover (N489). */
function StrategyNumber({ order: o }: { order: OrderRowDto }) {
  const className = cx(
    'underline',
    o.strategyNumber ? 'font-mono text-xs' : 'inline-block max-w-[10rem] truncate align-bottom',
  );
  const text = o.strategyNumber ?? o.strategyName;
  if (!o.strategyId)
    return (
      <span className={className} title={strategyLabel(o)}>
        {text}
      </span>
    );
  // The S number opens the strategy's execution page (N615, N674); a strategy
  // without one shows its name, which opens Strategy Lab as names do elsewhere.
  const href = o.strategyNumber
    ? strategyExecutionPath(o.strategyId)
    : `/strategy-lab/${o.strategyId}`;
  return (
    <Link href={href} className={className} title={strategyLabel(o)}>
      {text}
    </Link>
  );
}

/**
 * The Orders columns (list layouts brief v0.2 §3, N594). The server sorts and
 * filters every order before cutting the list into pages, so each column's id
 * is the server's name for it (contracts ORDER_SORTS) and its filter values
 * are the stored codes, read in words through `label`. Last price is a live
 * quote, not stored with the order: it neither sorts nor filters.
 */
export function orderColumns({
  when,
  timeZone,
  onOpen,
  onCycle,
}: {
  when: (iso: string | null) => string;
  timeZone: string;
  onOpen: (id: string) => void;
  onCycle: (o: OrderRowDto) => void;
}): ListColumn<OrderRowDto>[] {
  return [
    {
      id: 'order',
      label: 'Order',
      sortValue: (o) => o.legLabel,
      filter: { kind: 'values', value: (o) => o.legLabel },
      cell: (o) => (
        // One line (N489, N492): the full text shows on hover and in the drawer.
        <div
          className="flex max-w-[16rem] items-baseline gap-1 whitespace-nowrap"
          title={[
            o.legLabel,
            o.source !== 'strategy' ? `(${SOURCE_LABELS[o.source].toLowerCase()})` : '',
            o.source === 'system' && o.closeReason ? o.closeReason : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <button
            type="button"
            className="min-w-0 truncate text-left font-medium underline"
            aria-label={`${o.legLabel} details`}
            onClick={() => onOpen(o.id)}
          >
            {/* The first 3 words (N492); the whole name on hover. */}
            {firstWords(o.legLabel, 3)}
          </button>
          {o.source !== 'strategy' && (
            <span className="shrink-0 text-xs text-ink-muted">
              ({SOURCE_LABELS[o.source].toLowerCase()})
            </span>
          )}
        </div>
      ),
    },
    {
      // The strategy's S number only (N489); its name shows on hover.
      id: 'number',
      label: 'Number',
      cellClassName: 'whitespace-nowrap',
      sortValue: (o) => o.strategyNumber ?? o.strategyName,
      filter: { kind: 'values', value: (o) => o.strategyNumber },
      cell: (o) => (
        <>
          <StrategyNumber order={o} />{' '}
          <button
            type="button"
            className="text-xs text-ink-muted underline"
            onClick={() => onCycle(o)}
          >
            cycle {o.cycleSeq}
          </button>
        </>
      ),
    },
    {
      id: 'phase',
      label: 'Phase',
      sortValue: (o) => o.phase,
      filter: { kind: 'values', value: (o) => o.phase, label: label(PHASE_LABELS) },
      cell: (o) => PHASE_LABELS[o.phase],
    },
    {
      id: 'instrument',
      label: 'Instrument',
      sortValue: (o) => o.symbol,
      filter: { kind: 'values', value: (o) => o.symbol },
      cell: (o) => <Ticker symbol={o.symbol} />,
    },
    {
      id: 'side',
      label: 'Side',
      sortValue: (o) => o.side,
      filter: { kind: 'values', value: (o) => o.side, label: label(SIDE_LABELS) },
      cell: (o) => SIDE_LABELS[o.side as keyof typeof SIDE_LABELS] ?? o.side,
    },
    {
      id: 'filled',
      label: 'Filled / qty',
      numeric: true,
      sortValue: (o) => Number(o.filledQuantity),
      filter: { kind: 'number', value: (o) => Number(o.filledQuantity) },
      cell: (o) => `${o.filledQuantity} / ${o.quantity}`,
    },
    {
      id: 'type',
      label: 'Type',
      sortValue: (o) => o.orderType,
      filter: { kind: 'values', value: (o) => o.orderType, label: label(ORDER_TYPE_LABELS) },
      cell: (o) =>
        `${ORDER_TYPE_LABELS[o.orderType as keyof typeof ORDER_TYPE_LABELS] ?? o.orderType}${
          o.limitPrice ? ` ${formatPrice(o.limitPrice)}` : ''
        }`,
    },
    {
      id: 'status',
      label: 'Status',
      sortValue: (o) => o.state,
      filter: {
        kind: 'values',
        value: (o) => o.state,
        label: (v) => ORDER_STATE[v as OrderRowDto['state']]?.label ?? v,
      },
      cell: (o) => (
        <>
          <Badge tone={ORDER_STATE[o.state].tone}>{ORDER_STATE[o.state].label}</Badge>
          {o.cancelRequested && o.state !== 'canceled' && (
            <span className="ml-1 text-xs text-ink-muted">cancel requested</span>
          )}
          {/* N827: an order that ended unfilled says when and why, never a bare status. */}
          {orderOutcomeText(o, (iso) => when(iso)) && (
            <div className="mt-0.5 max-w-xs text-xs break-words whitespace-normal text-ink-muted">
              {orderOutcomeText(o, (iso) => when(iso))}
            </div>
          )}
        </>
      ),
    },
    {
      id: 'submitted',
      label: 'Submitted',
      cellClassName: 'whitespace-nowrap',
      sortValue: (o) => Date.parse(o.submittedAt ?? o.createdAt),
      filter: { kind: 'date', value: (o) => dayIn(o.submittedAt ?? o.createdAt, timeZone) },
      cell: (o) => when(o.submittedAt),
    },
    {
      id: 'filledAt',
      label: 'Filled',
      cellClassName: 'whitespace-nowrap',
      sortValue: (o) => (o.filledAt ? Date.parse(o.filledAt) : null),
      filter: {
        kind: 'date',
        value: (o) => (o.filledAt ? dayIn(o.filledAt, timeZone) : null),
        blankLabel: 'Not filled',
      },
      cell: (o) => when(o.filledAt),
    },
    {
      // Prices on every order table (N330): the fill price as Entry price on entry legs
      // and as Exit price on exit and close legs.
      id: 'entryPrice',
      label: 'Entry price',
      numeric: true,
      sortValue: (o) => (o.phase === 'entry' ? fill(o) : null),
      filter: { kind: 'number', value: (o) => (o.phase === 'entry' ? fill(o) : null) },
      cell: (o) =>
        o.phase === 'entry' && o.averagePrice !== null ? formatPrice(o.averagePrice) : dash,
    },
    {
      id: 'exitPrice',
      label: 'Exit price',
      numeric: true,
      sortValue: (o) => (o.phase !== 'entry' ? fill(o) : null),
      filter: { kind: 'number', value: (o) => (o.phase !== 'entry' ? fill(o) : null) },
      cell: (o) =>
        o.phase !== 'entry' && o.averagePrice !== null ? formatPrice(o.averagePrice) : dash,
    },
    {
      id: 'lastPrice',
      label: 'Last price',
      header: (
        <span title="The instrument's latest price, kept fresh while Orders is open">
          Last price
        </span>
      ),
      numeric: true,
      cell: (o) =>
        o.lastPrice === null ? (
          dash
        ) : (
          <span title={o.lastPriceAt ? `As of ${when(o.lastPriceAt)}` : undefined}>
            {formatPrice(String(o.lastPrice))}
          </span>
        ),
    },
    {
      id: 'account',
      label: 'Account',
      sortValue: (o) => o.accountName,
      filter: { kind: 'values', value: (o) => o.accountName },
      // One line, last 4 of the account number (N492); the full name on hover.
      cell: (o) => (
        <span className="whitespace-nowrap" title={accountText(o.accountName, o.accountMode)}>
          {accountTail(o.accountName)}
        </span>
      ),
    },
    {
      id: 'mode',
      label: 'Mode',
      sortValue: (o) => o.mode,
      filter: {
        kind: 'values',
        value: (o) => o.mode,
        label: (v) => (v === 'paper' ? 'Paper' : v === 'live' ? 'Live' : v),
      },
      cell: (o) => (o.mode === 'paper' ? 'Paper' : 'Live'),
    },
  ];
}

const SERVER_COLUMNS = new Set<string>([
  'order',
  'number',
  'phase',
  'instrument',
  'side',
  'filled',
  'type',
  'status',
  'submitted',
  'filledAt',
  'entryPrice',
  'exitPrice',
  'account',
  'mode',
] satisfies OrderSortDto[]);

/**
 * The header filters as the server reads them (`cf`): a quick date range
 * becomes its days in the viewer's zone (`today`), so the server only ever
 * sees From / To or "no date".
 */
export function serverColumnFilters(
  filters: ColumnFilters,
  today: string,
): OrderColumnFiltersDto | undefined {
  const out: OrderColumnFiltersDto = {};
  for (const [id, f] of Object.entries(filters)) {
    if (!SERVER_COLUMNS.has(id) || !isFilterSet(f)) continue;
    const col = id as OrderSortDto;
    if (f.kind === 'values') out[col] = { kind: 'values', values: [...f.values] };
    else if (f.kind === 'number')
      out[col] = {
        kind: 'number',
        ...(f.values && f.values.length > 0 ? { values: [...f.values] } : {}),
        ...(f.min !== undefined ? { min: f.min } : {}),
        ...(f.max !== undefined ? { max: f.max } : {}),
        ...(f.sign ? { sign: f.sign } : {}),
      };
    else if (f.blank) out[col] = { kind: 'date', blank: true };
    else {
      const [from, to] = dateBounds(f, today);
      out[col] = {
        kind: 'date',
        ...(from !== '0000-01-01' ? { from } : {}),
        ...(to !== '9999-12-31' ? { to } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The list's sort as the server reads it: up to two server columns. */
export function serverSort(sort: readonly ListSort[] | undefined): {
  sort?: OrderSortDto;
  dir?: 'asc' | 'desc';
  sort2?: OrderSortDto;
  dir2?: 'asc' | 'desc';
} {
  const keys = (sort ?? []).filter((k) => SERVER_COLUMNS.has(k.col));
  const [a, b] = keys;
  return {
    ...(a ? { sort: a.col as OrderSortDto, dir: a.dir } : {}),
    ...(b ? { sort2: b.col as OrderSortDto, dir2: b.dir } : {}),
  };
}
