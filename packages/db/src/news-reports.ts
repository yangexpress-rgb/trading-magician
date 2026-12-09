import type { NewsArticle } from '@tm/domain';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { IntegrationError } from './feeds';
import { newsReports } from './schema';

/**
 * News for the ticker pop-up (N659, ADR 0180). Headlines come from the price
 * feed's news service (Alpaca news), whose key only the worker can open, so
 * the web app queues a request and polls it; the worker stores the articles
 * on the row. Like company pages (ADR 0031), a short-lived cache.
 */

export type NewsReportStatus = 'pending' | 'ready' | 'failed';

export interface NewsReportSummary {
  id: string;
  symbol: string;
  status: NewsReportStatus;
  message: string | null;
  source: string | null;
  articles: NewsArticle[] | null;
  createdAt: string;
  updatedAt: string;
}

/** Ready news this recent is shown again instead of asking the feed. */
export const NEWS_REUSE_SECONDS = 10 * 60;
const MAX_PENDING = 8;

const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;

/** Starts a news request, or hands back the one in progress or from the last 10 minutes. */
export async function requestNewsReport(
  tx: Transaction,
  input: { userId: string; symbol: string; fresh?: boolean | undefined },
): Promise<NewsReportSummary> {
  const symbol = input.symbol.trim().toUpperCase().replace(/-/g, '.');
  if (!SYMBOL.test(symbol)) throw new IntegrationError('bad_request', 'That is not a US ticker');
  const [recent] = await tx
    .select({ id: newsReports.id })
    .from(newsReports)
    .where(
      and(
        eq(newsReports.symbol, symbol),
        input.fresh
          ? eq(newsReports.status, 'pending')
          : sql`(${newsReports.status} = 'pending' OR (${newsReports.status} = 'ready' AND ${newsReports.createdAt} > now() - make_interval(secs => ${NEWS_REUSE_SECONDS})))`,
      ),
    )
    .orderBy(desc(newsReports.createdAt))
    .limit(1);
  if (recent) return getNewsReport(tx, recent.id);
  const [pending] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(newsReports)
    .where(
      and(
        eq(newsReports.status, 'pending'),
        sql`${newsReports.createdAt} > now() - interval '1 hour'`,
      ),
    );
  if ((pending?.n ?? 0) >= MAX_PENDING) {
    throw new IntegrationError('conflict', 'Wait for your other news to load');
  }
  const [row] = await tx
    .insert(newsReports)
    .values({ userId: input.userId, symbol })
    .returning({ id: newsReports.id });
  if (!row) throw new Error('news report insert failed');
  return getNewsReport(tx, row.id);
}

export async function getNewsReport(tx: Transaction, id: string): Promise<NewsReportSummary> {
  const [row] = await tx.select().from(newsReports).where(eq(newsReports.id, id));
  if (!row) throw new IntegrationError('not_found', 'No such news');
  return {
    id: row.id,
    symbol: row.symbol,
    status: row.status,
    message: row.message,
    source: row.source,
    articles: (row.articles as NewsArticle[] | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// --- Worker side -------------------------------------------------------------

export async function claimNewsReports(
  db: Database,
  options: { leaseSeconds: number; limit: number },
): Promise<{ reportId: string; userId: string }[]> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_news_reports(${options.leaseSeconds}, ${options.limit})`,
  );
  return rows.map((r) => ({ reportId: r.claimed_id, userId: r.claimed_user }));
}

export async function loadPendingNewsReport(tx: Transaction, id: string) {
  const [row] = await tx
    .select({ id: newsReports.id, symbol: newsReports.symbol, attempts: newsReports.attempts })
    .from(newsReports)
    .where(and(eq(newsReports.id, id), eq(newsReports.status, 'pending')));
  return row;
}

export async function finishNewsReport(
  tx: Transaction,
  id: string,
  outcome:
    | { status: 'ready'; articles: NewsArticle[]; source: string }
    | { status: 'failed'; message: string; source?: string | undefined }
    | { status: 'retry' },
): Promise<void> {
  // A retry keeps its lease, which then lapses and lets the request be claimed again.
  if (outcome.status === 'retry') return;
  await tx
    .update(newsReports)
    .set(
      outcome.status === 'ready'
        ? {
            status: 'ready',
            articles: outcome.articles,
            source: outcome.source.slice(0, 100),
            message: null,
          }
        : {
            status: 'failed',
            message: outcome.message.slice(0, 200),
            source: outcome.source?.slice(0, 100) ?? null,
          },
    )
    .where(and(eq(newsReports.id, id), eq(newsReports.status, 'pending')));
}
