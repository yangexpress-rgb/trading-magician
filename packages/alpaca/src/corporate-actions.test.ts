import { describe, expect, it } from 'vitest';
import { describeCorporateAction, fetchCorporateActions } from './corporate-actions';

/** Alpaca's corporate actions beyond dividends (N662, ADR 0181). */

function client(pages: unknown[]) {
  const asked: Record<string, unknown>[] = [];
  return {
    asked,
    data: async <T>(_path: string, query: object = {}) => {
      asked.push(query as Record<string, unknown>);
      return pages[asked.length - 1] as T;
    },
  };
}

describe('Alpaca corporate actions', () => {
  it('reads splits, mergers, spin-offs and name changes across pages', async () => {
    const c = client([
      {
        corporate_actions: {
          forward_splits: [
            {
              id: 'a1',
              symbol: 'NVDA',
              new_rate: 10,
              old_rate: 1,
              process_date: '2026-12-15',
              ex_date: '2026-12-15',
            },
          ],
          cash_mergers: [
            {
              id: 'a2',
              acquirer_symbol: 'BIG',
              acquiree_symbol: 'SML',
              rate: 42.5,
              process_date: '2026-12-20',
              effective_date: '2026-12-19',
            },
          ],
          cash_dividends: [{ id: 'skip', symbol: 'NVDA', rate: 0.01 }],
        },
        next_page_token: 'p2',
      },
      {
        corporate_actions: {
          spin_offs: [
            { id: 'a3', source_symbol: 'PAR', new_symbol: 'KID', source_rate: 1, new_rate: 0.5 },
          ],
          name_changes: [
            { id: 'a4', old_symbol: 'OLD', new_symbol: 'NEW', process_date: '2026-12-10' },
          ],
          reverse_splits: [{ id: 'bad' }],
        },
        next_page_token: null,
      },
    ]);
    const got = await fetchCorporateActions(
      c,
      ['NVDA', 'SML', 'PAR', 'OLD'],
      '2026-12-06',
      '2027-01-08',
    );
    expect(c.asked).toHaveLength(2);
    expect(c.asked[0]).toMatchObject({ symbols: 'NVDA,SML,PAR,OLD', start: '2026-12-06' });
    expect(String(c.asked[0]!.types)).not.toContain('cash_dividend');
    expect(c.asked[1]!.page_token).toBe('p2');
    expect(got.map((a) => [a.id, a.kind, a.symbol, a.otherSymbol])).toEqual([
      ['a1', 'forward_split', 'NVDA', null],
      ['a2', 'cash_merger', 'SML', 'BIG'],
      ['a3', 'spin_off', 'PAR', 'KID'],
      ['a4', 'name_change', 'OLD', 'NEW'],
    ]);
    expect(got[1]!.cashRate).toBe(42.5);
    expect(got[1]!.effectiveDate).toBe('2026-12-19');
    expect(got.map(describeCorporateAction)).toEqual([
      'NVDA 10-for-1 split',
      'SML acquired for cash by BIG ($42.5 a share)',
      'PAR spin-off of KID',
      'OLD renamed to NEW',
    ]);
  });

  it('asks 50 symbols at a time', async () => {
    const symbols = Array.from({ length: 120 }, (_, i) => `S${i}`);
    const c = client([{}, {}, {}]);
    await fetchCorporateActions(c, symbols, '2026-12-06', '2027-01-08');
    expect(c.asked.map((q) => String(q.symbols).split(',').length)).toEqual([50, 50, 20]);
  });

  it('describes a reverse split', () => {
    expect(
      describeCorporateAction({
        id: 'r',
        kind: 'reverse_split',
        symbol: 'TINY',
        otherSymbol: null,
        processDate: null,
        effectiveDate: null,
        oldRate: 10,
        newRate: 1,
        cashRate: null,
      }),
    ).toBe('TINY 1-for-10 reverse split');
  });
});
