import type { TradeStationClient } from './client';

/**
 * TradeStation orders (v3, ADR 0242). Stocks and ETFs only: market and limit
 * orders, DAY in the regular session, buy and sell (v5 design). TradeStation
 * keeps no client order id, so the caller records each send before it goes
 * and links TradeStation's OrderID to it (the worker's send records).
 */

export type TradeStationOrderType = 'Market' | 'Limit' | 'StopMarket' | 'StopLimit';
export type TradeStationTradeAction = 'BUY' | 'SELL' | 'SELLSHORT' | 'BUYTOCOVER';

export interface TradeStationOrderRequest {
  AccountID: string;
  Symbol: string;
  Quantity: string;
  OrderType: TradeStationOrderType;
  TradeAction: TradeStationTradeAction;
  TimeInForce: { Duration: 'DAY' | 'GTC' | 'IOC' | 'FOK' | 'OPG' };
  Route: string;
  LimitPrice?: string;
  StopPrice?: string;
}

interface PlaceAnswer {
  Orders?: { OrderID?: string; Message?: string; Error?: string }[];
  Errors?: { OrderID?: string; Error?: string; Message?: string }[];
  Message?: string;
  Error?: string;
}

export type PlaceResult = { placed: true; orderId: string } | { placed: false; message: string };

/**
 * Places one order. A refusal TradeStation states comes back as `placed:
 * false`; anything else that fails (a lost connection, a 5xx) throws, and the
 * order's outcome is then unknown.
 */
export async function placeOrder(
  client: TradeStationClient,
  order: TradeStationOrderRequest,
): Promise<PlaceResult> {
  const { status, body } = await client.answer<PlaceAnswer>(
    'POST',
    '/orderexecution/orders',
    order,
  );
  const placed = body?.Orders?.find((o) => o.OrderID && !o.Error);
  if (status < 300 && placed?.OrderID) return { placed: true, orderId: placed.OrderID };
  const error = body?.Errors?.[0] ?? body?.Orders?.find((o) => o.Error);
  const message = error?.Message ?? body?.Message ?? `TradeStation refused the order (${status})`;
  if (status < 300 && !error) {
    // A 2xx with no order id and no reason: treat as unknown, never as refused.
    throw new Error('TradeStation answered without an order id');
  }
  return { placed: false, message: message.slice(0, 300) };
}

export async function cancelOrder(client: TradeStationClient, orderId: string): Promise<void> {
  assertOrderId(orderId);
  const { status, body } = await client.answer<{ Error?: string; Message?: string }>(
    'DELETE',
    `/orderexecution/orders/${orderId}`,
    undefined,
  );
  // A cancel of an order that is already done is not an error here: its update says so.
  if (status >= 300 && status !== 400 && status !== 404) {
    throw new Error(body?.Message ?? `TradeStation refused the cancel (${status})`);
  }
}

export interface TradeStationOrderLeg {
  Symbol?: string;
  BuyOrSell?: 'Buy' | 'Sell';
  ExecQuantity?: string;
  ExecutionPrice?: string;
  QuantityOrdered?: string;
  QuantityRemaining?: string;
}

export interface TradeStationOrder {
  OrderID: string;
  AccountID?: string;
  Status?: string;
  StatusDescription?: string;
  OrderType?: string;
  Duration?: string;
  LimitPrice?: string;
  StopPrice?: string;
  OpenedDateTime?: string;
  ClosedDateTime?: string;
  CommissionFee?: string;
  RejectReason?: string;
  FilledPrice?: string;
  Legs?: TradeStationOrderLeg[];
}

function assertOrderId(id: string) {
  if (!/^[A-Za-z0-9-]{1,40}$/.test(id)) throw new Error('Not a TradeStation order id');
}

function assertAccountId(id: string) {
  if (!/^[A-Za-z0-9]+$/.test(id)) throw new Error('Account numbers must be letters and digits');
}

