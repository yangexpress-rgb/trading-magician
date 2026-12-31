import {
  beginSend,
  linkedSends,
  markSendNotSent,
  markSendRefused,
  markSendSent,
  recordedFill,
  withTenant,
  type AccountRouting,
  type Database,
} from '@tm/db';
import {
  BrokerRejectedError,
  BrokerUnavailableError,
  type BrokerAccountBalance,
  type BrokerAdapter,
  type BrokerOpenOrder,
  type BrokerOrderRequest,
  type BrokerOrderSnapshot,
  type BrokerOrderUpdate,
  type BrokerPosition,
} from '@tm/domain';
import {
  cancelOrder,
  filledSoFar,
  isDone,
  orderedQuantity,
  orderKind,
  placeOrder,
  readBalances,
  readOrders,
  readOrdersById,
  readPositions,
  TradeStationAuthError,
  TradeStationBudgetFullError,
  TradeStationRateLimitError,
  type TradeStationClient,
  type TradeStationOrder,
  type TradeStationOrderRequest,
} from '@tm/tradestation';
import Decimal from 'decimal.js';

/**
 * Orders on a TradeStation account (N959, ADR 0242): SIM first, and the
 * same code for live once the live switch and the safeguards allow it.
 *
 * TradeStation keeps no client order id. So every order is written down
 * first (a send record, committed on its own), sent, and its OrderID linked
 * after. If the answer is lost, the record stays `sending`: the next try
 * looks for that order among the account's orders (same symbol, side and
 * quantity, opened after the record, not linked to anything else). One such
 * order is linked; none or several hold the order, and nothing is sent again.
 *
 * TradeStation reports running totals per order (quantity filled, average
 * price), not single fills. A new fill is the difference from what the app
 * already recorded on that order, named by the running total, so reading the
 * same order twice never counts a fill twice.
 *
 * Orders the app did not send (the owner's own trades) are not reported here;
 * the safeguards step lists them.
 */

/** How long a lost answer may take to show up among the account's orders before it holds. */
const MATCH_GRACE_MS = 2 * 60_000;

export interface TradeStationAdapterOptions {
  client: TradeStationClient;
  /** Its own connection: a send record must be committed before the order goes. */
  db: Database;
  userId: string;
  account: AccountRouting;
  instrumentIdFor: (symbol: string) => Promise<string | undefined>;
  now: () => Date;
}

/** Never sent: the request did not leave, or TradeStation turned it away before reading it. */
function neverLeft(error: unknown): boolean {
  return (
    error instanceof TradeStationBudgetFullError ||
    error instanceof TradeStationRateLimitError ||
    error instanceof TradeStationAuthError ||
    (error instanceof Error && error.name === 'NotSignedInError')
  );
}

export function toTradeStationOrder(
  request: BrokerOrderRequest,
  externalId: string,
): TradeStationOrderRequest {
  if (request.assetClass === 'option') {
    throw new BrokerRejectedError('unsupported', 'TradeStation options come in a later step');
  }
  if (request.short) {
    throw new BrokerRejectedError('unsupported', 'Short stock is off on this TradeStation account');
  }
  if (request.extendedHours || request.atOpen) {
    throw new BrokerRejectedError(
      'unsupported',
      'TradeStation orders here are for the regular session only',
    );
  }
  if (request.timeInForce !== 'day') {
    throw new BrokerRejectedError('unsupported', 'TradeStation orders here are DAY orders only');
  }
  const quantity = new Decimal(request.quantity);
  if (!quantity.isInteger() || quantity.lte(0)) {
    throw new BrokerRejectedError('quantity', 'TradeStation takes whole shares only');
  }
  const base = {
    AccountID: externalId,
    Symbol: request.symbol,
    Quantity: quantity.toFixed(0),
    TradeAction: request.direction === 'buy' ? ('BUY' as const) : ('SELL' as const),
    TimeInForce: { Duration: 'DAY' as const },
    Route: 'Intelligent',
  };
  switch (request.orderType) {
    case 'market':
      return { ...base, OrderType: 'Market' };
    case 'limit':
      if (!request.limitPrice)
        throw new BrokerRejectedError('price', 'A limit order needs a price');
      return { ...base, OrderType: 'Limit', LimitPrice: request.limitPrice };
    default:
      throw new BrokerRejectedError(
        'unsupported',
        `TradeStation orders here are market or limit, not ${request.orderType}`,
      );
  }
}

/**
 * The fill since what the app recorded: TradeStation's running total and
 * average price, less the app's recorded quantity and cost. Undefined when
 * nothing new has filled.
 */
