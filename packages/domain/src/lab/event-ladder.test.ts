import { describe, expect, it } from 'vitest';
import { labEventFamily } from './event-saved';
import { labEventRungs, labLadderTries, labNeighbours } from './event-ladder';
import type { LabEventSource } from './event';

const QQQ = '00000000-0000-4000-8000-00000000e001';
const source: LabEventSource = {
  kind: 'event',
  event: {
    kind: 'group',
    id: 'g',
    op: 'and',
    negate: false,
    children: [
      {
        kind: 'comparison',
        id: 'c',
        left: {
          kind: 'indicator',
          id: 'e',
          name: 'STREAK',
          params: { direction: 'down', minPct: 0 },
          field: 'close',
          offset: 0,
          instrumentId: QQQ,
          interval: '1d',
          adjustment: 'split_and_dividend',
          session: 'regular',
        },
        operator: 'gte',
        right: { kind: 'constant', id: 'k', value: '3' },
      },
      {
        kind: 'comparison',
        id: 'c2',
        left: { kind: 'market', id: 'm', field: 'close', instrumentId: QQQ } as never,
        operator: 'gt',
        right: { kind: 'constant', id: 'k2', value: '0.5' },
      },
    ],
  },
  symbols: { [QQQ]: 'QQQ' },
  on: { kind: 'named', symbol: 'QQQ' },
  watch: { kind: 'same' },
  count: 'first',
  cooldown: 10,
  ladder: true,
};

describe('The ladder (N975)', () => {
  it('moves each of the first two numbers one step down and up, in one family', () => {
    const rungs = labEventRungs(source);
    expect(rungs.map((r) => r.setting)).toEqual([
      'the 1st number 3 → 2',
      'the 1st number 3 → 4',
      'the 2nd number 0.5 → 0.4',
      'the 2nd number 0.5 → 0.6',
    ]);
    for (const r of rungs) {
      expect(r.source.ladder).toBeUndefined();
      expect(labEventFamily(r.source, 'day')).toBe(labEventFamily(source, 'day'));
    }
    // The event as run is untouched.
    expect(JSON.stringify(source.event)).toContain('"value":"3"');
  });

  it('never crosses zero, and counts a ladder as a few tries', () => {
    expect(labNeighbours(1)).toEqual([2]);
    expect(labNeighbours(-1)).toEqual([-2]);
    expect(labNeighbours(0)).toEqual([-1, 1]);
    expect(labLadderTries(5)).toBe(3);
    expect(labLadderTries(1)).toBe(1);
  });
});
