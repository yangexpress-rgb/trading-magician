import { describe, expect, it } from 'vitest';
import { storeNightDue } from './update-watch';

const at = (iso: string) => storeNightDue(new Date(iso));

// From 8 PM the evening before (N949; was the 10 PM start).
describe('the night whose update was due last (N892)', () => {
  it('changes at 6 AM New York of a trading day', () => {
    const before = { day: '2026-12-28', from: '2026-12-28T01:00:00.000Z', through: '2026-12-24' };
    expect(at('2026-12-28T11:00:00Z')).toEqual(before);
    expect(at('2026-12-29T10:59:59Z')).toEqual(before);
    expect(at('2026-12-29T11:00:00Z')).toEqual({
      day: '2026-12-29',
      from: '2026-12-29T01:00:00.000Z',
      through: '2026-12-28',
    });
  });

  it('stays the one before over a weekend and a holiday', () => {
    // Christmas is a Friday in 2026: Thursday's night stands until Monday 6 AM.
    for (const now of ['2026-12-25T15:00:00Z', '2026-12-26T15:00:00Z', '2026-12-28T10:59:00Z'])
      expect(at(now).day).toBe('2026-12-24');
  });

  it('keeps New York’s clock in summer', () => {
    expect(at('2026-07-08T09:59:00Z').day).toBe('2026-07-07');
    expect(at('2026-07-08T10:00:00Z')).toEqual({
      day: '2026-07-08',
      from: '2026-07-08T00:00:00.000Z',
      through: '2026-07-07',
    });
  });
});
