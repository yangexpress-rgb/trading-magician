import { describe, expect, it } from 'vitest';
import { labEventPromising } from '@tm/domain';
import {
  apartEvents,
  LabBasket,
  matchEvents,
  rng,
  scoreEachStock,
  scoreSeries,
  screenVerdict,
  vixThirds,
  watchedFigures,
  type LabEachStock,
} from './lab-event-score';

/** Weekdays from 2016 for `n` bars. */
const calendar = (n: number) => {
  const out: string[] = [];
  for (let d = Date.UTC(2016, 0, 4); out.length < n; d += 86_400_000) {
    const w = new Date(d).getUTCDay();
    if (w !== 0 && w !== 6) out.push(new Date(d).toISOString().slice(0, 10));
  }
  return out;
};

/** A random walk; `lift` adds a drift of `pct` over the `bars` bars after each listed bar. */
function walk(n: number, seed: number, lift: number[] = [], pct = 0, bars = 10) {
  const r = rng(seed);
  const close = new Float64Array(n);
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const drift = new Float64Array(n);
  for (const t of lift)
    for (let k = 1; k <= bars; k++) if (t + k < n) drift[t + k] = drift[t + k]! + pct / 100 / bars;
  let p = 100;
  for (let t = 0; t < n; t++) {
    open[t] = p * (1 + (r() - 0.5) * 0.004);
    p = open[t]! * (1 + (r() - 0.5) * 0.03 + drift[t]!);
    close[t] = p;
    high[t] = Math.max(open[t]!, close[t]!) * 1.005;
    low[t] = Math.min(open[t]!, close[t]!) * 0.995;
  }
  return { open, high, low, close };
}

describe('the figures of a watched series (N970)', () => {
  it('measures the window from the next open, and the app’s hold after costs', () => {
    const n = 30;
    const open = new Float64Array(n).fill(100);
    const close = new Float64Array(n).fill(100);
    const high = new Float64Array(n).fill(101);
    const low = new Float64Array(n).fill(99);
    close[3] = 104;
    low[2] = 95;
    close[5] = 110;
    open[6] = 110;
    const f = watchedFigures({ open, high, low, close }, 5, 3, 5);
    expect(f.move[0]).toBeCloseTo(0.1, 12);
    expect(f.cost[0]).toBeCloseTo((110 * 0.9995) / (100 * 1.0005) - 1, 12);
    expect(f.fall[0]).toBeCloseTo(-0.05, 12);
    expect(f.spike[0]).toBe(1);
    expect(f.spikeBars[0]).toBe(3);
    expect(f.spikeFall[0]).toBeCloseTo(-0.05, 12);
    expect(f.path[0 * 5 + 2]).toBeCloseTo(0.04, 6);
    // The window's last bar needs the open after it: the end of the series is not figured.
    expect(f.move[n - 6]).toBeNaN();
  });
});

