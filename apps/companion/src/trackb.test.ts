import { describe, expect, it } from 'vitest';
import { dayWindows, drawSample, poolEnd, STRATA, TRACKB_MONTH_CAP } from './trackb';

describe('Track B S1 (N559)', () => {
  it('ends the pool at the last complete month', () => {
    expect(poolEnd('2026-12-03')).toBe('2026-11-30');
    expect(poolEnd('2026-01-15')).toBe('2025-12-31');
  });

  it('cuts the New York day into back-to-back windows with no overlap', () => {
    const { windows, start, end } = dayWindows('2026-12-02');
    expect(start).toBe('2026-12-02T05:00:00Z');
    expect(end).toBe('2026-12-03T04:59:59.999999999Z');
    for (const stream of ['quotes', 'trades'] as const) {
      const ws = windows.filter((w) => w.stream === stream);
      expect(ws[0]?.start).toBe(start);
      expect(ws.at(-1)?.end).toBe(end);
      for (let i = 1; i < ws.length; i++) {
        const prevEnd = Date.parse(ws[i - 1]!.end.replace(/\.\d+Z$/, 'Z')) + 1000;
        expect(Date.parse(ws[i]!.start)).toBe(prevEnd);
      }
    }
    // The session opens at 14:30 UTC in winter.
    expect(windows.find((w) => w.stream === 'quotes' && w.index === 1)?.start).toBe(
      '2026-12-02T14:30:00Z',
    );
  });

  it('draws the same sample every time, by VIX terciles, at most 5 a month a stratum', () => {
    const vix = new Map<string, number>();
    let x = 12;
    for (let d = Date.parse('2025-11-03'); d <= Date.parse('2026-11-30'); d += 86_400_000) {
      x = 12 + ((x * 7919) % 23);
      vix.set(new Date(d).toISOString().slice(0, 10), x);
    }
    const a = drawSample({ vix, from: '2025-11-03', to: '2026-11-30', seed: 1, perStratum: 48 });
    const b = drawSample({ vix, from: '2025-11-03', to: '2026-11-30', seed: 1, perStratum: 48 });
    expect(a.picked).toEqual(b.picked);
    expect(a.pool.excludedEarlyCloses).toContain('2025-11-28');
    for (const s of STRATA) {
      expect(a.picked[s]).toHaveLength(48);
      const months = new Map<string, number>();
      for (const d of a.picked[s]) months.set(d.slice(0, 7), (months.get(d.slice(0, 7)) ?? 0) + 1);
      expect(Math.max(...months.values())).toBeLessThanOrEqual(TRACKB_MONTH_CAP);
      for (const d of a.picked[s]) expect(a.byDate[d]?.stratum).toBe(s);
    }
    for (const d of a.picked.calm) expect(a.byDate[d]!.vix).toBeLessThanOrEqual(a.terciles.calmMax);
    for (const d of a.picked.stressed)
      expect(a.byDate[d]!.vix).toBeGreaterThanOrEqual(a.terciles.stressedMin);
  });
});
