import type { FetchLike } from '@tm/tradestation';
import Decimal from 'decimal.js';

/**
 * A stateful fake of TradeStation's SIM for the SIM checklist (N965): one SIM
 * account, quotes, orders that fill or wait, replace, cancel, positions and
 * cash that follow fills, and a live address that may or may not accept the
 * SIM sign-in.
 */

export const FAKE_SIM_ACCOUNT = 'SIM2468001M';
const SIM = 'https://sim-api.tradestation.com/v3';
const LIVE = 'https://api.tradestation.com/v3';

interface Order {
  OrderID: string;
  AccountID: string;
  Status: string;
  OrderType: string;
  LimitPrice?: string;
  FilledPrice?: string;
  Legs: {
    Symbol: string;
    BuyOrSell: 'Buy' | 'Sell';
    QuantityOrdered: string;
    ExecQuantity: string;
    ExecutionPrice: string;
    QuantityRemaining: string;
  }[];
}

export interface FakeSimOptions {
  last?: string;
  /** Limit orders fill at once, whatever their price. */
  limitsFillAtOnce?: boolean;
  /** A replace answers with a new OrderID. */
  replaceGivesNewId?: boolean;
  /** The live address accepts the SIM sign-in. */
  liveAcceptsSimSignIn?: boolean;
  /** Sells are refused with this message. */
  refuseSells?: string;
  cash?: string;
}

export function fakeTradeStationSim(options: FakeSimOptions = {}) {
  const last = new Decimal(options.last ?? '600.00');
  const state = {
    orders: [] as Order[],
    held: new Decimal(0),
    cash: new Decimal(options.cash ?? '100000.00'),
    calls: [] as string[],
    liveCalls: [] as string[],
  };
  let next = 5000;
  const fill = (o: Order, at: Decimal) => {
    const leg = o.Legs[0]!;
    o.Status = 'FLL';
    o.FilledPrice = at.toFixed(2);
    leg.ExecQuantity = leg.QuantityOrdered;
    leg.ExecutionPrice = at.toFixed(2);
    leg.QuantityRemaining = '0';
    const q = new Decimal(leg.QuantityOrdered);
    if (leg.BuyOrSell === 'Buy') {
      state.held = state.held.plus(q);
      state.cash = state.cash.minus(q.times(at));
    } else {
      state.held = state.held.minus(q);
      state.cash = state.cash.plus(q.times(at));
    }
  };
  const fetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const auth = (init?.headers as Record<string, string>)?.authorization ?? '';
    if (url === 'https://signin.tradestation.com/oauth/token') {
      return Response.json({ access_token: 'at-sim', refresh_token: 'rt-sim', expires_in: 1200 });
    }
    if (!auth.startsWith('Bearer at-')) return Response.json({}, { status: 401 });
    if (url.startsWith(LIVE)) {
      state.liveCalls.push(`${method} ${url.slice(LIVE.length)}`);
      if (method !== 'GET') return Response.json({}, { status: 403 });
      if (!options.liveAcceptsSimSignIn) return Response.json({}, { status: 401 });
      return Response.json({
        Accounts: [
          { AccountID: '11223344', AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
          { AccountID: FAKE_SIM_ACCOUNT, AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
        ],
      });
    }
    if (!url.startsWith(SIM)) return Response.json({}, { status: 404 });
    const path = url.slice(SIM.length);
    state.calls.push(`${method} ${path}`);
    const acct = `/brokerage/accounts/${FAKE_SIM_ACCOUNT}`;
    if (path === '/brokerage/accounts') {
      return Response.json({
        Accounts: [
          { AccountID: FAKE_SIM_ACCOUNT, AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
        ],
      });
    }
    if (path.startsWith('/marketdata/quotes/')) {
      const symbol = path.split('/').pop()!;
      return Response.json({
        Quotes: [
          {
            Symbol: symbol,
            Last: last.toFixed(2),
            Bid: last.minus(0.01).toFixed(2),
            Ask: last.plus(0.01).toFixed(2),
          },
        ],
      });
    }
    if (path === '/orderexecution/orders' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      if (body.AccountID !== FAKE_SIM_ACCOUNT) {
        return Response.json(
          { Errors: [{ Error: 'FAILED', Message: 'Unknown account' }] },
          {
            status: 400,
          },
        );
      }
      if (body.TradeAction === 'SELL' && options.refuseSells) {
        return Response.json(
          { Errors: [{ Error: 'FAILED', Message: options.refuseSells }] },
          {
            status: 400,
          },
        );
      }
      const o: Order = {
        OrderID: String(next++),
        AccountID: FAKE_SIM_ACCOUNT,
        Status: 'ACK',
        OrderType: body.OrderType!,
        ...(body.LimitPrice ? { LimitPrice: body.LimitPrice } : {}),
        Legs: [
          {
            Symbol: body.Symbol!,
            BuyOrSell: body.TradeAction === 'BUY' ? 'Buy' : 'Sell',
            QuantityOrdered: body.Quantity!,
            ExecQuantity: '0',
            ExecutionPrice: '0',
            QuantityRemaining: body.Quantity!,
          },
        ],
      };
      state.orders.push(o);
      if (o.OrderType === 'Market') fill(o, last);
      else if (options.limitsFillAtOnce) fill(o, new Decimal(o.LimitPrice!));
      return Response.json({ Orders: [{ OrderID: o.OrderID, Message: 'Sent order' }] });
    }
    if (path.startsWith('/orderexecution/orders/')) {
      const id = path.split('/').pop()!;
      const o = state.orders.find((x) => x.OrderID === id);
      if (!o) return Response.json({ Message: 'No such order' }, { status: 404 });
      if (method === 'DELETE') {
        if (o.Status !== 'FLL') o.Status = 'CAN';
        return Response.json({ OrderID: id, Message: 'Cancel sent' });
      }
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        if (options.replaceGivesNewId) {
          o.Status = 'CAN';
          const n: Order = {
            ...o,
            OrderID: String(next++),
            Status: 'ACK',
            LimitPrice: body.LimitPrice!,
            Legs: o.Legs.map((l) => ({ ...l })),
          };
          state.orders.push(n);
          return Response.json({ OrderID: n.OrderID, Message: 'Replaced' });
        }
        o.LimitPrice = body.LimitPrice!;
        return Response.json({ OrderID: o.OrderID, Message: 'Replaced' });
      }
    }
    if (path.startsWith(`${acct}/orders/`)) {
      const ids = path.split('/').pop()!.split(',');
      return Response.json({ Orders: state.orders.filter((o) => ids.includes(o.OrderID)) });
    }
    if (path === `${acct}/orders`) return Response.json({ Orders: state.orders });
    if (path === `${acct}/positions`) {
      return Response.json({
        Positions: state.held.isZero()
          ? []
          : [
              {
                AccountID: FAKE_SIM_ACCOUNT,
                Symbol: 'SPY',
                LongShort: 'Long',
                Quantity: state.held.toString(),
              },
            ],
      });
    }
    if (path === `${acct}/balances`) {
      return Response.json({
        Balances: [
          {
            AccountID: FAKE_SIM_ACCOUNT,
            AccountType: 'Margin',
            CashBalance: state.cash.toFixed(2),
            BuyingPower: state.cash.times(4).toFixed(2),
          },
        ],
      });
    }
    return Response.json({}, { status: 404 });
  };
  return { fetch, state };
}