describe('matching (v3 §5)', () => {
  it('matches exactly as sorting each whole pool, ties and widening included (N976)', () => {
    const plain = (
      f: ReturnType<typeof watchedFigures>,
      years: Int32Array,
      thirds: Int8Array,
      events: readonly number[],
      window: number,
    ) => {
      const n = f.move.length;
      const out = new Uint8Array(n);
      for (const e of events) for (let k = e; k <= Math.min(n - 1, e + window); k++) out[k] = 1;
      const by = new Map<string, number[]>();
      for (let t = 0; t < n; t++) {
        if (out[t] || !Number.isFinite(f.move[t]!) || !Number.isFinite(f.vol[t]!)) continue;
        const key = `${years[t]}:${thirds[t]}`;
        by.set(key, [...(by.get(key) ?? []), t]);
      }
      return events.map((e) => {
        const v = f.vol[e]!;
        if (!Number.isFinite(v) || thirds[e] === -1) return [];
        const y = years[e]!;
        for (const ys of [[y], [y - 1, y + 1]]) {
          const pool = ys.flatMap((yy) => by.get(`${yy}:${thirds[e]}`) ?? []);
          if (pool.length === 0) continue;
          return pool
            .map((t) => [t, Math.abs(f.vol[t]! - v)] as const)
            .sort((a, b) => a[1] - b[1] || a[0] - b[0])
            .slice(0, 5)
            .map(([t]) => t);
        }
        return [];
      });
    };
    for (const seed of [1, 2, 3, 4]) {
      const n = 900;
      const f = watchedFigures(walk(n, seed), 5, null, 0);
      // Rounded volatilities make many ties.
      if (seed % 2 === 0) for (let t = 0; t < n; t++) f.vol[t] = Math.round(f.vol[t]! * 200) / 200;
      const years = Int32Array.from(calendar(n), (d) => Number(d.slice(0, 4)));
      const r = rng(seed);
      const thirds = Int8Array.from(
        { length: n },
        () => Math.floor(r() * 3) - (r() < 0.02 ? 1 : 0),
      );
      for (let k = 0; k < 20; k++) {
        const events = [...new Set(Array.from({ length: 30 }, () => Math.floor(r() * n)))].sort(
          (a, b) => a - b,
        );
        expect(matchEvents(f, years, thirds, events, 5)).toEqual(
          plain(f, years, thirds, events, 5),
        );
      }
      // A year whose own pool is used up widens to the neighbouring years.
      const y0 = years.indexOf(years[n - 1]!);
      const all = Array.from({ length: n - y0 }, (_, i) => y0 + i);
      expect(matchEvents(f, years, thirds, all, 5)).toEqual(plain(f, years, thirds, all, 5));
    }
  });

  it('takes the 5 nearest by volatility in the same year and VIX third, outside the windows', () => {
    const n = 300;
    const s = walk(n, 3);
    const f = watchedFigures(s, 5, null, 0);
    const days = calendar(n);
    const years = Int32Array.from(days, (d) => Number(d.slice(0, 4)));
    const thirds = new Int8Array(n).fill(0);
    const events = [100, 150];
    const [m] = matchEvents(f, years, thirds, events, 5);
    expect(m).toHaveLength(5);
    for (const t of m!) {
      expect(years[t]).toBe(years[100]);
      expect(t >= 100 && t <= 105).toBe(false);
      expect(t >= 150 && t <= 155).toBe(false);
    }
    const others = Array.from({ length: n }, (_, t) => t).filter(
      (t) =>
        Number.isFinite(f.move[t]!) &&
        Number.isFinite(f.vol[t]!) &&
        years[t] === years[100] &&
        !(t >= 100 && t <= 105) &&
        !(t >= 150 && t <= 155),
    );
    const worst = Math.max(...m!.map((t) => Math.abs(f.vol[t]! - f.vol[100]!)));
    const closer = others.filter((t) => Math.abs(f.vol[t]! - f.vol[100]!) < worst);
    expect(closer.length).toBeLessThanOrEqual(4);
  });
});

