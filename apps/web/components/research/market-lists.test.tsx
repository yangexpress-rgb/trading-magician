import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MarketLists } from './market-lists';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

/** Research › Movers (N665, ADR 0181). */

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('Movers lists', () => {
  it('shows each list with its own columns, and links symbols the app knows', () => {
    const html = renderToStaticMarkup(
      <MarketLists
        lists={[
          {
            kind: 'gainers',
            asOf: '2026-12-08T15:59:00Z',
            rows: [
              { symbol: 'UP', instrumentId: 'i-up', price: 12.5, change: 2.5, percentChange: 25 },
              { symbol: 'NEW', instrumentId: null, price: 3, change: 1, percentChange: 50 },
            ],
          },
          {
            kind: 'most_active_volume',
            asOf: null,
            rows: [{ symbol: 'NVDA', instrumentId: null, volume: 120_000_000, trades: 900_000 }],
          },
        ]}
      />,
    );
    const t = text(html);
    expect(t).toContain('Top gainers');
    expect(t).toContain('As of 10:59 AM EST');
    expect(t).toContain('UP $12.50 $2.50 +25.00%');
    expect(html).toContain('href="/research?instrument=i-up"');
    expect(html).not.toContain('instrument=null');
    expect(t).toContain('NVDA 120,000,000 900,000');
    // Lists with nothing stored yet still show, empty.
    expect(t).toContain('Top losers');
    expect(t).toContain('Nothing yet today.');
  });

  it('says what the page is waiting for when no list is stored', () => {
    expect(text(renderToStaticMarkup(<MarketLists lists={[]} />))).toContain('No lists yet');
  });
});
