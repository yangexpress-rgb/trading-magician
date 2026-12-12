/**
 * News about a company (N659, ADR 0180): headlines from the price feed's
 * news service (Alpaca news, on the Algo Trader Plus plan), newest first.
 * Only headline, summary and link are kept: the article stays on the
 * publisher's site.
 */
export interface NewsArticle {
  id: string;
  headline: string;
  /** A sentence or two from the publisher; empty when it sent none. */
  summary: string;
  /** Where to read the whole article. */
  url: string | null;
  /** The news service's source, such as "benzinga". */
  source: string;
  author: string | null;
  /** ISO instant it was published. */
  publishedAt: string;
  /** Every ticker the article is tagged with. */
  symbols: string[];
  /** A small picture, when the article has one. */
  imageUrl: string | null;
}

/** Articles shown in the ticker pop-up: one full Alpaca page (N713; was 20). */
export const NEWS_ARTICLE_LIMIT = 50;