describe('the time-series scorer (N970)', () => {
  const n = 2_000;
  const days = calendar(n);
  const r = rng(7);
  const raw = Array.from({ length: 70 }, () => 40 + Math.floor(r() * (n - 80)));
  const events = apartEvents(
    [...new Set(raw)].sort((a, b) => a - b),
    10,
  );
  const thirds = vixThirds(Array.from({ length: n }, () => 12 + r() * 20));

  it('holds up when an effect follows the events, against both yardsticks', () => {
    const f = watchedFigures(walk(n, 11, events, 6), 10, 3, 5);
    const s = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200 });
    expect(s.events).toBe(events.length);
    expect(s.yardsticks.map((y) => y.pass)).toEqual([true, true]);
    expect(screenVerdict(s, 'QQQ', false).code).toBe('holds');
    expect(s.path.event[0]).toBe(0);
    expect(s.path.event).toHaveLength(11);
  });
  it('sees no difference without one', () => {
    const f = watchedFigures(walk(n, 11), 10, 3, 5);
    const s = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200 });
    expect(screenVerdict(s, 'QQQ', false).code).not.toBe('holds');
    expect(s.control.passRate).toBeLessThan(0.15);
  });
  it('a fall (N980): holds up only when the side tested is a fall or either', () => {
    const f = watchedFigures(walk(n, 11, events, -6), 10, 3, 5);
    const rise = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200 });
    expect(rise.side).toBe('rise');
    expect(rise.tries).toBe(1);
    expect(screenVerdict(rise, 'QQQ', false).code).toBe('none');
    const fall = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200, side: 'fall' });
    expect(fall.yardsticks.map((y) => y.passFall)).toEqual([true, true]);
    expect(fall.yardsticks.map((y) => y.pass)).toEqual([false, false]);
    expect(fall.heldAs).toBe('fall');
    const v = screenVerdict(fall, 'QQQ', false);
    expect(v.code).toBe('holds');
    expect(v.text).toMatch(/^Holds up as a fall/);
    const either = scoreSeries({
      f,
      days,
      thirds,
      events,
      window: 10,
      shuffles: 200,
      side: 'either',
    });
    expect(either.tries).toBe(2);
    expect(either.heldAs).toBe('fall');
    // Either side's pass rate is at least each side's alone.
    expect(either.control.passRate!).toBeGreaterThanOrEqual(fall.control.passRate!);
    expect(either.control.passRate!).toBeGreaterThanOrEqual(rise.control.passRate!);
  });
  it('the smallest confirmable difference is the bar itself on a series (N983)', () => {
    const f = watchedFigures(walk(n, 11, events, 2), 10, 3, 5);
    const s = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200, side: 'either' });
    const [a] = s.yardsticks;
    expect(a!.smallest).toEqual({ rise: Math.max(a!.bar!, 0), fall: Math.min(a!.barLow!, 0) });
  });
  it('a rise run reads as before N980: the same figures, bars and pass rate', () => {
    const f = watchedFigures(walk(n, 11, events, 6), 10, 3, 5);
    const a = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200 });
    const b = scoreSeries({ f, days, thirds, events, window: 10, shuffles: 200, side: 'rise' });
    expect(b).toEqual(a);
    expect(a.heldAs).toBe('rise');
    expect(screenVerdict(a, 'QQQ', false).text).toMatch(/^Holds up against both yardsticks:/);
  });
});

