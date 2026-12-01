import { describe, expect, it } from 'vitest';
import { NUMBER_COLUMNS } from './screener';
import { layoutKeys, PRICE_BLOCKS, showFigure } from './prices-layout';

describe('Price charts › Prices layout (N464)', () => {
  it('shows every screener column but the options ones exactly once', () => {
    const keys = layoutKeys();
    expect([...keys].sort()).toEqual(
      NUMBER_COLUMNS.filter((c) => !c.options)
        .map((c) => c.key)
        .sort(),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('shows a value with only its known details', () => {
    const last = PRICE_BLOCKS[0]!.figures.find((f) => f.label === 'Last price')!;
    const shown = showFigure(last, { last: 2, prevClose: null } as never);
    expect(shown.parts.map((p) => p.text)).toEqual(['$2.00']);
    expect(shown.detail).toBe('');
    expect(shown.known).toBe(true);
    expect(showFigure(last, undefined).known).toBe(false);
  });
});
