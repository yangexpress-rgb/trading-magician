import { describe, expect, it } from 'vitest';
import { dayWindowUtc, nyOffsetMinutes, parseNs, summariseSizes } from './probe-lib';

describe('Track B probe helpers', () => {
  it('reads nanosecond timestamps exactly', () => {
    expect(parseNs('2026-12-02T14:30:00.000000001Z') - parseNs('2026-12-02T14:30:00Z')).toBe(1n);
    expect(parseNs('2026-12-02T14:30:00.5Z') - parseNs('2026-12-02T14:30:00Z')).toBe(500_000_000n);
  });

  it("uses New York's offset for the day", () => {
    expect(nyOffsetMinutes('2026-12-02')).toBe(-300);
    expect(nyOffsetMinutes('2026-07-01')).toBe(-240);
    expect(dayWindowUtc('2026-12-02')).toEqual({
      start: '2026-12-02T05:00:00.000Z',
      end: '2026-12-03T05:00:00.000Z',
    });
  });

  it('summarises sizes', () => {
    const s = summariseSizes([40, 100, 200, 3]);
    expect(s?.min).toBe(3);
    expect(s?.pctMultipleOf100).toBe(50);
    expect(s?.pctUnder40).toBe(25);
  });
});
