import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RunEventDetail } from './run-history';

describe('a start in the status history (N771, spec Dec 18 Q2)', () => {
  const by = { type: 'person', name: 'Yong (U0001)', surface: 'Web app' } as const;

  it('names each acknowledged warning with its reason', () => {
    const html = renderToStaticMarkup(
      createElement(RunEventDetail, {
        entry: {
          kind: 'started',
          by,
          accountName: null,
          canceledOrders: null,
          reason: null,
          acknowledged: [
            {
              code: 'no_backtest',
              message: 'This strategy has not been back tested',
              reason: 'Smoke test',
            },
            { code: 'process_end_holding', message: 'Ends holding shares', reason: null },
          ],
        },
      }),
    );
    expect(html).toContain('By Yong (U0001) · Web app');
    expect(html).toContain(
      'Acknowledged: This strategy has not been back tested — Smoke test; Ends holding shares — no reason given',
    );
  });

  it('says nothing about acknowledgements on other run actions', () => {
    const html = renderToStaticMarkup(
      createElement(RunEventDetail, {
        entry: { kind: 'stopped', by, accountName: null, canceledOrders: null, reason: null },
      }),
    );
    expect(html).not.toContain('Acknowledged');
  });
});
