import { describe, expect, it } from 'vitest';
import {
  labConditionLine,
  labCostsLine,
  labObjectiveLine,
  LAB_DEFAULT_OBJECTIVE,
  LAB_ENGINE_KNOWS,
  LabObjective,
  labObjectivePeriod,
  labObjectiveSource,
  labRunTypeLine,
  labWinBars,
} from './objective';

const stored: LabObjective = { ...LAB_DEFAULT_OBJECTIVE };
delete stored.period;
delete stored.source;

describe('period and source (N898)', () => {
  it('reads an objective stored before them exactly as it was written', () => {
    const parsed = LabObjective.parse(stored);
    expect(parsed).toEqual(stored);
    expect('period' in parsed).toBe(false);
    expect(labObjectivePeriod(parsed)).toBe('day');
    expect(labObjectiveSource(parsed)).toEqual({ kind: 'search' });
    expect(labRunTypeLine(parsed)).toBe('Search combinations, daily bars');
  });

  it('refuses unknown periods and sources; hourly bars run since N914, 5-minute N915, 1-minute N916', () => {
    const one = LabObjective.safeParse({ ...stored, period: '15m' });
    expect(one.success).toBe(false);
    expect(one.error?.issues[0]?.path).toEqual(['period']);
    expect(LabObjective.safeParse({ ...stored, period: '1h' }).success).toBe(true);
    expect(LabObjective.safeParse({ ...stored, period: '5m' }).success).toBe(true);
    const named = (column: string, period: 'day' | '1h' | '5m' | '1m') =>
      LabObjective.safeParse({
        ...stored,
        period,
        source: { kind: 'named', rules: [[{ column, side: 'ge', q: 0.9 }]] },
      }).success;
    expect(named('since_open', '1h')).toBe(true);
    expect(named('since_open', 'day')).toBe(false);
    expect(named('ret[n=1]', '1h')).toBe(true);
    expect(named('bar', '5m')).toBe(true);
    expect(named('bar', '1h')).toBe(false);
    expect(named('hour', '5m')).toBe(false);
    expect(named('since_open', '5m')).toBe(true);
    expect(named('minute', '1m')).toBe(true);
    expect(named('minute', '5m')).toBe(false);
    expect(LabObjective.safeParse({ ...stored, source: { kind: 'magic' } }).success).toBe(false);
    expect(LabObjective.safeParse(LAB_DEFAULT_OBJECTIVE).success).toBe(true);
  });

  it('counts a win in bars and says what the engine knows', () => {
    expect(labWinBars(LAB_DEFAULT_OBJECTIVE.win)).toBe(10);
    expect(LAB_ENGINE_KNOWS.periods).toEqual(['day', '1h', '5m', '1m']);
    expect(LAB_ENGINE_KNOWS.sources).toContain('search');
    expect(LAB_ENGINE_KNOWS.wins).toEqual(['triple_barrier', 'forward_return', 'spike']);
  });
});

describe('named rules (N899)', () => {
  const named = (rules: unknown) => ({ ...stored, source: { kind: 'named', rules } });
  const top = { column: 'ret[n=1]', side: 'ge', q: 0.9 } as const;

  it('takes up to ten rules of up to three library features on tenths', () => {
    expect(LabObjective.safeParse(named([[top]])).success).toBe(true);
    expect(LabObjective.safeParse(named(Array.from({ length: 11 }, () => [top]))).success).toBe(
      false,
    );
    expect(LabObjective.safeParse(named([[{ ...top, q: 0.95 }]])).success).toBe(false);
    expect(LabObjective.safeParse(named([[{ ...top, column: 'nope' }]])).success).toBe(false);
    expect(LabObjective.safeParse(named([[top, { ...top, side: 'le', q: 0.1 }]])).success).toBe(
      false,
    );
    expect(LabObjective.safeParse(named([])).success).toBe(false);
  });

  it('refuses a rule of market features alone', () => {
    const r = LabObjective.safeParse(named([[{ column: 'mkt:VIX:level', side: 'ge', q: 0.9 }]]));
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe(
      'A rule needs at least one condition on the stock itself',
    );
    const pair = [top, { column: 'mkt:VIX:level', side: 'ge', q: 0.9 }];
    expect(LabObjective.safeParse(named([pair])).success).toBe(true);
  });

  it('says each condition in words and is a source the engine knows', () => {
    expect(labConditionLine(top)).toBe('Return over n bars (n 1) in the top 10%');
    expect(labConditionLine({ ...top, side: 'le', q: 0.1 })).toBe(
      'Return over n bars (n 1) in the bottom 10%',
    );
    expect(LAB_ENGINE_KNOWS.sources).toEqual(['search', 'precursor', 'named', 'event']);
    expect(labRunTypeLine(named([[top]]) as LabObjective)).toBe('Test rules I name, daily bars');
  });
});

describe('spike win and precursor source (N900, N901)', () => {
  it('reads a spike in bars and says it in words', () => {
    const o = LabObjective.parse({
      ...stored,
      win: { kind: 'spike', movePct: 5, bars: 3 },
      source: { kind: 'precursor', keep: 20 },
    });
    expect(labWinBars(o.win)).toBe(3);
    expect(labRunTypeLine(o)).toBe('What came before the winners, daily bars');
    expect(LAB_ENGINE_KNOWS.wins).toContain('spike');
    expect(LAB_ENGINE_KNOWS.sources).toContain('precursor');
    expect(
      LabObjective.safeParse({ ...stored, source: { kind: 'precursor', keep: 0 } }).success,
    ).toBe(false);
  });
});

describe('run wording by period (N950)', () => {
  const win = { kind: 'triple_barrier', targetPct: 1, stopPct: 0.5, sessions: 60 } as const;
  it('keeps the daily words unchanged', () => {
    expect(labObjectiveLine({ ...stored, win })).toBe(
      'S&P 500 stocks that gain 1% before they lose 0.5%, within 60 sessions',
    );
    expect(labCostsLine(stored)).toBe(
      "Buys at the next session's open after the signal, sells at the open after an exit; 5 bps slippage each way, as the app's back tests.",
    );
  });
  it('counts bars and fills at the next bar on intraday runs', () => {
    const o = { ...stored, win, period: '1m' } as const;
    expect(labObjectiveLine(o)).toBe(
      'S&P 500 stocks that gain 1% before they lose 0.5%, within 60 1-minute bars',
    );
    expect(labCostsLine(o)).toMatch(/^Buys at the next 1-minute bar's open after the signal/);
    expect(labCostsLine(o)).toMatch(/past the close into the next session\.$/);
    expect(
      labObjectiveLine({
        ...stored,
        period: '1h',
        win: { kind: 'spike', movePct: 3, bars: 2 },
      } as LabObjective),
    ).toBe('S&P 500 stocks that close at least 3% up within 2 hourly bars of buying');
  });
});
