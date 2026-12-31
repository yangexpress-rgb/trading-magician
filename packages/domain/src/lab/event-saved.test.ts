import { describe, expect, it } from 'vitest';
import { CONTEXT_INSTRUMENT_ID } from '../strategy/evaluate';
import type { LabEventSource } from './event';
import { labEventFamily } from './event-saved';

const QQQ = '00000000-0000-4000-8000-000000000111';
const streak = (inst: string, n: string, minPct = 0, id = 'a') => ({
  kind: 'group' as const,
  id: `g${id}`,
  op: 'and' as const,
  negate: false,
  children: [
    {
      kind: 'comparison' as const,
      id: `c${id}`,
      left: {
        kind: 'indicator' as const,
        id: `i${id}`,
        name: 'STREAK',
        params: { direction: 'down', minPct },
        field: 'close' as const,
        offset: 0,
        instrumentId: inst,
        interval: '1d' as const,
        adjustment: 'split_and_dividend' as const,
        session: 'regular' as const,
      },
      operator: 'gte' as const,
      right: { kind: 'constant' as const, id: `k${id}`, value: n },
    },
  ],
});
const source = (event: ReturnType<typeof streak>, on: LabEventSource['on']): LabEventSource =>
  ({
    kind: 'event',
    event,
    symbols: { [QQQ]: 'QQQ' },
    on,
    watch: { kind: 'same' },
    count: 'first',
    cooldown: 10,
  }) as LabEventSource;

describe('the family of an event (v3 §6)', () => {
  it('is the same at neighbouring settings, whatever the builder ids', () => {
    const a = labEventFamily(
      source(streak(QQQ, '3', 0, 'a'), { kind: 'named', symbol: 'QQQ' }),
      'day',
    );
    const b = labEventFamily(
      source(streak(QQQ, '4', 0.5, 'b'), { kind: 'named', symbol: 'QQQ' }),
      'day',
    );
    expect(a).toBe(b);
  });

  it('differs for another instrument, way of looking, bar or rule', () => {
    const base = labEventFamily(source(streak(QQQ, '3'), { kind: 'named', symbol: 'QQQ' }), 'day');
    expect(
      labEventFamily(source(streak(CONTEXT_INSTRUMENT_ID, '3'), { kind: 'each' }), 'day'),
    ).not.toBe(base);
    expect(
      labEventFamily(source(streak(QQQ, '3'), { kind: 'named', symbol: 'QQQ' }), '1h'),
    ).not.toBe(base);
    const up = streak(QQQ, '3');
    up.children[0]!.left.params.direction = 'up';
    expect(labEventFamily(source(up, { kind: 'named', symbol: 'QQQ' }), 'day')).not.toBe(base);
    const lt = streak(QQQ, '3');
    (lt.children[0] as { operator: string }).operator = 'lt';
    expect(labEventFamily(source(lt, { kind: 'named', symbol: 'QQQ' }), 'day')).not.toBe(base);
  });
});
