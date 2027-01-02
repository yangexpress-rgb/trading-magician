import { bracketProfile, regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { BracketFeatures, eligibleHourly, ineligibility } from './features';

/**
 * N1005 (ADR 0266), Phase 3b-1 (Yong, 2 Jan 2027, 14:51): hourly indicators read only eligible
 * observations, bars on an expected calendar slot and complete. An incomplete or off-calendar
 * bar, however extreme, must leave every later ATR14, EMA20, frozen stop, entry check and trailing
 * level exactly as if it had never been received. Synthetic bars only.
 */

const HOUR = 3_600_000;
const ms = (iso: string) => Date.parse(iso);

/** Clock-hour bars of every session, with a gently varying price so the averages move. */
function hourly(from: string, to: string): Bar[] {
  const out: Bar[] = [];
  let i = 0;
  for (const day of tradingDays(from, to)) {
    const s = regularSession(day)!;
    let t = ms(s.open);
    const close = ms(s.close);
    while (t < close) {
      const end = Math.min(close, Math.floor(t / HOUR) * HOUR + HOUR);
      const c = 100 + Math.sin(i / 7) * 2 + (i % 5) * 0.1;
      out.push({
        start: new Date(t).toISOString(),
        end: new Date(end).toISOString(),
        open: new Decimal(c - 0.2),
        high: new Decimal(c + 0.6),
        low: new Decimal(c - 0.7),
        close: new Decimal(c),
        volume: new Decimal(1_000_000),
      });
      t = end;
      i += 1;
    }
  }
  return out;
}

const trailProfile = bracketProfile('scale_out_trail');
const extreme = (b: Bar, over: Partial<Bar>): Bar => ({
  ...b,
  open: new Decimal(5000),
  high: new Decimal(1_000_000),
  low: new Decimal('0.0001'),
  close: new Decimal(9999),
  volume: new Decimal(1e12),
  ...over,
});

/** Every value of two feature sets at the ends of `ends`, as text. */
function valuesAt(f: BracketFeatures, ends: number[]) {
  return ends.map((e) => {
    const stop = f.entryStop(e);
    return [
      f.atrAt(e)?.toString(),
      f.emaAt(e)?.toString(),
      f.trailLevel(e)?.toString(),
      'stop' in stop ? stop.stop.toString() : stop.skip,
    ];
  });
}

describe('excluded observations cannot contaminate later values (3b-1)', () => {
  const clean = hourly('2024-01-02', '2024-03-28');
  const hit = clean.findIndex((b) => b.start === '2024-02-14T16:00:00.000Z'); // 11:00 NY
  const after = clean.slice(hit + 1).map((b) => ms(b.end));

  it('an extreme incomplete bar: every later ATR, EMA, trail and frozen stop as if the slot were missing', () => {
    const withBad = clean.map((b, i) => (i === hit ? extreme(b, { partsMissing: 1 }) : b));
    const without = clean.filter((_, i) => i !== hit);
    const a = new BracketFeatures(withBad, trailProfile);
    const z = new BracketFeatures(without, trailProfile);
    expect(a.leftOut).toEqual({ incomplete: 1, offCalendar: 0 });
    expect(valuesAt(a, after)).toEqual(valuesAt(z, after));
    // And not as if it counted: with the bar kept as complete, the values differ.
    const counted = new BracketFeatures(
      clean.map((b, i) => (i === hit ? extreme(b, {}) : b)),
      trailProfile,
    );
    expect(valuesAt(counted, after)).not.toEqual(valuesAt(z, after));
  });

  it('extreme off-calendar bars (after the close, on a Sunday, spanning two slots) change nothing', () => {
    const base = clean[hit]!;
    const off = [
      extreme(base, { start: '2024-02-14T22:00:00.000Z', end: '2024-02-14T23:00:00.000Z' }),
      extreme(base, { start: '2024-02-18T15:00:00.000Z', end: '2024-02-18T16:00:00.000Z' }),
      extreme(base, { start: '2024-02-15T15:00:00.000Z', end: '2024-02-15T17:00:00.000Z' }),
      extreme(base, { start: '2024-02-15T14:45:00.000Z', end: '2024-02-15T15:45:00.000Z' }),
    ];
    const withOff = [...clean, ...off].sort((x, y) => ms(x.start) - ms(y.start));
    const a = new BracketFeatures(withOff, trailProfile);
    const z = new BracketFeatures(clean, trailProfile);
    expect(a.leftOut).toEqual({ incomplete: 0, offCalendar: 4 });
    const ends = clean.map((b) => ms(b.end));
    expect(valuesAt(a, ends)).toEqual(valuesAt(z, ends));
    expect(off.every((b) => ineligibility(b) === 'off_calendar')).toBe(true);
    expect(eligibleHourly(withOff)).toHaveLength(clean.length);
  });

  it('the true range after a gap reaches back to the previous eligible close, with no made-up bar', () => {
    const gapped = clean.filter((_, i) => i !== hit);
    const f = new BracketFeatures(gapped, trailProfile);
    const next = clean[hit + 1]!;
    const prev = clean[hit - 1]!;
    // Wilder: ATR_t = (13 × ATR_{t−1} + TR_t) ÷ 14, with TR_t from the close before the gap.
    const tr = Decimal.max(
      next.high.minus(next.low),
      next.high.minus(prev.close).abs(),
      next.low.minus(prev.close).abs(),
    );
    const expected = f.atrAt(ms(prev.end))!.times(13).plus(tr).div(14);
    expect(f.atrAt(ms(next.end))!.toString()).toBe(expected.toString());
  });
});

describe('the entry window is on consecutive complete calendar slots (3b-1)', () => {
  const bars = hourly('2024-01-02', '2024-12-31');
  const endOf = (iso: string) => ms(iso);

  it('a missing slot inside the 4-bar low window skips the entry (low_window)', () => {
    const f = new BracketFeatures(
      bars.filter((b) => b.start !== '2024-02-14T17:00:00.000Z'),
      bracketProfile('frozen_stop'),
      14,
    );
    expect(f.entryStop(endOf('2024-02-14T19:00:00Z'))).toEqual({ skip: 'low_window' });
    // Once the window has passed the gap, the entry is possible again.
    expect('stop' in f.entryStop(endOf('2024-02-15T15:00:00Z'))).toBe(true);
  });

  it('a gap further back counts against the ATR window: refused at 0 defects, taken at 1', () => {
    const gapped = bars.filter((b) => b.start !== '2024-02-14T16:00:00.000Z');
    const at = endOf('2024-02-15T15:00:00Z'); // 10:00 next day: the gap is 8 slots back
    expect(new BracketFeatures(gapped, bracketProfile('frozen_stop')).entryStop(at)).toEqual({
      skip: 'atr_window',
    });
    expect(
      'stop' in new BracketFeatures(gapped, bracketProfile('frozen_stop'), 1).entryStop(at),
    ).toBe(true);
  });

  it('counts the 9:30–10:00 bar as one slot, across nights, weekends, an early close and daylight saving', () => {
    const f = new BracketFeatures(bars, bracketProfile('frozen_stop'));
    // 10:00 Tue 13 Feb: the window is 13:00–16:00 Mon … 9:30–10:00 Tue, all consecutive.
    expect('stop' in f.entryStop(endOf('2024-02-13T15:00:00Z'))).toBe(true);
    // 10:00 Mon 11 Mar (EDT since Sunday): Friday's last three hours and Monday's 9:30 bar.
    expect('stop' in f.entryStop(endOf('2024-03-11T14:00:00Z'))).toBe(true);
    // 10:00 Mon 2 Dec: Friday 29 Nov closed at 13:00; Thanksgiving in the ATR window.
    expect('stop' in f.entryStop(endOf('2024-12-02T15:00:00Z'))).toBe(true);
  });

  it('is undefined without enough eligible history (warm-up)', () => {
    const f = new BracketFeatures(bars.slice(0, 10), bracketProfile('frozen_stop'));
    expect(f.entryStop(ms(bars[9]!.end))).toEqual({ skip: 'warmup' });
  });
});