describe('each stock watched on itself (N970)', () => {
  const n = 800;
  const days = calendar(n);
  const r = rng(5);
  const thirds = vixThirds(Array.from({ length: n }, () => 12 + r() * 20));
  const make = (pct: number): LabEachStock[] =>
    Array.from({ length: 30 }, (_, i) => {
      const ev = apartEvents(
        Array.from({ length: 25 }, () => 30 + Math.floor(r() * (n - 50))).sort((a, b) => a - b),
        10,
      );
      return {
        f: watchedFigures(walk(n, 100 + i, ev, pct), 10, 3, 5),
        dayIndex: Int32Array.from({ length: n }, (_, t) => t),
        member: new Uint8Array(n).fill(1),
        events: ev,
      };
    });

  it('holds up when the stocks rise after their events', () => {
    const s = scoreEachStock({ stocks: make(5), days, thirds, window: 10, shuffles: 100 });
    expect(s.scorer).toBe('each');
    expect(s.yardsticks.map((y) => y.pass)).toEqual([true, true]);
    expect(s.horizons.find((h) => h.bars === 10)?.tested).toBe(true);
    expect(s.years.length).toBeGreaterThan(1);
  });
  it('does not without an effect', () => {
    const s = scoreEachStock({ stocks: make(0), days, thirds, window: 10, shuffles: 100 });
    expect(s.yardsticks.every((y) => y.pass)).toBe(false);
  });
  it('scores with v2 by default: the same-day shuffle, the no-shuffle test, one weighting (N990)', () => {
    const s = scoreEachStock({ stocks: make(5), days, thirds, window: 10, shuffles: 100 });
    expect(s.scorerVersion).toBe(2);
    expect(s.eventDays).toBeGreaterThan(100);
    expect(s.weightsDisagree).toBe(false);
    for (const y of s.yardsticks) {
      expect(y.noShuffle?.df).toBe(s.eventDays! - 1);
      expect(y.noShuffle?.rise).toBe(true);
      expect(y.stat!).toBeGreaterThan(y.noShuffle!.crit!);
      expect(y.perDay!).toBeGreaterThan(0);
    }
    expect(Math.abs(s.control.centre![0]!)).toBeLessThan(0.5);
    const old = scoreEachStock({
      stocks: make(5),
      days,
      thirds,
      window: 10,
      shuffles: 100,
      control: 'stock-year',
    });
    expect(old.scorerVersion).toBeUndefined();
    expect(old.yardsticks[0]?.noShuffle).toBeUndefined();
  });
  it('never holds up when the per-event and per-day differences disagree in sign (N990)', () => {
    const s = scoreEachStock({ stocks: make(5), days, thirds, window: 10, shuffles: 50 });
    const y0 = s.yardsticks[0]!;
    const flipped = {
      ...s,
      weightsDisagree: true,
      yardsticks: [{ ...y0, perDay: -0.001 }, s.yardsticks[1]!],
    };
    const v = screenVerdict(flipped, 'the stock', false);
    expect(v.code).toBe('none');
    expect(v.text).toMatch(/^No difference can be seen: per event the stock moved \+/);
    expect(v.text).toContain('but per day −0.10%');
    expect(v.text).toContain('The two ways of counting disagree, so neither is trusted.');
  });
  it('gives the smallest difference it could have confirmed, in the difference’s units (N983)', () => {
    const s = scoreEachStock({ stocks: make(5), days, thirds, window: 10, shuffles: 100 });
    for (const y of s.yardsticks) {
      // The bar is a t value here: times the standard error (difference / t) it is a difference.
      expect(y.smallest?.rise).toBeCloseTo(Math.max(y.bar!, 0) * Math.abs(y.diff! / y.stat!), 8);
      expect(y.smallest!.rise!).toBeGreaterThan(0);
      expect(y.smallest!.rise!).toBeLessThan(y.diff!);
      expect(y.bar80!).toBeLessThan(y.bar!);
      expect(y.bar20!).toBeGreaterThan(y.barLow!);
    }
    // It holds up, so it is not called promising.
    expect(labEventPromising(s)).toBeUndefined();
  });
  it('holds up as a fall when the stocks fall after their events and a fall is tested (N980)', () => {
    const stocks = make(-5);
    const rise = scoreEachStock({ stocks, days, thirds, window: 10, shuffles: 100 });
    expect(rise.heldAs).toBeUndefined();
    const fall = scoreEachStock({ stocks, days, thirds, window: 10, shuffles: 100, side: 'fall' });
    expect(fall.yardsticks.map((y) => y.passFall)).toEqual([true, true]);
    expect(fall.heldAs).toBe('fall');
    expect(screenVerdict(fall, 'each stock', false).code).toBe('holds');
  });
});

describe('the basket of every stock', () => {
  it('averages the members on each day', () => {
    const n = 60;
    const days = calendar(n);
    const b = new LabBasket(days, 5);
    const a = watchedFigures(walk(n, 1), 5, 3, 0);
    const c = watchedFigures(walk(n, 2), 5, 3, 0);
    b.add(a, (t) => t);
    b.add(c, (t) => (t < 30 ? -1 : t));
    const f = b.figures();
    expect(f.move[10]).toBeCloseTo(a.move[10]!, 12);
    expect(f.move[40]).toBeCloseTo((a.move[40]! + c.move[40]!) / 2, 12);
  });
});
