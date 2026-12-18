import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountSplit } from './account-split';

describe('AccountSplit (N778, spec Dec 18 P1-1)', () => {
  it('shows each account as its strategies plus what no strategy accounts for', () => {
    const html = renderToStaticMarkup(
      <AccountSplit
        rows={[
          {
            accountId: 'a1',
            accountName: 'PAPER-Alpaca ****5899',
            accountMode: 'paper',
            sessionDate: '2026-12-17',
            basis: 'broker',
            total: '-1471.21',
            strategies: '78.79',
            notAssigned: '-1550.00',
          },
        ]}
      />,
    );
    expect(html).toContain('PAPER-Alpaca ****5899');
    expect(html).toContain('Broker&#x27;s equity');
    expect(html).toContain('+$78.79');
    expect(html).toContain('−$1,550.00');
    expect(html).toContain('−$1,471.21');
    expect(html).toContain('Not assigned to a strategy');
  });

  it('shows nothing when no account is in view', () => {
    expect(renderToStaticMarkup(<AccountSplit rows={[]} />)).toBe('');
  });
});
