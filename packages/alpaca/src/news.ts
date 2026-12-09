import { NEWS_ARTICLE_LIMIT, type NewsArticle } from '@tm/domain';
import type { AlpacaClient } from './client';

/** One article as Alpaca's news API sends it (GET /v1beta1/news). */
interface AlpacaNewsItem {
  id?: number | string;
  headline?: string;
  summary?: string;
  author?: string;
  created_at?: string;
  updated_at?: string;
  url?: string;
  source?: string;
  symbols?: string[];
  images?: { size?: string; url?: string }[];
}

const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;

/** Only http(s) links are kept, so a reply can never put a script link on the page. */
function webUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Alpaca sends summaries with the odd HTML tag or entity; the pop-up shows plain text. */
export function plainText(text: string): string {
  return text
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toNewsArticle(item: AlpacaNewsItem): NewsArticle | undefined {
  const headline = plainText(item.headline ?? '');
  const publishedAt = item.created_at ?? item.updated_at;
  if (item.id === undefined || !headline || !publishedAt || Number.isNaN(Date.parse(publishedAt)))
    return undefined;
  const images = item.images ?? [];
  const image = images.find((i) => i.size === 'thumb') ?? images.find((i) => i.size === 'small');
  return {
    id: String(item.id),
    headline,
    summary: plainText(item.summary ?? ''),
    url: webUrl(item.url),
    source: item.source ?? 'news',
    author: item.author?.trim() || null,
    publishedAt: new Date(publishedAt).toISOString(),
    symbols: (item.symbols ?? []).filter((s) => typeof s === 'string'),
    imageUrl: webUrl(image?.url),
  };
}

/**
 * The latest news about one ticker, newest first (N659, ADR 0180): one
 * request, without article bodies. Alpaca's news comes with the market-data
 * plan, so the same key that reads prices reads it.
 */
export async function fetchAlpacaNews(
  client: AlpacaClient,
  symbol: string,
  options: { limit?: number } = {},
): Promise<NewsArticle[]> {
  const wanted = symbol.trim().toUpperCase();
  if (!SYMBOL.test(wanted)) return [];
  const body = await client.data<{ news?: AlpacaNewsItem[] }>('/v1beta1/news', {
    symbols: wanted,
    limit: Math.min(50, Math.max(1, options.limit ?? NEWS_ARTICLE_LIMIT)),
    sort: 'desc',
    include_content: false,
    exclude_contentless: true,
  });
  return (body.news ?? []).flatMap((n) => {
    const a = toNewsArticle(n);
    return a ? [a] : [];
  });
}
