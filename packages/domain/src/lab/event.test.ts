import { describe, expect, it } from 'vitest';
import { CONTEXT_INSTRUMENT_ID } from '../strategy/evaluate';
import { labEventProblem, labEventWithIds, labRunReviewNote } from './event';
import { labEventPromising } from './result';
import {
  LAB_DEFAULT_OBJECTIVE,
  LAB_ENGINE_KNOWS,
  LabObjective,
  labObjectiveLine,
} from './objective';

/** After an event I choose (design v3, N968): the objective's event and what the form refuses. */

const QQQ = '00000000-0000-4000-8000-00000000e001';
const VIX = '00000000-0000-4000-8000-00000000e003';
const src = (instrumentId: string, interval = '1d') => ({
  instrumentId,
  interval,
  adjustment: 'split_and_dividend',
  session: 'regular',
});
const streak = (instrumentId: string) => ({
  kind: 'comparison',
  id: 'c1',
  left: {
    kind: 'indicator',
    id: 'e1',
    name: 'STREAK',
    params: { direction: 'down', minPct: 0 },
    field: 'close',
    offset: 0,
    ...src(instrumentId),
  },
  operator: 'gte',
  right: { kind: 'constant', id: 'k1', value: '3' },
});
const group = (...children: unknown[]) => ({
  kind: 'group',
  id: 'g',
  op: 'and',
  negate: false,
  children,
});

function objective(source: Record<string, unknown>) {
  return {
    ...LAB_DEFAULT_OBJECTIVE,
    win: { kind: 'spike', movePct: 3, bars: 10 },
    source: {
      kind: 'event',
      event: group(streak(QQQ)),
      symbols: { [QQQ]: 'QQQ' },
      on: { kind: 'named', symbol: 'QQQ' },
      watch: { kind: 'same' },
      count: 'first',
      cooldown: 10,
      ...source,
    },
  };
}

describe('an event run’s objective', () => {
  it('QQQ lower three sessions in a row, watched on QQQ, parses and reads in words', () => {
    const o = LabObjective.parse(objective({}));
    expect(labObjectiveLine(o)).toBe(
      'After the event on QQQ, watched on QQQ: a close at least 3% up within 10 sessions of buying',
    );
    expect(LAB_ENGINE_KNOWS.sources).toContain('event');
  });

  it('each stock needs a value of each stock, and no cooldown', () => {
    const each = objective({ on: { kind: 'each' }, cooldown: 0 });
    expect(LabObjective.safeParse(each).success).toBe(false);
    const ok = objective({
      on: { kind: 'each' },
      cooldown: 0,
      event: group(streak(CONTEXT_INSTRUMENT_ID)),
      symbols: {},
    });
    expect(LabObjective.safeParse(ok).success).toBe(true);
    expect(LabObjective.safeParse({ ...ok, source: { ...ok.source, cooldown: 10 } }).success).toBe(
      false,
    );
  });

  it('a named instrument waits the window: the cooldown is the win’s bars', () => {
    expect(LabObjective.safeParse(objective({ cooldown: 3 })).success).toBe(false);
  });

  it('refuses what Pattern Lab’s bars can’t answer, in plain words', () => {
    const refused = (
      event: unknown,
      symbols: Record<string, string> = { [QQQ]: 'QQQ', [VIX]: 'VIX' },
    ) =>
      labEventProblem(
        { event: event as never, symbols, on: { kind: 'named', symbol: 'QQQ' } },
        'day',
      );
    const vwap = streak(QQQ);
    (vwap.left as { field: string }).field = 'vwap';
    expect(refused(group(vwap))).toMatch(/open, high, low, close and volume only/);
    const hourly = streak(QQQ);
    Object.assign(hourly.left, { interval: '1h' });
    expect(refused(group(hourly))).toMatch(/run’s own bars/);
    const vix = streak(VIX);
    Object.assign(vix.left, { interval: '1h' });
    expect(refused(group(vix))).toMatch(/VIX is read on its daily values only/);
    expect(
      refused(
        group({
          kind: 'comparison',
          id: 'p',
          left: { kind: 'position', id: 'x', field: 'days_held', ...src(QQQ) },
          operator: 'gte',
          right: { kind: 'constant', id: 'k', value: '1' },
        }),
      ),
    ).toMatch(/Position values/);
    expect(refused(group())).toMatch(/at least one condition/);
    expect(refused(group(streak(QQQ)), {})).toMatch(/does not know/);
    expect(refused(group(streak(QQQ)))).toBeUndefined();
    // The VIX is only watched (N985, run 41): looked for on it alone, it would never be counted.
    const onVix = (on: string) =>
      labEventProblem(
        {
          event: group(streak(VIX)) as never,
          symbols: { [VIX]: 'VIX' },
          on: { kind: 'named', symbol: on },
        },
        'day',
      );
    expect(onVix('VIX')).toMatch(/VIX is only watched/);
    expect(onVix('SPY')).toBeUndefined();
    // Hourly runs (N971): SPY, QQQ, the VIX's daily values and the members; the ETFs too (N976).
    const hour = streak(QQQ);
    Object.assign(hour.left, { interval: '1h' });
    const onHours = (on: string, watch?: string) =>
      labEventProblem(
        {
          event: group(hour) as never,
          symbols: { [QQQ]: 'QQQ' },
          on: { kind: 'named', symbol: on },
          ...(watch ? { watch: { kind: 'named' as const, symbol: watch } } : {}),
        },
        '1h',
      );
    expect(onHours('QQQ')).toBeUndefined();
    expect(onHours('QQQ', 'TQQQ')).toBeUndefined();
    // On minute bars (N976): one named instrument, not each stock nor every stock, for now.
    const minute = streak(QQQ);
    Object.assign(minute.left, { interval: '5m' });
    const onMinutes = (on: { kind: 'each' } | { kind: 'named'; symbol: string }, every = false) =>
      labEventProblem(
        {
          event: group(minute) as never,
          symbols: { [QQQ]: 'QQQ' },
          on,
          watch: every ? { kind: 'every' } : { kind: 'same' },
        },
        '5m',
      );
    expect(onMinutes({ kind: 'named', symbol: 'QQQ' })).toBeUndefined();
    expect(onMinutes({ kind: 'each' })).toMatch(/more memory/);
    expect(onMinutes({ kind: 'named', symbol: 'QQQ' }, true)).toMatch(/more memory/);
    expect(
      labEventProblem(
        {
          event: group(streak(QQQ)) as never,
          symbols: { [QQQ]: 'QQQ' },
          on: { kind: 'each' },
          watch: { kind: 'every' },
        },
        'day',
      ),
    ).toMatch(/same stock/);
  });

  it('events run on daily bars at first', () => {
    expect(LabObjective.safeParse({ ...objective({}), period: '1h' }).success).toBe(false);
  });

  it('points the builder’s ids at other ids and binds “this stock”', () => {
    const e = labEventWithIds(
      group(streak(QQQ), streak(CONTEXT_INSTRUMENT_ID)) as never,
      (id) => `lab:${id}`,
      'stock-1',
    );
    const ids = e.children.map((c) => (c as { left: { instrumentId: string } }).left.instrumentId);
    expect(ids).toEqual([`lab:${QQQ}`, 'stock-1']);
  });
});