/** Today's orders and the ones still open, for one account. */
export async function readOrders(
  client: TradeStationClient,
  accountId: string,
): Promise<TradeStationOrder[]> {
  assertAccountId(accountId);
  const body = await client.get<{ Orders?: TradeStationOrder[] }>(
    `/brokerage/accounts/${accountId}/orders`,
  );
  return body.Orders ?? [];
}

/** Some orders by id, open or done, for one account. */
export async function readOrdersById(
  client: TradeStationClient,
  accountId: string,
  orderIds: readonly string[],
): Promise<TradeStationOrder[]> {
  assertAccountId(accountId);
  if (orderIds.length === 0) return [];
  orderIds.forEach(assertOrderId);
  const body = await client.get<{ Orders?: TradeStationOrder[] }>(
    `/brokerage/accounts/${accountId}/orders/${orderIds.join(',')}`,
  );
  return body.Orders ?? [];
}

export type TradeStationOrderKind = 'pending' | 'accepted' | 'canceled' | 'rejected' | 'expired';

const CANCELED = new Set(['CAN', 'OUT', 'TSC', 'SCN', 'BRC']);
const REJECTED = new Set(['REJ']);
const EXPIRED = new Set(['EXP']);
/** Received but not yet working at the exchange. */
const PENDING = new Set(['REC', 'PLA', 'OSO', 'DON', 'CND', 'STT']);

/**
 * What a status code means for the app's order record. Fills are read from
 * the legs, not from the code: FLL and FLP are "accepted" here. A code this
 * table does not know stays open (accepted), never closed by guess. RJC and
 * RJR are a refused cancel or replace: the order itself still works.
 */
export function orderKind(status: string | undefined): TradeStationOrderKind {
  const code = (status ?? '').toUpperCase();
  if (CANCELED.has(code)) return 'canceled';
  if (REJECTED.has(code)) return 'rejected';
  if (EXPIRED.has(code)) return 'expired';
  if (PENDING.has(code)) return 'pending';
  return 'accepted';
}

export function isDone(order: TradeStationOrder): boolean {
  const kind = orderKind(order.Status);
  return kind === 'canceled' || kind === 'rejected' || kind === 'expired' || order.Status === 'FLL';
}

/** Filled so far: quantity and average price, from the order's legs (one leg for stocks). */
export function filledSoFar(order: TradeStationOrder): { quantity: string; price: string } {
  const leg = order.Legs?.[0];
  const quantity = leg?.ExecQuantity ?? '0';
  const price = leg?.ExecutionPrice ?? order.FilledPrice ?? '0';
  return { quantity, price };
}

export function orderedQuantity(order: TradeStationOrder): string {
  return order.Legs?.[0]?.QuantityOrdered ?? '0';
}

export type ReplaceResult =
  { replaced: true; orderId: string } | { replaced: false; message: string };

/**
 * Changes a working limit order's price (N965: the SIM checklist asks whether
 * the OrderID survives a replace). The answer's OrderID is returned as given.
 */
export async function replaceLimitPrice(
  client: TradeStationClient,
  orderId: string,
  limitPrice: string,
): Promise<ReplaceResult> {
  assertOrderId(orderId);
  if (!/^\d+(\.\d{1,4})?$/.test(limitPrice)) throw new Error('Not a price');
  const { status, body } = await client.answer<PlaceAnswer & { OrderID?: string }>(
    'PUT',
    `/orderexecution/orders/${orderId}`,
    { LimitPrice: limitPrice },
  );
  const id = body?.OrderID ?? body?.Orders?.find((o) => o.OrderID && !o.Error)?.OrderID;
  if (status < 300 && id) return { replaced: true, orderId: id };
  const error = body?.Errors?.[0] ?? body?.Orders?.find((o) => o.Error);
  return {
    replaced: false,
    message: (
      error?.Message ??
      body?.Message ??
      `TradeStation refused the replace (${status})`
    ).slice(0, 300),
  };
}
