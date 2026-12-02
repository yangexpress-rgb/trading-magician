import { describe, expect, it } from 'vitest';
import { filtersToSearch, parseOrderFilters } from './order-filters';

const STRATEGY = '7d4f0c2e-5b1a-4c3d-9e8f-0a1b2c3d4e5f';
const RUN = '6ab951f4-8fa4-4be9-9c7c-6789e091fafd';
const ACCOUNT = '1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5';

const from = (qs: string) => {
  const p = new URLSearchParams(qs);
  return parseOrderFilters((k) => p.get(k) ?? undefined);
};

describe('parseOrderFilters', () => {
  it('reads every filter the app writes into a link', () => {
    expect(
      from(
        `strategy=${STRATEGY}&runtime=${RUN}&account=${ACCOUNT}&type=options&view=closed&phase=exit&from=2026-12-01&to=2026-12-01&page=3`,
      ),
    ).toEqual({
      view: 'closed',
      strategyId: STRATEGY,
      runtimeId: RUN,
      accountId: ACCOUNT,
      type: 'options',
      phase: 'exit',
      from: '2026-12-01',
      to: '2026-12-01',
      page: '3',
    });
  });

  it('reads the links notifications store', () => {
    expect(from(`strategy=${STRATEGY}`)).toEqual({ view: 'all', strategyId: STRATEGY });
    expect(from(`account=${ACCOUNT}`)).toEqual({ view: 'all', accountId: ACCOUNT });
  });

  it('drops malformed or unknown values instead of failing', () => {
    expect(
      from('strategy=nope&type=bonds&view=everything&from=yesterday&page=0&page=x&other=1'),
    ).toEqual({ view: 'all' });
    expect(from('page=1')).toEqual({ view: 'all' });
  });

  it('round-trips through filtersToSearch', () => {
    const f = from(`runtime=${RUN}&view=working&type=stock_etf`);
    const qs = filtersToSearch(f, new URLSearchParams('started=abc'));
    expect(from(qs.slice(1))).toEqual(f);
    expect(new URLSearchParams(qs).get('started')).toBe('abc');
  });
});
