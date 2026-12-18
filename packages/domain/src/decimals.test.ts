import { describe, expect, it } from 'vitest';
import { shownDecimal, twoDecimals, twoDecimalsPlain } from './decimals';

/** N777: a number with a fractional part shows exactly two decimals; a whole number stays whole. */
describe('two decimals (N777)', () => {
  it('pads one decimal to two and rounds longer ones', () => {
    expect(twoDecimals(3.1)).toBe('3.10');
    expect(twoDecimals(12500.5)).toBe('12,500.50');
    expect(twoDecimals(0.4567)).toBe('0.46');
    expect(twoDecimalsPlain(1234.5)).toBe('1234.50');
  });

  it('keeps whole numbers whole, including ones that round to whole', () => {
    expect(twoDecimals(12)).toBe('12');
    expect(twoDecimals(2.999)).toBe('3');
    expect(twoDecimalsPlain(10000)).toBe('10000');
    expect(twoDecimalsPlain(-0.001)).toBe('0');
  });

  it('reads stored decimal strings and keeps the dash for none', () => {
    expect(shownDecimal('66.7')).toBe('66.70');
    expect(shownDecimal('100.00')).toBe('100');
    expect(shownDecimal(null)).toBe('—');
  });
});
