import { describe, expect, it } from 'vitest';
import { labColumns, labHourlyColumns } from '@tm/domain';
import {
  checkDays,
  hourlyOwnRows,
  hourSlot,
  hoursIn,
  packRow,
  scaleHours,
  unpackRow,
  storeSymbol,
  fiveMinuteSlot,
  fiveMinutesIn,
  FIVE_MINUTE_BARS,
  intradayTable,
  months,
  minuteSlot,
  fillMinutes,
  fillMinutesToClose,
  minutesIn,
  ONE_MINUTE_BARS,
  FEATURE_LOOKBACK,
  earliestDay,
} from './lab-hourly';
import { earlierDay, mayStartRefresh } from './lab-intraday-refresh';

const bar = (start: string, close: number) => ({
  start,
  open: close - 1,
  high: close + 1,
  low: close - 2,
  close,
  volume: 1_000,
});

describe('hourly bars (N912)', () => {
  it('numbers the clock hours of the regular session, 9:30–10:00 first', () => {
    expect(hourSlot('2024-06-10T13:30:00.000Z')).toBe(0); // 9:30 EDT
    expect(hourSlot('2024-06-10T14:00:00.000Z')).toBe(1);
    expect(hourSlot('2024-06-10T19:00:00.000Z')).toBe(6); // 15:00 EDT
    expect(hourSlot('2024-01-10T14:30:00.000Z')).toBe(0); // 9:30 EST
  });

  it('counts seven hours on a full day and four on a 13:00 close', () => {
    expect(hoursIn('2024-06-10')).toBe(7);
    expect(hoursIn('2024-11-29')).toBe(4); // the day after Thanksgiving
    expect(hoursIn('2024-06-08')).toBe(0); // a Saturday
  });

  it("scales a day's hours by that day's daily factors and drops days lab.bar lacks", () => {
    const rows = scaleHours(
      [bar('2024-06-10T13:30:00.000Z', 100), bar('2024-06-11T13:30:00.000Z', 50)],
      new Map([['2024-06-10', { price: 0.5, volume: 2 }]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      day: '2024-06-10',
      slot: 0,
      close: 50,
      open: 49.5,
      volume: 2_000,
      closeRaw: 100,
      volumeRaw: 1_000,
    });
  });

  it("checks each day's last hour against the daily close as traded", () => {
    const hours = Array.from({ length: 7 }, (_, i) =>
      bar(
        new Date(
          Date.parse('2024-06-10T13:30:00.000Z') + (i === 0 ? 0 : i * 3_600_000 - 1_800_000),
        ).toISOString(),
        100 + i,
      ),
    );
    const rows = scaleHours(hours, new Map([['2024-06-10', { price: 1, volume: 1 }]]));
    expect(rows.map((r) => r.slot)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(checkDays('X', rows, new Map([['2024-06-10', { closeRaw: 106 }]]))).toMatchObject({
      days: 1,
      matched: 1,
      short: 0,
    });
    const off = checkDays('X', rows.slice(0, 6), new Map([['2024-06-10', { closeRaw: 106 }]]));
    expect(off).toMatchObject({ days: 1, matched: 0, short: 1 });
    expect(off.worst[0]).toMatchObject({ symbol: 'X', day: '2024-06-10', daily: 106 });
  });
});

describe('hourly features (N913)', () => {
  it('stores a row as float32 and reads it back, unknowns as NaN', () => {
    const hex = packRow([1.5, NaN, Infinity, -2]);
    expect(hex.startsWith('\\x')).toBe(true);
    const back = unpackRow(Buffer.from(hex.slice(2), 'hex'));
    expect(back[0]).toBe(1.5);
    expect(Number.isNaN(back[1])).toBe(true);
    expect(Number.isNaN(back[2])).toBe(true);
    expect(back[3]).toBe(-2);
  });

  it('lays out the library in hours, then the hour, the move since the open and yesterday', () => {
    const n = 30;
    const days = Array.from(
      { length: n },
      (_, i) => `2024-06-${String(10 + Math.floor(i / 7)).padStart(2, '0')}`,
    );
    const close = Float64Array.from({ length: n }, (_, i) => 100 + i);
    const s = {
      ts: days.map((d, i) => `${d}T${String(13 + (i % 7)).padStart(2, '0')}:30:00Z`),
      days,
      slot: Int16Array.from({ length: n }, (_, i) => i % 7),
      open: Float64Array.from(close, (c) => c - 0.5),
      high: Float64Array.from(close, (c) => c + 1),
      low: Float64Array.from(close, (c) => c - 1),
      close,
      volume: new Float64Array(n).fill(1_000),
      closeRaw: close,
      volumeRaw: new Float64Array(n).fill(1_000),
    };
    const own = labColumns().filter((c) => c.kind === 'own');
    const daily = { days: ['2024-06-07', '2024-06-10'], v: [own.map(() => 1), own.map(() => 2)] };
    const cols = hourlyOwnRows(s, daily);
    const keys = labHourlyColumns().filter((c) => c.kind === 'own');
    expect(cols).toHaveLength(keys.length);
    const at = (key: string) => cols[keys.findIndex((c) => c.key === key)] as Float64Array;
    expect(at('hour')[0]).toBe(1);
    expect(at('hour')[8]).toBe(2);
    expect(at('since_open')[1]).toBeCloseTo(101 / 99.5 - 1);
    // Monday's hours read Friday's daily row, Tuesday's Monday's.
    expect(at('day:ret[n=1]')[0]).toBe(1);
    expect(at('day:ret[n=1]')[7]).toBe(2);
    expect(at('ret[n=1]')[1]).toBeCloseTo(101 / 100 - 1);
  });
});

describe('storeSymbol', () => {
  it('asks the store for a stitched stock under its newest ticker', () => {
    expect(storeSymbol('BHGE')).toBe('BKR');
    expect(storeSymbol('AAPL')).toBe('AAPL');
  });
});

describe('5-minute bars (N915)', () => {
  it('names the slots of the day and counts them, early closes too', () => {
    expect(fiveMinuteSlot('2024-06-10T13:30:00Z')).toBe(0);
    expect(fiveMinuteSlot('2024-06-10T13:35:00Z')).toBe(1);
    expect(fiveMinuteSlot('2024-06-10T19:55:00Z')).toBe(77);
    expect(fiveMinutesIn('2024-06-10')).toBe(78);
    expect(fiveMinutesIn('2024-11-29')).toBe(42);
    expect(fiveMinutesIn('2024-06-09')).toBe(0);
  });

  it('scales 5-minute bars and drops those outside regular hours', () => {
    const bar = { open: 10, high: 11, low: 9, close: 10.5, volume: 100 };
    const rows = scaleHours(
      [
        { start: '2024-06-10T13:25:00Z', ...bar },
        { start: '2024-06-10T13:30:00Z', ...bar },
        { start: '2024-06-10T19:55:00Z', ...bar },
        { start: '2024-06-10T20:00:00Z', ...bar },
      ],
      new Map([['2024-06-10', { price: 0.5, volume: 2 }]]),
      FIVE_MINUTE_BARS,
    );
    expect(rows.map((r) => r.slot)).toEqual([0, 77]);
    expect(rows[0]?.close).toBeCloseTo(5.25);
    expect(rows[0]?.volume).toBe(200);
    expect(intradayTable(FIVE_MINUTE_BARS, 'bar')).toBe('lab.bar_5m');
  });

  it('walks months for the ranks', () => {
    expect(months('2023-11-15', '2024-02-02')).toEqual([
      ['2023-11-01', '2023-11-30'],
      ['2023-12-01', '2023-12-31'],
      ['2024-01-01', '2024-01-31'],
      ['2024-02-01', '2024-02-29'],
    ]);
    expect(months(null, null)).toEqual([]);
  });
});

describe('1-minute bars (N916)', () => {
  it('names the minutes of the day and counts them, early closes too', () => {
    expect(minuteSlot('2024-06-10T13:30:00Z')).toBe(0);
    expect(minuteSlot('2024-06-10T19:59:00Z')).toBe(389);
    expect(minutesIn('2024-06-10')).toBe(390);
    expect(minutesIn('2024-11-29')).toBe(210);
    const rows = scaleHours(
      [
        { start: '2024-06-10T13:29:00Z', open: 1, high: 1, low: 1, close: 1, volume: 1 },
        { start: '2024-06-10T13:30:00Z', open: 1, high: 1, low: 1, close: 1, volume: 1 },
        { start: '2024-06-10T20:00:00Z', open: 1, high: 1, low: 1, close: 1, volume: 1 },
      ],
      new Map([['2024-06-10', { price: 1, volume: 1 }]]),
      ONE_MINUTE_BARS,
    );
    expect(rows.map((r) => r.slot)).toEqual([0]);
  });
});

describe('missing minutes (N916)', () => {
  const row = (slot: number, close: number) => ({
    ts: new Date(Date.parse('2024-06-10T13:30:00Z') + slot * 60_000).toISOString(),
    day: '2024-06-10',
    slot,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 100,
    closeRaw: close / 2,
    volumeRaw: 50,
  });

  it('carries the close over minutes with no trade, inside the day only', () => {
    const out = fillMinutes([row(2, 10), row(5, 12)]);
    expect(out.map((r) => r.slot)).toEqual([2, 3, 4, 5]);
    expect(out[1]).toEqual({
      ...row(3, 10),
      high: 10,
      low: 10,
      volume: 0,
      volumeRaw: 0,
    });
    expect(out[3]).toEqual(row(5, 12));
  });

  it('does not fill across days, nor before the first trade', () => {
    const next = { ...row(0, 20), day: '2024-06-11', ts: '2024-06-11T13:30:00.000Z' };
    expect(fillMinutes([row(388, 10), next]).map((r) => r.slot)).toEqual([388, 0]);
  });

  it('carries the last trade to the close', () => {
    const out = fillMinutesToClose([row(386, 10)], () => 390);
    expect(out.map((r) => r.slot)).toEqual([386, 387, 388, 389]);
    expect(out[3]).toMatchObject({ ts: '2024-06-10T19:59:00.000Z', close: 10, volume: 0 });
  });
});

describe('nightly refresh (N938)', () => {
  it('works a day out from the look-back alone exactly as from the whole history', () => {
    const n = 3_600;
    let seed = 11;
    const rnd = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const days = Array.from({ length: n }, (_, i) => {
      const d = new Date(Date.UTC(2023, 0, 2) + Math.floor(i / 7) * 86_400_000);
      return d.toISOString().slice(0, 10);
    });
    const close = new Float64Array(n);
    let p = 100;
    for (let i = 0; i < n; i++) close[i] = p *= 1 + (rnd() - 0.5) * 0.02;
    const series = (from: number) => ({
      ts: days.slice(from).map((d, i) => `${d}T${String(13 + ((from + i) % 7))}:30:00Z`),
      days: days.slice(from),
      slot: Int16Array.from({ length: n - from }, (_, i) => (from + i) % 7),
      open: close.slice(from).map((c) => c * 0.999),
      high: close.slice(from).map((c) => c * 1.01),
      low: close.slice(from).map((c) => c * 0.99),
      close: close.slice(from),
      volume: Float64Array.from({ length: n - from }, () => 1_000 + rnd() * 5_000),
      closeRaw: close.slice(from),
      volumeRaw: new Float64Array(n - from).fill(1_000),
    });
    const whole = series(0);
    whole.volume = Float64Array.from({ length: n }, (_, i) => 1_000 + ((i * 7_919) % 5_000));
    const own = labColumns().filter((c) => c.kind === 'own');
    const dailyDays = [...new Set(days)];
    const daily = { days: dailyDays, v: dailyDays.map((_, j) => own.map(() => j)) };
    const full = hourlyOwnRows(whole, daily);
    // The refresh's day starts at bar 3,003: it reads FEATURE_LOOKBACK bars before it.
    const at = 3_003 - (3_003 % 7);
    const cut = at - FEATURE_LOOKBACK;
    const part = series(cut);
    part.volume = whole.volume.slice(cut);
    const tail = hourlyOwnRows(part, daily);
    let compared = 0;
    for (let c = 0; c < full.length; c++)
      for (let i = at; i < n; i++) {
        const a = (full[c] as Float64Array)[i] as number;
        const b = (tail[c] as Float64Array)[i - cut] as number;
        if (Number.isNaN(a)) expect(Number.isNaN(b)).toBe(true);
        // Running sums start from a different bar: equal to float32, which is what is stored.
        else expect(Math.abs(b - a)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(a)));
        compared++;
      }
    expect(compared).toBeGreaterThan(10_000);
  });

  it('picks the earliest day to work out again from', () => {
    expect(earliestDay([], 'none')).toBe('none');
    expect(earliestDay(['2026-12-28', '2024-01-01'], 'none')).toBe('2024-01-01');
    expect(earliestDay(['2026-12-28', null], 'none')).toBeNull();
    expect(earlierDay(undefined, '2026-12-28')).toBe('2026-12-28');
    expect(earlierDay('2025-01-01', '2026-12-28')).toBe('2025-01-01');
    expect(earlierDay(null, '2026-12-28')).toBeNull();
  });

  it('starts only at night, and never near an outlook window', () => {
    const clear = () => undefined;
    // 23:45 and 04:30 New York (EST, UTC-5): yes; 05:30 and 21:30: no.
    expect(mayStartRefresh(new Date('2026-12-29T04:45:00Z'), clear)).toBeNull();
    expect(mayStartRefresh(new Date('2026-12-29T09:30:00Z'), clear)).toBeNull();
    expect(mayStartRefresh(new Date('2026-12-29T10:30:00Z'), clear)).toMatch(/22:00 and 05:00/);
    expect(mayStartRefresh(new Date('2026-12-29T02:30:00Z'), clear)).toMatch(/22:00 and 05:00/);
    expect(mayStartRefresh(new Date('2026-12-29T04:45:00Z'), () => 'inside the window')).toBe(
      'inside the window',
    );
  });
});
