import { describe, expect, it } from 'vitest';
import { orderStatusLog } from './order-status-log';

/** N647: Alpaca's order statuses are logged when they change, once each. */
describe('broker order status log', () => {
  const order = (status: string, filled = '0', updated = '2026-12-07T14:30:31Z') =>
    ({
      id: 'b-1',
      client_order_id: 'intent-1',
      symbol: 'SQQQ',
      side: 'buy',
      type: 'market',
      time_in_force: 'day',
      qty: '86',
      status,
      filled_qty: filled,
      filled_avg_price: filled === '0' ? null : '46.98',
      created_at: '2026-12-07T14:30:17Z',
      submitted_at: '2026-12-07T14:30:34Z',
      updated_at: updated,
      filled_at: null,
      canceled_at: null,
      expired_at: null,
    }) as never;

  it('logs each change of status or filled quantity, not repeats', () => {
    const logs: Record<string, unknown>[] = [];
    const seen = orderStatusLog(
      { info: (o) => logs.push(o as Record<string, unknown>) },
      () => new Date('2026-12-07T14:35:00Z'),
    );
    seen(order('pending_new'));
    seen(order('pending_new'));
    seen(order('accepted'));
    seen(order('new'));
    seen(order('partially_filled', '32'));
    seen(order('partially_filled', '32'));
    seen(order('canceled', '32'));
    expect(logs.map((l) => [l.status, l.filledQty, l.previousStatus])).toEqual([
      ['pending_new', '0', undefined],
      ['accepted', '0', 'pending_new'],
      ['new', '0', 'accepted'],
      ['partially_filled', '32', 'new'],
      ['canceled', '32', 'partially_filled'],
    ]);
    expect(logs[0]).toMatchObject({ event: 'order.broker_status', clientOrderId: 'intent-1' });
  });

  it('says nothing of an order long finished when first seen (after a restart)', () => {
    const logs: unknown[] = [];
    const seen = orderStatusLog(
      { info: (o) => logs.push(o) },
      () => new Date('2026-12-07T16:00:00Z'),
    );
    seen(order('filled', '86', '2026-12-07T14:31:00Z'));
    expect(logs).toEqual([]);
    seen(order('filled', '86', '2026-12-07T15:55:00Z'));
    expect(logs).toEqual([]);
  });
});