export function newFill(
  total: { quantity: string; price: string },
  before: { quantity: string; averagePrice: string | null } | undefined,
): { quantity: string; price: string } | undefined {
  const totalQty = new Decimal(total.quantity || '0');
  const beforeQty = new Decimal(before?.quantity ?? '0');
  const added = totalQty.minus(beforeQty);
  if (added.lte(0)) return undefined;
  const cost = totalQty.mul(total.price || '0').minus(beforeQty.mul(before?.averagePrice ?? '0'));
  const price = cost.gt(0) ? cost.div(added) : new Decimal(total.price || '0');
  return { quantity: added.toString(), price: price.toDecimalPlaces(6).toString() };
}

const sideOf = (o: TradeStationOrder) => (o.Legs?.[0]?.BuyOrSell === 'Sell' ? 'sell' : 'buy');

export function createTradeStationAdapter(options: TradeStationAdapterOptions): BrokerAdapter {
  const { client, db, userId, account, now } = options;
  const externalId = account.externalId;
  if (!externalId) throw new BrokerUnavailableError(`${account.nickname} has no account number`);
  const number: string = externalId;
  const tenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { userId }, fn);

  async function updatesFor(
    orders: readonly TradeStationOrder[],
    linked: ReadonlyMap<string, string>,
  ): Promise<BrokerOrderUpdate[]> {
    const out: BrokerOrderUpdate[] = [];
    for (const o of orders) {
      const clientOrderId = linked.get(o.OrderID);
      if (!clientOrderId) continue;
      const at = o.ClosedDateTime ?? o.OpenedDateTime ?? now().toISOString();
      const base = { brokerOrderId: o.OrderID, clientOrderId, rawStatus: o.Status ?? '', at };
      const kind = orderKind(o.Status);
      if (kind !== 'pending') {
        out.push({
          ...base,
          eventId: `${o.OrderID}:accepted`,
          kind: 'accepted',
          at: o.OpenedDateTime ?? at,
        });
      }
      const filled = filledSoFar(o);
      if (new Decimal(filled.quantity || '0').gt(0)) {
        const before = await tenant((tx) => recordedFill(tx, account.accountId, o.OrderID));
        const fill = newFill(filled, before);
        if (fill) {
          out.push({
            ...base,
            eventId: `${o.OrderID}:fill:${new Decimal(filled.quantity).toString()}`,
            kind: 'fill',
            // The commission comes with the fee activities, as for Alpaca (ADR 0149).
            fill: { ...fill, fee: '0' },
          });
        }
      }
      if (kind === 'canceled' || kind === 'rejected' || kind === 'expired') {
        out.push({
          ...base,
          eventId: `${o.OrderID}:${kind}`,
          kind,
          ...((o.RejectReason ?? o.StatusDescription)
            ? { reason: (o.RejectReason ?? o.StatusDescription ?? '').slice(0, 300) }
            : {}),
        });
      }
    }
    return out;
  }

  /** A lost answer: find the order it made, if exactly one fits. */
  async function match(send: {
    id: string;
    symbol: string;
    side: string;
    quantity: string;
    createdAt: Date;
  }): Promise<string | undefined> {
    const [orders, linked] = await Promise.all([
      readOrders(client, number),
      tenant((tx) => linkedSends(tx, account.accountId)),
    ]);
    const after = send.createdAt.getTime() - 5_000;
    const fits = orders.filter(
      (o) =>
        !linked.has(o.OrderID) &&
        o.Legs?.[0]?.Symbol === send.symbol &&
        sideOf(o) === send.side &&
        new Decimal(orderedQuantity(o)).eq(send.quantity) &&
        (o.OpenedDateTime ? Date.parse(o.OpenedDateTime) >= after : false),
    );
    return fits.length === 1 ? fits[0]?.OrderID : undefined;
  }

  return {
    id: 'tradestation',
    capabilities: {
      orderTypes: ['market', 'limit'],
      timeInForce: ['day'],
      extendedHours: false,
      fractionalQuantities: false,
      shortSelling: false,
      atomicMultiLeg: false,
    },

    async submitOrder(request) {
      const order = toTradeStationOrder(request, externalId);
      const { send, fresh } = await tenant((tx) =>
        beginSend(tx, {
          userId,
          accountId: account.accountId,
          clientOrderId: request.clientOrderId,
          symbol: order.Symbol,
          side: request.direction,
          quantity: order.Quantity,
        }),
      );
      if (!fresh) {
        if (send.state === 'sent' && send.brokerOrderId)
          return { brokerOrderId: send.brokerOrderId };
        if (send.state === 'refused') {
          throw new BrokerRejectedError(
            'refused',
            send.message ?? 'TradeStation refused the order',
          );
        }
        // sending: an earlier answer was lost.
        const found = await match(send);
        if (found) {
          await tenant((tx) => markSendSent(tx, send.id, found, now()));
          return { brokerOrderId: found };
        }
        const waited = now().getTime() - send.createdAt.getTime();
        throw new BrokerUnavailableError(
          waited < MATCH_GRACE_MS
            ? 'TradeStation has not shown this order yet; it is not sent again'
            : 'This order may be at TradeStation but cannot be matched; it is held, not sent again',
        );
      }
      let result;
      try {
        result = await placeOrder(client, order);
      } catch (error) {
        if (neverLeft(error)) {
          await tenant((tx) =>
            markSendNotSent(tx, send.id, error instanceof Error ? error.name : 'not sent'),
          );
          throw new BrokerUnavailableError('TradeStation could not be asked just now');
        }
        // The answer was lost: the record stays `sending`, and the next try matches it.
        throw new BrokerUnavailableError(
          'TradeStation did not answer; the order is checked before anything is sent again',
        );
      }
      if (!result.placed) {
        await tenant((tx) => markSendRefused(tx, send.id, result.message));
        throw new BrokerRejectedError('refused', `TradeStation: ${result.message}`);
      }
      await tenant((tx) => markSendSent(tx, send.id, result.orderId, now()));
      return { brokerOrderId: result.orderId };
    },

    async cancelOrder(_accountId, brokerOrderId) {
      await cancelOrder(client, brokerOrderId);
    },

    async updates(_accountId, _cursor) {
      const [orders, linked] = await Promise.all([
        readOrders(client, externalId),
        tenant((tx) => linkedSends(tx, account.accountId)),
      ]);
      return { updates: await updatesFor(orders, linked), cursor: undefined };
    },

    async orderUpdates(_accountId, brokerOrderId) {
      const [orders, linked] = await Promise.all([
        readOrdersById(client, externalId, [brokerOrderId]),
        tenant((tx) => linkedSends(tx, account.accountId, [brokerOrderId])),
      ]);
      return updatesFor(orders, linked);
    },

    async orderSnapshot(_accountId, brokerOrderId): Promise<BrokerOrderSnapshot> {
      const [o] = await readOrdersById(client, externalId, [brokerOrderId]);
      if (!o) throw new BrokerUnavailableError('TradeStation did not return that order');
      return {
        status: o.Status ?? '',
        terminal: isDone(o),
        quantity: orderedQuantity(o),
        filledQuantity: filledSoFar(o).quantity,
        ...(o.Duration ? { timeInForce: o.Duration } : {}),
      };
    },

    async positions(): Promise<BrokerPosition[]> {
      const rows = await readPositions(client, [externalId]);
      const out: BrokerPosition[] = [];
      for (const p of rows) {
        if (p.AssetType && p.AssetType !== 'STOCK') continue;
        const instrumentId = await options.instrumentIdFor(p.Symbol);
        if (!instrumentId) continue;
        const quantity = new Decimal(p.Quantity || '0');
        out.push({
          instrumentId,
          symbol: p.Symbol,
          quantity: (p.LongShort === 'Short' ? quantity.abs().neg() : quantity).toString(),
          averageCost: p.AveragePrice,
          ...(p.MarketValue ? { marketValue: p.MarketValue } : {}),
          ...(p.Last ? { price: p.Last } : {}),
        });
      }
      return out;
    },

    async openOrders(): Promise<BrokerOpenOrder[]> {
      const [orders, linked] = await Promise.all([
        readOrders(client, externalId),
        tenant((tx) => linkedSends(tx, account.accountId)),
      ]);
      return orders
        .filter((o) => !isDone(o))
        .map((o) => {
          const done = new Decimal(filledSoFar(o).quantity || '0');
          return {
            brokerOrderId: o.OrderID,
            // The owner's own orders carry no client order id.
            clientOrderId: linked.get(o.OrderID) ?? '',
            symbol: o.Legs?.[0]?.Symbol ?? '',
            side: sideOf(o),
            assetClass: 'equity' as const,
            quantityLeft: new Decimal(orderedQuantity(o)).minus(done).toString(),
            ...(o.LimitPrice ? { limitPrice: o.LimitPrice } : {}),
            ...(o.StopPrice ? { stopPrice: o.StopPrice } : {}),
            submittedAt: o.OpenedDateTime ?? now().toISOString(),
          };
        });
    },

    async account(): Promise<BrokerAccountBalance | undefined> {
      const [b] = await readBalances(client, [externalId]);
      if (!b) return undefined;
      // Spending reads cash, never buying power (v5): buying power is shown, not used.
      return {
        currency: 'USD',
        cash: b.CashBalance ?? '0',
        ...(b.UnclearedDeposit ? { unclearedDeposits: b.UnclearedDeposit } : {}),
        equity: b.Equity ?? '0',
        margin: b.AccountType === 'Margin',
        ...(b.BuyingPower ? { buyingPower: b.BuyingPower } : {}),
        ...(b.MarketValue ? { longMarketValue: b.MarketValue } : {}),
        balanceAsOf: now().toISOString(),
      };
    },
  };
}
