import { describe, expect, it } from 'vitest';
import { CompanionApiError } from './api';
import {
  CallPacer,
  dayWindows,
  drawSample,
  ingestOrder,
  poolEnd,
  sipPages,
  STRATA,
  TRACKB_MONTH_CAP,
} from './trackb';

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

  it('tops a short stratum up under the smallest higher cap, keeping the plain picks', () => {
    // Low VIX only from March to June: the plain cap of 5 leaves calm short.
    const vix = new Map<string, number>();
    for (let d = Date.parse('2025-11-03'); d <= Date.parse('2026-11-30'); d += 86_400_000) {
      const day = new Date(d).toISOString().slice(0, 10);
      const month = Number(day.slice(5, 7));
      vix.set(day, day.startsWith('2026') && month >= 3 && month <= 6 ? 10 : 20 + month);
    }
    const opts = { vix, from: '2025-11-03', to: '2026-11-30', seed: 7, perStratum: 40 };
    const plain = drawSample(opts);
    const top = drawSample({ ...opts, topUp: true });
    expect(plain.picked.calm.length).toBeLessThan(40);
    expect(plain.monthCap?.calm).toBe(TRACKB_MONTH_CAP);
    expect(top.picked.calm).toHaveLength(40);
    expect(top.picked.calm.slice(0, plain.picked.calm.length)).toEqual(plain.picked.calm);
    const cap = top.monthCap?.calm ?? 0;
    expect(cap).toBeGreaterThan(TRACKB_MONTH_CAP);
    const months = new Map<string, number>();
    for (const d of top.picked.calm)
      months.set(d.slice(0, 7), (months.get(d.slice(0, 7)) ?? 0) + 1);
    expect(Math.max(...months.values())).toBe(cap);
    for (const s of STRATA)
      expect(top.picked[s].slice(0, plain.picked[s].length)).toEqual(plain.picked[s]);
    expect(new Set(top.order.calm).size).toBe(top.order.calm.length);
  });

  it('keeps calls under the minute budget', async () => {
    let now = 0;
    const pacer = new CallPacer(
      3,
      () => now,
      async (ms) => {
        now += ms;
      },
    );
    const at: number[] = [];
    for (let i = 0; i < 7; i++) {
      await pacer.take();
      at.push(now);
    }
    expect(at.slice(0, 3)).toEqual([0, 0, 0]);
    expect(at[3]).toBeGreaterThanOrEqual(60_000);
    expect(at[6]).toBeGreaterThanOrEqual(120_000);
  });

  it('reads the same request after a rate limit, never asking again', async () => {
    const calls: string[] = [];
    let looks = 0;
    const client = {
      fetch: async () => {
        calls.push('fetch');
        if (calls.length === 1) throw new CompanionApiError(429, 'rate_limited', 'slow down', 1);
        return 'id-1';
      },
      fetchState: async (id: string) => {
        calls.push(`state ${id}`);
        looks++;
        if (looks === 1) throw new CompanionApiError(429, 'rate_limited', 'slow down', 1);
        if (looks === 2) return { status: 'pending' as const };
        return { status: 'done' as const, answer: { rows: '[]', next: null } };
      },
    };
    const pages = sipPages(client, new CallPacer(100), { wait: async () => {} });
    expect(await pages.ask({ symbol: 'SPY' })).toEqual({ rows: '[]', next: null });
    expect(calls).toEqual(['fetch', 'fetch', 'state id-1', 'state id-1', 'state id-1']);
  });

  it("pairs the second symbol with the lead symbol's study days", async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'tb-'));
    const plan = {
      order: { calm: ['a', 'b', 'c'], normal: ['d', 'e'], stressed: ['f'] },
    } as unknown as Parameters<typeof ingestOrder>[1];
    expect(await ingestOrder(home, plan, 'QQQ')).toBe(plan.order);
    await mkdir(join(home, 'trackb'), { recursive: true });
    await writeFile(
      join(home, 'trackb', 'selected-SPY.json'),
      JSON.stringify({ calm: ['c', 'a'], normal: ['e'], stressed: ['f'] }),
    );
    expect(await ingestOrder(home, plan, 'SPY')).toBe(plan.order);
    expect(await ingestOrder(home, plan, 'QQQ')).toEqual({
      calm: ['c', 'a', 'b'],
      normal: ['e', 'd'],
      stressed: ['f'],
    });
  });
});
