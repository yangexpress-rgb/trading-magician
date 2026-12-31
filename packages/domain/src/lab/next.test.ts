import { describe, expect, it } from 'vitest';
import { LAB_NEXT_BARS, LAB_NEXT_COLUMNS, labNextRow, labNextRows } from './next';

const flat = (n: number, v = 100) => Array.from({ length: n }, () => v);

describe('the "what happened next" row (N969)', () => {
  const n = 30;
  const open = flat(n);
  const high = flat(n, 101);
  const low = flat(n, 99);
  const close = flat(n);
  // From bar 2 on: entry at bar 1's open (100); bar 3 closes +4%, its high +6%; bar 12 falls to -12%.
  close[3] = 104;
  high[3] = 106;
  low[12] = 88;
  close[20] = 90;
  const row = labNextRow({ open, high, low, close }, 0)!;
  const v = Object.fromEntries(LAB_NEXT_COLUMNS.map((c, i) => [c, row.values[i]]));

  it('measures from the next bar’s open, the entry bar being bar 1', () => {
    expect(row.endIndex).toBe(LAB_NEXT_BARS);
    expect(v.m1).toBeCloseTo(0, 12);
    expect(v.m3).toBeCloseTo(0.04, 12);
    expect(v.m5).toBeCloseTo(0, 12);
    expect(v.m20).toBeCloseTo(-0.1, 12);
  });
  it('keeps the largest rise and fall within 10 and 20 bars', () => {
    expect(v.up10).toBeCloseTo(0.06, 12);
    expect(v.dn10).toBeCloseTo(-0.01, 12);
    expect(v.dn20).toBeCloseTo(-0.12, 12);
  });
  it('counts the bars until each level was first reached, null when it never was', () => {
    expect(v.tu2).toBe(3);
    expect(v.tu5).toBe(3);
    expect(v.tu10).toBeNull();
    expect(v.td2).toBe(12);
    expect(v.td10).toBe(12);
  });
  it('writes no row whose window is not all in, crosses a long gap or misses a price', () => {
    expect(labNextRow({ open, high, low, close }, n - LAB_NEXT_BARS)).toBeNull();
    expect(labNextRows({ open, high, low, close })).toHaveLength(n - LAB_NEXT_BARS);
    const gaps = Array.from({ length: n }, (_, i) => (i < 5 ? 4 : n));
    expect(labNextRow({ open, high, low, close, gaps }, 0)).toBeNull();
    expect(labNextRow({ open, high, low, close, gaps }, 5)).not.toBeNull();
    const holed = [...close];
    holed[5] = 0;
    expect(labNextRow({ open, high, low, close: holed }, 0)).toBeNull();
  });
});
