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

  it('keeps the saved order, adds new columns visible after their neighbour, drops gone ones', () => {
    const saved = [
      { id: 'b', visible: true, width: 200 },
      { id: 'gone', visible: true },
      { id: 'a', visible: false },
    ];
    const layout = resolveLayout(registry, saved);
    expect(layout).toEqual([
      { id: 'b', visible: true, width: 200 },
      { id: 'c', visible: true },
      { id: 'a', visible: false },
    ]);
    expect(shownLayout(layout)).toEqual({ order: ['b', 'c'], widths: { b: 200 } });
  });

  it('puts a new column after its registry neighbour (N675: Now after Entry price)', () => {
    const cols = [
      { id: 'asset', label: 'Asset', cell: () => null },
      { id: 'entryPrice', label: 'Entry price', cell: () => null },
      { id: 'now', label: 'Now', cell: () => null },
      { id: 'exitPrice', label: 'Exit price', cell: () => null },
      { id: 'details', label: 'Details', cell: () => null },
    ];
    const saved = [
      { id: 'details', visible: true },
      { id: 'asset', visible: true },
      { id: 'entryPrice', visible: true },
      { id: 'exitPrice', visible: false },
    ];
    expect(resolveLayout(cols, saved).map((c) => c.id)).toEqual([
      'details',
      'asset',
      'entryPrice',
      'now',
      'exitPrice',
    ]);
    expect(
      resolveLayout(cols.slice(2), [{ id: 'exitPrice', visible: true }]).map((c) => c.id),
    ).toEqual(['now', 'exitPrice', 'details']);
  });

  it('moves a column and compares layouts', () => {
    const l = systemLayout(registry);
    expect(moveColumn(l, 2, 0).map((c) => c.id)).toEqual(['c', 'a', 'b']);
    expect(moveColumn(l, 0, 5).map((c) => c.id)).toEqual(['b', 'c', 'a']);
    expect(sameLayout(l, systemLayout(registry))).toBe(true);
    expect(sameLayout(l, moveColumn(l, 0, 1))).toBe(false);
  });
});
