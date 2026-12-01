import { describe, expect, it } from 'vitest';
import { NUMBER_COLUMNS } from './screener';
import { layoutKeys, PRICE_HEADLINE, showFigure } from './prices-layout';

describe('Price charts › Prices layout (N464)', () => {
  it('shows every screener column exactly once', () => {
    const keys = layoutKeys();
    expect([...keys].sort()).toEqual(NUMBER_COLUMNS.map((c) => c.key).sort());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('puts a value and its known details on one line', () => {
    const today = PRICE_HEADLINE.find((f) => f.label === 'Today’s change')!;
    const row = { change: 1.5, changePct: 0.75, gapPct: null } as never;
    const shown = showFigure(today, row);
    expect(shown.parts.map((p) => p.text)).toEqual(['$1.50', '+0.75%']);
    expect(shown.detail).toBe('');
    expect(shown.known).toBe(true);
    expect(showFigure(today, undefined).known).toBe(false);
  });
});
