import { describe, expect, it } from 'vitest';
import { moveColumn, resolveLayout, sameLayout, shownLayout, systemLayout } from './list-layout';
import type { ListColumn } from './list-table';

const col = (id: string, hidden = false): ListColumn<unknown> => ({
  id,
  label: id,
  cell: () => id,
  ...(hidden ? { hidden } : {}),
});
const registry = [col('a'), col('b'), col('c', true)];

describe('list layouts (N590)', () => {
  it('System default is the registry: its order and visibility, no widths', () => {
    expect(systemLayout(registry)).toEqual([
      { id: 'a', visible: true },
      { id: 'b', visible: true },
      { id: 'c', visible: false },
    ]);
    expect(resolveLayout(registry, undefined)).toEqual(systemLayout(registry));
  });

  it('keeps the saved order, adds new columns visible at the end, drops gone ones', () => {
    const saved = [
      { id: 'b', visible: true, width: 200 },
      { id: 'gone', visible: true },
      { id: 'a', visible: false },
    ];
    const layout = resolveLayout(registry, saved);
    expect(layout).toEqual([
      { id: 'b', visible: true, width: 200 },
      { id: 'a', visible: false },
      { id: 'c', visible: true },
    ]);
    expect(shownLayout(layout)).toEqual({ order: ['b', 'c'], widths: { b: 200 } });
  });

  it('moves a column and compares layouts', () => {
    const l = systemLayout(registry);
    expect(moveColumn(l, 2, 0).map((c) => c.id)).toEqual(['c', 'a', 'b']);
    expect(moveColumn(l, 0, 5).map((c) => c.id)).toEqual(['b', 'c', 'a']);
    expect(sameLayout(l, systemLayout(registry))).toBe(true);
    expect(sameLayout(l, moveColumn(l, 0, 1))).toBe(false);
  });
});
