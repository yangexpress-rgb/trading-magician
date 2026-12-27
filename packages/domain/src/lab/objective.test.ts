import { describe, expect, it } from 'vitest';
import {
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

  it('refuses the reserved periods and unknown sources', () => {
    const hour = LabObjective.safeParse({ ...stored, period: '1h' });
    expect(hour.success).toBe(false);
    expect(hour.error?.issues[0]?.path).toEqual(['period']);
    expect(LabObjective.safeParse({ ...stored, source: { kind: 'magic' } }).success).toBe(false);
    expect(LabObjective.safeParse(LAB_DEFAULT_OBJECTIVE).success).toBe(true);
  });

  it('counts a win in bars and says what the engine knows', () => {
    expect(labWinBars(LAB_DEFAULT_OBJECTIVE.win)).toBe(10);
    expect(LAB_ENGINE_KNOWS.periods).toEqual(['day']);
    expect(LAB_ENGINE_KNOWS.sources).toContain('search');
    expect(LAB_ENGINE_KNOWS.wins).toEqual(['triple_barrier', 'forward_return']);
  });
});
