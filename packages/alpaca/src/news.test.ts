import { describe, expect, it } from 'vitest';
import { AlpacaClient } from './client';
import { fetchAlpacaNews, plainText, toNewsArticle } from './news';
import { AlpacaRequestBudget } from './budget';

describe('Alpaca news (N659)', () => {
  it('asks for one ticker, newest first, without article bodies', async () => {
    const urls: string[] = [];
    const client = new AlpacaClient({
      credentials: { keyId: 'PKTEST', secretKey: 'secret' },
      budget: new AlpacaRequestBudget(),
      fetch: async (url) => {
        urls.push(url);
        return new Response(
          JSON.stringify({
            news: [
              {
                id: 42,
                headline: 'Apple &amp; friends rise',
                summary: '<p>Shares <b>rose</b>.</p>',
                author: 'Jane Doe',
                created_at: '2026-12-08T14:00:00Z',
                url: 'https://www.benzinga.com/x',
                source: 'benzinga',
                symbols: ['AAPL'],
                images: [{ size: 'thumb', url: 'https://cdn.example.com/t.jpg' }],
              },
              { id: 43, headline: '', created_at: '2026-12-08T13:00:00Z' },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const news = await fetchAlpacaNews(client, ' aapl ');
    const u = new URL(urls[0]!);
    expect(u.pathname).toBe('/v1beta1/news');
    expect(u.searchParams.get('symbols')).toBe('AAPL');
    expect(u.searchParams.get('sort')).toBe('desc');
    expect(u.searchParams.get('include_content')).toBe('false');
    expect(news).toEqual([
      {
        id: '42',
        headline: 'Apple & friends rise',
        summary: 'Shares rose .',
        url: 'https://www.benzinga.com/x',
        source: 'benzinga',
        author: 'Jane Doe',
        publishedAt: '2026-12-08T14:00:00.000Z',
        symbols: ['AAPL'],
        imageUrl: 'https://cdn.example.com/t.jpg',
      },
    ]);
  });

  it('asks nothing for a text that is not a ticker', async () => {
    let called = false;
    const client = new AlpacaClient({
      credentials: { keyId: 'PKTEST', secretKey: 'secret' },
      budget: new AlpacaRequestBudget(),
      fetch: async () => {
        called = true;
        return new Response('{}');
      },
    });
    expect(await fetchAlpacaNews(client, 'not a ticker')).toEqual([]);
    expect(called).toBe(false);
  });

  it('keeps only web links and plain text', () => {
    expect(
      toNewsArticle({
        id: 1,
        headline: 'x',
        created_at: '2026-12-08T00:00:00Z',
        url: 'javascript:alert(1)',
      })?.url,
    ).toBeNull();
    expect(plainText('a&nbsp;<i>b</i>&lt;c&gt;')).toBe('a b <c>');
  });
});
