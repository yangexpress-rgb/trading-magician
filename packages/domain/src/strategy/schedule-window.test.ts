import { describe, expect, it } from 'vitest';
import { regularSession } from '../market/calendar';
import { scheduledPeriod, scheduleLabel, windowAdmits, windowLabel } from './schedule';
import { parseDefinition } from './serialize';
import type { Schedule, StrategyDefinition } from './schema';
import { context, PAPER_ACCOUNT, STOCK_A, validDefinition } from './test-fixtures';
import { newWheelDefinition } from './wheel';
import { validateStrategy } from './validate';

/**
 * Time windows on Check Entry / Check Exit (N943, ADR 0236): checks run only
 * when their bar ends inside the window, both times included, never at or
 * after the close; 1st, 2nd and Before the close are judged at their set slot.
 */

const MIN = 60_000;

/** NY wall clock "HH:MM" of an instant. */
const clock = (t: number) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(t));

/** Bar ends every `m` minutes over a session (to its close, included). */
function barEnds(day: string, m: number): number[] {
  const s = regularSession(day)!;
  const out: number[] = [];
  for (let t = Date.parse(s.open) + m * MIN; t <= Date.parse(s.close); t += m * MIN) out.push(t);
  return out;
}

/** The clock times at which a schedule checks over the bar ends given (optionally `late` ms after each). */
function checks(s: Schedule, times: number[], late = 0): string[] {
  let last: string | undefined;
  const out: string[] = [];
  for (const bt of times) {
    const p = scheduledPeriod(s, bt + late, last, bt);
    if (p !== undefined) {
      last = p;
      out.push(clock(bt));
    }
  }
  return out;
}

const every5 = (window?: Schedule['window']): Schedule => ({
  which: 'every',
  bar: '5m',
  days: 'daily',
  ...(window ? { window } : {}),
});

