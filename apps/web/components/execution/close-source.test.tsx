import type { KeptCloseDecision } from '@tm/db';
import { QQQ, workedExample } from '@tm/domain/machine-fixtures';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CloseSource } from './machine-state';

/** A close reading's source line (N652): feed and bars as kept at decision time. */

const machine = workedExample();
const symbol = (id: string) => (id === QQQ ? 'QQQ' : undefined);
const prefs = { timeZone: 'America/New_York', locale: 'en-US' };
const base: KeptCloseDecision = {
  on: '2026-12-08',
  fromStateId: 'DEFEND',
  stateId: 'DEFEND',
  kind: 'stay',
  reason: 'same_state',
  rowId: 'r15',
  rows: [],
  keptAt: '2026-12-08T21:01:12Z',
};
const text = (d: KeptCloseDecision) =>
  renderToStaticMarkup(<CloseSource decision={d} machine={machine} symbol={symbol} prefs={prefs} />)
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'");

describe('CloseSource (N652)', () => {
  it('names the feed, the bar basis, the last bar read and the decision time', () => {
    const t = text({
      ...base,
      provenance: {
        decidedAt: '2026-12-08T21:01:10Z',
        series: [
          {
            instrumentId: QQQ,
            symbol: 'QQQ',
            interval: '1d',
            adjustment: 'split_and_dividend',
            session: 'regular',
            feed: { name: 'Alpaca', provider: 'alpaca', dataFeed: 'sip' },
            bar: { start: '2026-12-08T14:30:00Z', end: '2026-12-08T21:00:00Z' },
          },
        ],
      },
    });
    expect(t).toContain(
      'Source: Alpaca (SIP feed), daily bars, split- and dividend-adjusted, regular session',
    );
    expect(t).toContain('QQQ bar ending Dec 8, 2026, 04:00 PM EST');
    expect(t).toContain('Decided Dec 8, 2026, 04:01 PM EST; values are as stored then.');
  });
  it('a reading kept before provenance says the feed was not recorded, with the bars its rows read', () => {
    const t = text({ ...base, provenance: null });
    expect(t).toContain('Source: not recorded with this reading');
    expect(t).toContain('Decided and kept Dec 8, 2026, 04:01 PM EST');
    expect(t).toContain('QQQ daily bars, split- and dividend-adjusted, regular session');
  });
});
