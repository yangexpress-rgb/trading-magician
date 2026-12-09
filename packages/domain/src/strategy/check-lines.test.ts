import { describe, expect, it } from 'vitest';
import { CONTEXT_INSTRUMENT_ID, type ConditionGroup } from './index';
import { conditionCheckLines, formatCheckValue } from './text';

const pos = (id: string, field: 'gain_pct' | 'days_held' | 'off_peak_pct') => ({
  kind: 'position' as const,
  id,
  field,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  interval: '1d' as const,
  adjustment: 'split_and_dividend' as const,
  session: 'regular' as const,
});
const gte = (id: string, left: ReturnType<typeof pos>, value: string) => ({
  kind: 'comparison' as const,
  id,
  operator: 'gte' as const,
  left,
  right: { kind: 'constant' as const, id: `${id}-k`, value },
});
/** Pattern #13's Exit when (S00039-SD): Gain % ≥ 8 OR days held ≥ 15 OR off best close % ≥ 8. */
const exit: ConditionGroup = {
  kind: 'group',
  id: 'x',
  op: 'or',
  negate: false,
  children: [
    gte('g', pos('gain', 'gain_pct'), '8'),
    gte('d', pos('days', 'days_held'), '15'),
    gte('p', pos('peak', 'off_peak_pct'), '8'),
  ],
};
const none = () => undefined;

describe('conditionCheckLines (N657)', () => {
  it("reads COIN's Dec 7 check as recorded: 7.87 is under 8, nothing held", () => {
    const lines = conditionCheckLines(
      exit,
      { gain: '7.8746880336266911861', days: '1', peak: '0' },
      none,
    );
    expect(lines).toEqual([
      { text: 'this instrument position gain % ≥ 8', value: '7.87', met: false },
      { text: 'this instrument position trading days held ≥ 15', value: '1', met: false },
      { text: 'this instrument position off best close since entry % ≥ 8', value: '0', met: false },
    ]);
  });

  it('reads the Dec 8 check: 8.006 holds, so the line shows it met', () => {
    const [gain] = conditionCheckLines(exit, { gain: '8.0060422960725075529' }, none);
    expect(gain).toMatchObject({ value: '8.01', met: true });
  });

  it('says nothing about a comparison whose value was not recorded', () => {
    const lines = conditionCheckLines(exit, {}, none);
    expect(lines.map((l) => [l.value, l.met])).toEqual([
      [null, null],
      [null, null],
      [null, null],
    ]);
  });

  it('compares on the exact recorded value, not the rounded one', () => {
    const [gain] = conditionCheckLines(exit, { gain: '7.996' }, none);
    expect(gain).toMatchObject({ value: '8.00', met: false });
  });

  it('formats whole numbers without decimals', () => {
    expect(formatCheckValue('15')).toBe('15');
    expect(formatCheckValue('98.554')).toBe('98.55');
    expect(formatCheckValue('n/a')).toBe('n/a');
  });
});
