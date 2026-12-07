import type { AlpacaOrder } from '@tm/alpaca';

/**
 * N647: the broker's own status of each order, logged when it changes, so an
 * order's minutes at the broker (pending_new → accepted → new → partially_filled
 * → filled / canceled / expired) can be read back from the worker log. The
 * adapter reports every order it reads; this keeps the last status and filled
 * quantity seen per order and logs `order.broker_status` on a change.
 */
const MAX_TRACKED = 5_000;
/** An order already ended this long before the worker first saw it is noted silently. */
const OLD_TERMINAL_MS = 10 * 60_000;
const TERMINAL = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced', 'done_for_day']);

export interface OrderStatusLogger {
  info: (o: object, msg: string) => void;
}

export function orderStatusLog(
  logger: OrderStatusLogger,
  now: () => Date = () => new Date(),
): (o: AlpacaOrder) => void {
  const seen = new Map<string, string>();
  return (o) => {
    const key = `${o.status}|${o.filled_qty || '0'}`;
    const before = seen.get(o.id);
    if (before === key) return;
    seen.delete(o.id);
    seen.set(o.id, key);
    if (seen.size > MAX_TRACKED) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    // After a restart the poll lists recent orders long finished: nothing changed for them.
    if (
      before === undefined &&
      TERMINAL.has(o.status) &&
      now().getTime() - Date.parse(o.updated_at) > OLD_TERMINAL_MS
    )
      return;
    const [prevStatus, prevFilled] = before?.split('|') ?? [];
    logger.info(
      {
        event: 'order.broker_status',
        brokerOrderId: o.id,
        clientOrderId: o.client_order_id,
        symbol: o.symbol,
        side: o.side,
        type: o.type,
        timeInForce: o.time_in_force,
        qty: o.qty,
        status: o.status,
        filledQty: o.filled_qty,
        filledAvgPrice: o.filled_avg_price,
        previousStatus: prevStatus,
        previousFilledQty: prevFilled,
        createdAt: o.created_at,
        submittedAt: o.submitted_at,
        updatedAt: o.updated_at,
        filledAt: o.filled_at,
        canceledAt: o.canceled_at,
        expiredAt: o.expired_at,
      },
      'broker order status changed',
    );
  };
}