describe('time window (N943)', () => {
  it('checks a 15:50-16:00 Every 5-minute window at 15:50 and 15:55 only: never at the 16:00 bar end', () => {
    expect(checks(every5({ from: '15:50', to: '16:00' }), barEnds('2026-03-10', 5))).toEqual([
      '15:50',
      '15:55',
    ]);
    // Paper's passes come seconds after the bar end: the same checks.
    expect(checks(every5({ from: '15:50', to: '16:00' }), barEnds('2026-03-10', 5), 5_000)).toEqual(
      ['15:50', '15:55'],
    );
  });

  it('without a window, still checks every bar end including 16:00 (unchanged)', () => {
    expect(checks(every5(), barEnds('2026-03-10', 5))).toHaveLength(78);
  });

  it('includes both bounds; from = to is one slot', () => {
    expect(checks(every5({ from: '09:40', to: '09:45' }), barEnds('2026-03-10', 5))).toEqual([
      '09:40',
      '09:45',
    ]);
    expect(checks(every5({ from: '09:40', to: '09:40' }), barEnds('2026-03-10', 5))).toEqual([
      '09:40',
    ]);
    const firstHour = checks(every5({ from: '09:30', to: '10:30' }), barEnds('2026-03-10', 5));
    expect(firstHour[0]).toBe('09:35');
    expect(firstHour.at(-1)).toBe('10:30');
    expect(firstHour).toHaveLength(12);
  });

  it('does not shift on an early-close day (13:00): a 15:50 window never occurs, and 13:00 is after the close', () => {
    expect(checks(every5({ from: '15:50', to: '16:00' }), barEnds('2026-11-27', 5))).toEqual([]);
    expect(checks(every5({ from: '12:50', to: '13:00' }), barEnds('2026-11-27', 5))).toEqual([
      '12:50',
      '12:55',
    ]);
  });

  it('keeps New York wall-clock times across a DST change', () => {
    // 2026-03-06 is EST, 2026-03-09 is EDT.
    for (const day of ['2026-03-06', '2026-03-09'])
      expect(checks(every5({ from: '15:50', to: '16:00' }), barEnds(day, 5))).toEqual([
        '15:50',
        '15:55',
      ]);
  });

  it('tests 1st and 2nd at their set slot: a window after it never fires that day, even on a late check', () => {
    const first: Schedule = {
      which: 'first',
      bar: '5m',
      days: 'daily',
      window: { from: '10:00', to: '10:30' },
    };
    expect(checks(first, barEnds('2026-03-10', 5))).toEqual([]);
    const inside: Schedule = { ...first, window: { from: '09:30', to: '09:35' } };
    expect(checks(inside, barEnds('2026-03-10', 5))).toEqual(['09:35']);
    // The 09:35 check was missed: the next pass (09:41) does not slide into a 09:40-09:45 window.
    const missed: Schedule = { ...first, window: { from: '09:40', to: '09:45' } };
    const late = barEnds('2026-03-10', 1).filter((t) => clock(t) >= '09:41');
    expect(checks(missed, late)).toEqual([]);
    const second: Schedule = {
      which: 'second',
      bar: '5m',
      days: 'daily',
      window: { from: '09:40', to: '09:40' },
    };
    expect(checks(second, barEnds('2026-03-10', 5))).toEqual(['09:40']);
  });

  it('tests Before the close at its set slot (15:55; 12:55 on early-close days)', () => {
    const bc: Schedule = {
      which: 'beforeClose',
      bar: '5m',
      days: 'daily',
      window: { from: '15:50', to: '16:00' },
    };
    expect(checks(bc, barEnds('2026-03-10', 5))).toEqual(['15:55']);
    expect(checks(bc, barEnds('2026-11-27', 5))).toEqual([]);
  });

  it('applies dates: a single date, a first date, a last date', () => {
    const one = every5({
      from: '09:40',
      to: '09:40',
      firstDate: '2026-03-10',
      lastDate: '2026-03-10',
    });
    expect(checks(one, barEnds('2026-03-09', 5))).toEqual([]);
    expect(checks(one, barEnds('2026-03-10', 5))).toEqual(['09:40']);
    expect(checks(one, barEnds('2026-03-11', 5))).toEqual([]);
    const until = every5({ from: '15:50', to: '16:00', lastDate: '2026-03-10' });
    expect(checks(until, barEnds('2026-03-10', 5))).toHaveLength(2);
    expect(checks(until, barEnds('2026-03-11', 5))).toEqual([]);
  });

  it('never fires on kinds checked outside the session', () => {
    const w = { from: '09:30', to: '16:00' };
    const close = Date.parse(regularSession('2026-03-10')!.close);
    for (const s of [
      { which: 'last', bar: '5m', days: 'daily', window: w },
      { which: 'every', bar: '1d', days: 'daily', window: w },
      { which: 'beforeOpen', bar: '5m', days: 'daily', window: w },
    ] as Schedule[])
      expect(scheduledPeriod(s, close + MIN, undefined, close)).toBeUndefined();
    expect(windowAdmits(w, close, '2026-03-10')).toBe(false);
  });

  it('says the window in words', () => {
    expect(windowLabel({ from: '15:50', to: '16:00' })).toBe(
      'only between 3:50 PM and 4:00 PM ET every session',
    );
    expect(
      windowLabel({ from: '09:30', to: '09:40', firstDate: '2027-01-15', lastDate: '2027-01-15' }),
    ).toBe('only between 9:30 AM and 9:40 AM ET on 2027-01-15');
    expect(windowLabel({ from: '09:40', to: '09:40', lastDate: '2027-01-31' })).toBe(
      'only at 9:40 AM ET until 2027-01-31',
    );
    expect(scheduleLabel(every5({ from: '15:50', to: '16:00' }))).toBe(
      'Every 5-minute bar, every trading day, only between 3:50 PM and 4:00 PM ET every session',
    );
  });
});

