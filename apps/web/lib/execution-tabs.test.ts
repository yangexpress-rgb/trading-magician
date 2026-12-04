import { describe, expect, it } from 'vitest';
import { executionPath, ordersRedirect, tabOf } from './execution-tabs';

const RUN = '6ab951f4-8fa4-4be9-9c7c-6789e091fafd';

describe('ordersRedirect', () => {
  it('sends filtered links to the Orders tab with every parameter kept', () => {
    expect(ordersRedirect(new URLSearchParams(`strategy=${RUN}&view=closed`))).toBe(
      `/execution/orders?strategy=${RUN}&view=closed`,
    );
    expect(ordersRedirect(new URLSearchParams(`account=${RUN}`))).toBe(
      `/execution/orders?account=${RUN}`,
    );
  });

  it('sends a just-started link to Strategies, and a plain link to the default tab', () => {
    expect(ordersRedirect(new URLSearchParams(`started=${RUN}`))).toBe(
      `/execution/strategies?started=${RUN}`,
    );
    expect(ordersRedirect(new URLSearchParams(''))).toBe('/execution/strategies');
  });
});

describe('tabOf', () => {
  it('reads the tab from the path', () => {
    expect(tabOf('/execution/orders')).toBe('orders');
    expect(tabOf('/execution/positions?strategy=x')).toBe('positions');
    expect(tabOf('/execution/cycles?strategy=x')).toBe('cycles');
    expect(tabOf('/execution')).toBe('strategies');
    expect(tabOf('/execution/nope')).toBe('strategies');
    expect(executionPath('orders', '?view=working')).toBe('/execution/orders?view=working');
  });
});
