import { describe, expect, it } from 'vitest';
import type { FundamentalObservation } from '@tm/domain';
import { shareRows } from '../src/lab-shares';

const obs = (
  field: string,
  value: string,
  accession: string,
  availableFrom: string,
): FundamentalObservation =>
  ({
    field,
    value,
    periodEnd: '2016-03-31',
    availableFrom,
    accession,
    form: '10-Q',
  }) as FundamentalObservation;

describe('members’ share counts as filed (index outlook §5)', () => {
  it('keeps one share count a filing with its acceptance time, nothing else', () => {
    const rows = shareRows('id-1', 'AAPL', [
      obs('revenue_ttm', '1', 'a1', '2016-04-27T20:30:00Z'),
      obs('shares', '5500000000', 'a1', '2016-04-27T20:30:00Z'),
      obs('shares', '5500000000', 'a1', '2016-04-27T20:30:00Z'),
      obs('shares', '0', 'a2', '2016-07-27T20:30:00Z'),
      obs('shares', '5450000000', 'a3', '2016-10-26T20:30:00Z'),
    ]);
    expect(rows.map((r) => [r.accession, r.shares, r.availableFrom])).toEqual([
      ['a1', 5_500_000_000, '2016-04-27T20:30:00Z'],
      ['a3', 5_450_000_000, '2016-10-26T20:30:00Z'],
    ]);
    expect(rows[0]).toMatchObject({ instrumentId: 'id-1', symbol: 'AAPL', form: '10-Q' });
  });
});