describe('time window validation (N943)', () => {
  const codes = (def: StrategyDefinition) => {
    const v = validateStrategy(def, { ...context(), now: new Date('2026-12-29T15:00:00Z') });
    return {
      errors: v.errors
        .map((e) => e.code)
        .filter((c) => c.startsWith('window') || c.includes('window')),
      warnings: v.warnings.map((e) => e.code).filter((c) => c.includes('window')),
    };
  };
  const withEntry = (s: Schedule) => {
    const def = validDefinition();
    def.entry.schedule = s;
    return def;
  };

  it('accepts a window on Every, 1st, 2nd and Before the close', () => {
    for (const which of ['every', 'first', 'second', 'beforeClose'] as const)
      expect(
        codes(
          withEntry({ which, bar: '5m', days: 'daily', window: { from: '09:30', to: '16:00' } }),
        ).errors,
      ).toEqual([]);
  });

  it('refuses Last, 1-day bars and Before the open', () => {
    const w = { from: '09:30', to: '16:00' };
    for (const s of [
      { which: 'last', bar: '5m', days: 'daily', window: w },
      { which: 'every', bar: '1d', days: 'daily', window: w },
      { which: 'beforeOpen', bar: '5m', days: 'daily', window: w },
    ] as Schedule[])
      expect(codes(withEntry(s)).errors).toEqual(['window_check_kind']);
  });

  it('refuses from after to, and reversed dates; from = to is valid', () => {
    expect(codes(withEntry(every5({ from: '15:50', to: '09:40' }))).errors).toEqual([
      'window_from_after_to',
    ]);
    expect(codes(withEntry(every5({ from: '09:40', to: '09:40' }))).errors).toEqual([]);
    expect(
      codes(
        withEntry(
          every5({ from: '09:40', to: '09:45', firstDate: '2027-02-01', lastDate: '2027-01-01' }),
        ),
      ).errors,
    ).toEqual(['window_dates_reversed']);
  });

  it('warns on windows that never fire', () => {
    expect(codes(withEntry(every5({ from: '09:52', to: '09:54' }))).warnings).toEqual([
      'window_no_bar_end',
    ]);
    expect(codes(withEntry(every5({ from: '07:00', to: '09:00' }))).warnings).toEqual([
      'window_outside_session',
    ]);
    expect(
      codes(
        withEntry(
          every5({ from: '09:40', to: '09:45', firstDate: '2026-12-01', lastDate: '2026-12-01' }),
        ),
      ).warnings,
    ).toEqual(['window_passed']);
    expect(
      codes(
        withEntry(
          every5({ from: '09:40', to: '09:45', firstDate: '2026-12-25', lastDate: '2026-12-25' }),
        ),
      ).warnings,
    ).toEqual(['window_no_trading_day']);
  });

  it('warns that stops in Exit when are only checked inside an exit window', () => {
    const def = validDefinition();
    def.exit.schedule = every5({ from: '09:40', to: '09:45' });
    def.exit.rules = [{ kind: 'timeStop', id: 'ts', barsHeld: 5 }];
    expect(codes(def).warnings).toEqual(['exit_window_stops']);
  });

  it('refuses a window in an options process', () => {
    const def = newWheelDefinition({
      underlyingId: STOCK_A,
      accountId: PAPER_ACCOUNT,
      price: 730,
      units: 1,
    });
    def.entry.schedule = {
      which: 'first',
      bar: '30m',
      days: 'daily',
      window: { from: '10:00', to: '10:30' },
    };
    expect(validateStrategy(def, context()).errors.map((e) => e.code)).toContain('window_process');
  });

  it('keeps a stored definition without a window exactly as saved', () => {
    const def = validDefinition();
    def.entry.schedule = { which: 'every', bar: '5m', days: 'daily' };
    const parsed = parseDefinition(JSON.parse(JSON.stringify(def)));
    expect(parsed.entry.schedule).toEqual({ which: 'every', bar: '5m', days: 'daily' });
    expect('window' in (parsed.entry.schedule ?? {})).toBe(false);
  });
});
