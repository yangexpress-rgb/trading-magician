'use client';

import type { OrderRowDto } from '@tm/contracts';
import { Alert, Badge } from '@tm/ui';
import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { formatPrice, ORDER_STATE } from '@/lib/order-text';
import { ORDER_TYPE_LABELS, SIDE_LABELS } from '@/lib/strategy-text';
import { Ticker } from '@/components/ticker/ticker';

/**
 * A state machine's transition with the orders it placed (N646): the cycle's
 * orders, read the way the cycle record dialog reads them (orders by cycle).
 * Display only: nothing is recorded or recomputed.
 */

/** No cycle was opened: superseded before it traded, or switched with no orders. */
export const traded = (t: { cycleId: string | null; outcome: string }) =>
  t.cycleId !== null && t.outcome !== 'switched_no_orders' && t.outcome !== 'superseded';

type Load = { orders: OrderRowDto[] } | { error: string } | null;

/** Loads one transition's cycle orders; nothing is fetched for a transition that placed none. */
export function useCycleOrders(cycleId: string | null, enabled: boolean): Load {
  const [load, setLoad] = useState<Load>(null);
  useEffect(() => {
    if (!cycleId || !enabled) return;
    let live = true;
    setLoad(null);
    apiClient.orders.list({ view: 'all', cycleId, limit: 200 }).then(
      (r) => live && setLoad({ orders: r.orders }),
      () =>
        live &&
        setLoad({ error: "This transition's orders could not be loaded. Try again in a moment." }),
    );
    return () => {
      live = false;
    };
  }, [cycleId, enabled]);
  return load;
}

/** A transition's orders under it: a loader for those with a cycle, "No orders" for the rest. */
export function TransitionOrders({
  transition,
  label,
  onOpen,
}: {
  transition: { cycleId: string | null; outcome: string };
  /** Names the list for screen readers, e.g. "Orders of Start in BEAR". */
  label: string;
  onOpen: (orderId: string) => void;
}) {
  const has = traded(transition);
  const load = useCycleOrders(transition.cycleId, has);
  return <TransitionOrdersList load={has ? load : { orders: [] }} label={label} onOpen={onOpen} />;
}

/** The list itself (N646): every order of the cycle in placement order, each opening Order details. */
export function TransitionOrdersList({
  load,
  label,
  onOpen,
}: {
  load: Load;
  label: string;
  onOpen: (orderId: string) => void;
}) {
  if (load === null) return <p className="text-sm text-ink-muted">Loading orders…</p>;
  if ('error' in load) return <Alert>{load.error}</Alert>;
  if (load.orders.length === 0) return <p className="text-sm text-ink-muted">No orders</p>;
  const orders = [...load.orders].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <ul className="space-y-1 text-sm" aria-label={label}>
      {orders.map((o) => {
        const s = ORDER_STATE[o.state];
        return (
          <li key={o.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <button
              type="button"
              className="text-left font-medium underline decoration-dotted underline-offset-2"
              onClick={() => onOpen(o.id)}
            >
              {SIDE_LABELS[o.side as keyof typeof SIDE_LABELS] ?? o.side} {o.quantity}{' '}
              <Ticker symbol={o.symbol} />
            </button>
            <span className="text-ink-muted">
              {o.filledQuantity} of {o.quantity} filled ·{' '}
              {ORDER_TYPE_LABELS[o.orderType as keyof typeof ORDER_TYPE_LABELS] ?? o.orderType}
              {o.averagePrice ? ` · average fill ${formatPrice(o.averagePrice)}` : ''}
            </span>
            <Badge tone={s.tone}>{s.label}</Badge>
            {o.reason && <span className="w-full text-xs text-ink-muted">{o.reason}</span>}
          </li>
        );
      })}
    </ul>
  );
}