describe('standings, the calendar and earnings in events (N981)', () => {
  const metric = (metric: string, instrumentId: string, params: Record<string, unknown> = {}) => ({
    kind: 'metric',
    id: 'm1',
    metric,
    params,
    instrumentId,
  });
  const cmp = (left: unknown, operator: string, value?: string) => ({
    kind: 'comparison',
    id: 'c',
    left,
    operator,
    ...(value === undefined ? {} : { right: { kind: 'constant', id: 'k', value } }),
  });
  const problem = (event: unknown, on: 'each' | 'named') =>
    labEventProblem(
      {
        event: group(event) as never,
        symbols: on === 'named' ? { [QQQ]: 'QQQ' } : {},
        on: on === 'named' ? { kind: 'named', symbol: 'QQQ' } : { kind: 'each' },
      },
      'day',
    );
  const ret = (id: string) => metric('return_days', id, { lookbackDays: 1, skipDays: 0 });

  it('a tenth among the members fits each stock only, on its own metric', () => {
    expect(problem(cmp(ret(CONTEXT_INSTRUMENT_ID), 'top_tenth'), 'each')).toBeUndefined();
    expect(problem(cmp(ret(CONTEXT_INSTRUMENT_ID), 'bottom_quintile'), 'each')).toBeUndefined();
    expect(problem(cmp(ret(QQQ), 'top_tenth'), 'named')).toMatch(/standing across the universe/);
  });

  it('the trading day of the month fits any daily event', () => {
    const day = metric('trading_day_of_month', QQQ, { from: 'end' });
    expect(problem(cmp(day, 'eq', '2'), 'named')).toBeUndefined();
  });

  it('an earnings reaction is read on each stock’s own releases only', () => {
    const each = metric('earnings_reaction', CONTEXT_INSTRUMENT_ID);
    expect(problem(cmp(each, 'gte', '0.05'), 'each')).toBeUndefined();
    expect(problem(cmp(metric('earnings_reaction', QQQ), 'gte', '0.05'), 'named')).toMatch(
      /each S&P 500 stock/,
    );
  });
});

describe('"promising" (N983)', () => {
  const yard = (diff: number, stat: number) => ({
    key: 'other' as const,
    words: 'x',
    move: 0,
    diff,
    stat,
    bar: 2,
    pass: false,
    barLow: -2,
    passFall: false,
    bar80: 1,
    bar20: -1,
    judged: true,
  });
  const years = (...d: number[]) =>
    d.map((diff, i) => ({ year: 2016 + i, events: 5, move: 0, diff }));
  it('needs both yardsticks past the 80th percentile on the side, and more than half the years', () => {
    const ok = { yardsticks: [yard(0.01, 1.5), yard(0.008, 1.2)], years: years(1, 1, -1) };
    expect(labEventPromising(ok)).toBe('rise');
    expect(labEventPromising({ ...ok, years: years(1, -1) })).toBeUndefined();
    expect(
      labEventPromising({ ...ok, yardsticks: [yard(0.01, 1.5), yard(0.008, 0.9)] }),
    ).toBeUndefined();
    expect(labEventPromising({ ...ok, heldAs: 'rise' })).toBeUndefined();
    // A fall is read only when a fall or either was tested.
    const fall = { yardsticks: [yard(-0.01, -1.5), yard(-0.008, -1.2)], years: years(-1, -1, 1) };
    expect(labEventPromising(fall)).toBeUndefined();
    expect(labEventPromising({ ...fall, side: 'fall' })).toBe('fall');
    expect(labEventPromising({ ...fall, side: 'either' })).toBe('fall');
  });
});

describe('runs under review (N989)', () => {
  it('notes runs 45 to 53 only, and leaves the named runs alone', () => {
    for (const n of [45, 48, 49, 53]) expect(labRunReviewNote(n)).toMatch(/^Under review/);
    for (const n of [37, 40, 44, 54]) expect(labRunReviewNote(n)).toBeNull();
  });
});
