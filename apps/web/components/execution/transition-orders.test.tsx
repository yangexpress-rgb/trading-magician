import type { OrderRowDto } from '@tm/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TransitionsTable } from '@/components/strategy/machine-report';
import { traded, TransitionOrders, TransitionOrdersList } from './transition-orders';

/** A state machine's orders under its transitions on the execution page (N646). */

const order = (o: Partial<OrderRowDto>): OrderRowDto =>
  ({
    id: 'o',
    cycleId: 'c2',
    cycleSeq: 2,
    phase: 'entry',
    legLabel: 'Rebalance to BEAR: buy SQQQ',
    symbol: 'SQQQ',
    side: 'buy',
    quantity: '64',
    filledQuantity: '0',
    orderType: 'market',
    state: 'ready',
    averagePrice: null,
    reason: null,
    createdAt: '2026-12-08T14:30:00.000Z',
    ...o,
  }) as OrderRowDto;

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const none = () => undefined;

describe('orders under a state-machine transition', () => {
  it('a switch that traded shows every leg of its rebalance, sells first as placed', () => {
    const html = renderToStaticMarkup(
      <TransitionOrdersList
        label="Orders of the switch"
        onOpen={none}
        load={{
          orders: [
            order({ id: 'b', side: 'buy', symbol: 'SQQQ', quantity: '64' }),
            order({
              id: 's',
              side: 'sell',
              symbol: 'TQQQ',
              quantity: '40',
              filledQuantity: '40',
              state: 'filled',
              averagePrice: '71.2',
              createdAt: '2026-12-08T14:29:00.000Z',
            }),
          ],
        }}
      />,
    );
    const t = text(html);
    expect(t.indexOf('Sell 40 TQQQ')).toBeGreaterThanOrEqual(0);
    expect(t.indexOf('Sell 40 TQQQ')).toBeLessThan(t.indexOf('Buy 64 SQQQ'));
    expect(t).toContain('40 of 40 filled · Market · average fill $71.20');
    expect(t).toContain('0 of 64 filled · Market');
    // Each order opens Order details.
    expect(html.match(/<button/g)?.length).toBe(2);
  });

  it('a switch with no orders says "No orders", without loading anything', () => {
    const t = { cycleId: null, outcome: 'switched_no_orders' };
    expect(traded(t)).toBe(false);
    expect(
      text(renderToStaticMarkup(<TransitionOrders transition={t} label="x" onOpen={none} />)),
    ).toBe('No orders');
    expect(traded({ cycleId: null, outcome: 'superseded' })).toBe(false);
    expect(traded({ cycleId: 'c1', outcome: 'rebalancing' })).toBe(true);
  });

  it('a cycle with no orders stored says "No orders", never an empty table', () => {
    const html = renderToStaticMarkup(
      <TransitionOrdersList label="x" onOpen={none} load={{ orders: [] }} />,
    );
    expect(text(html)).toBe('No orders');
    expect(html).not.toContain('<table');
  });

  it('loading and failure follow the cycle record dialog', () => {
    expect(
      text(renderToStaticMarkup(<TransitionOrdersList label="x" onOpen={none} load={null} />)),
    ).toBe('Loading orders…');
    expect(
      text(
        renderToStaticMarkup(
          <TransitionOrdersList label="x" onOpen={none} load={{ error: 'could not be loaded' }} />,
        ),
      ),
    ).toContain('could not be loaded');
  });

  it('the transitions table puts each transition’s orders on a line under it, and only when asked', () => {
    const rows = [
      {
        key: 1,
        kind: 'start' as const,
        on: '2026-12-04',
        fromStateId: null,
        toStateId: 'BEAR',
        rowId: null,
        why: [],
        entered: null,
        outcome: 'rebalancing',
        attempts: 1,
      },
    ];
    const props = {
      transitions: rows,
      name: (id: string | null) => id ?? '',
      machine: null,
      symbol: none,
    };
    const plain = renderToStaticMarkup(<TransitionsTable {...props} rowAndState />);
    expect(plain).not.toContain('data-own-label');
    const withOrders = renderToStaticMarkup(
      <TransitionsTable {...props} rowAndState below={() => <span>ORDERS-HERE</span>} />,
    );
    expect(withOrders).toContain('colSpan="7"');
    expect(text(withOrders)).toMatch(/Start in BEAR .* Orders ORDERS-HERE/);
  });
});
