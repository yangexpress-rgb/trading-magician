import { AlpacaAuthError, AlpacaRequestError } from '@tm/alpaca';
import {
  claimNewsReports,
  feedScope,
  finishNewsReport,
  loadPendingNewsReport,
  loadRouting,
  openCredential,
  withTenant,
  type CredentialKey,
  type Database,
  type TenantRunner,
} from '@tm/db';
import { BrokerUnavailableError, providerCoversVenue, resolveRoute } from '@tm/domain';
import type { Logger } from 'pino';
import { withTimeout, type ProviderRegistry } from './providers';
import { setupRuns } from './setup-runs';

/**
 * Answers news for the ticker pop-up (N659, ADR 0180) from the news service
 * of the tenant's US stock price feed: Alpaca's, which the Algo Trader Plus
 * plan includes. Without a price feed of their own, the admin's shared one
 * answers (N237, ADR 0084). Unreachable feeds are retried a few times.
 */

export const NEWS = { leaseSeconds: 45, batch: 5, maxAttempts: 3, timeoutMs: 15_000 } as const;

export interface NewsReportOptions {
  db: Database;
  providers: ProviderRegistry;
  privateKey: CredentialKey | undefined;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
}

const NO_FEED =
  'News comes from an Alpaca data feed. Add one under Settings › Data feeds to see news here.';

export async function runNewsReports(options: NewsReportOptions): Promise<number> {
  const claimed = await claimNewsReports(options.db, {
    leaseSeconds: NEWS.leaseSeconds,
    limit: NEWS.batch,
  });
  for (const { reportId, userId } of claimed) {
    try {
      await answer(options, reportId, userId);
    } catch (error) {
      options.logger.warn({ reportId, err: { name: (error as Error).name } }, 'news report broke');
      await withTenant(options.db, { userId }, async (tx) => {
        const pending = await loadPendingNewsReport(tx, reportId);
        if (pending && pending.attempts >= NEWS.maxAttempts)
          await finishNewsReport(tx, reportId, {
            status: 'failed',
            message: `Could not load news for ${pending.symbol}. Try again later.`,
          });
      }).catch(() => undefined);
    }
  }
  return claimed.length;
}

async function answer(options: NewsReportOptions, reportId: string, userId: string) {
  const feeds = await feedScope(options.db, userId, 'prices');
  await withTenant(options.db, { userId }, async (tx) => {
    const inFeeds: TenantRunner = feeds.shared ? feeds.inTenant : (fn) => fn(tx);
    const pending = await loadPendingNewsReport(tx, reportId);
    if (!pending) return;
    const routing = await inFeeds(loadRouting);
    // The feed behind the US stock route first, else any active feed with news.
    const route = resolveRoute(routing.routes, {
      assetClass: 'stock',
      venue: 'US',
      dataType: 'quotes',
    });
    const candidates = [route?.primaryFeedId, route?.fallbackFeedId, ...routing.feeds.keys()];
    const feed = candidates
      .map((id) => (id ? routing.feeds.get(id) : undefined))
      .find((f) => {
        const p = f && options.providers[f.provider];
        return f?.isActive && p?.news && providerCoversVenue(f.provider, 'US');
      });
    const provider = feed && options.providers[feed.provider];
    if (!feed || !provider?.news) {
      await finishNewsReport(tx, reportId, { status: 'failed', message: NO_FEED });
      return;
    }
    const now = options.now ?? (() => new Date());
    try {
      const credential =
        provider.needsCredential && feed.credentialRef
          ? await inFeeds((t) =>
              openCredential(t, {
                userId: feeds.userId,
                id: feed.credentialRef as string,
                privateKey: options.privateKey,
              }),
            )
          : undefined;
      const articles = await withTimeout(
        provider.news({ now, credential }, pending.symbol),
        NEWS.timeoutMs,
        'The news request',
      );
      await finishNewsReport(tx, reportId, { status: 'ready', articles, source: feed.name });
      options.logger.info({ reportId, articles: articles.length }, 'news report done');
    } catch (error) {
      const name = (error as Error).name;
      options.logger.warn({ reportId, err: { name } }, 'news report failed');
      if (error instanceof AlpacaAuthError) {
        await finishNewsReport(tx, reportId, {
          status: 'failed',
          message: `${feed.name} refused its API key. Replace it under Stored API keys.`,
          source: feed.name,
        });
      } else if (error instanceof AlpacaRequestError && error.status === 403) {
        await finishNewsReport(tx, reportId, {
          status: 'failed',
          message: `${feed.name}'s Alpaca plan does not include news.`,
          source: feed.name,
        });
      } else if (
        (error instanceof BrokerUnavailableError || /timed out/.test(String(error))) &&
        pending.attempts < NEWS.maxAttempts
      ) {
        await finishNewsReport(tx, reportId, { status: 'retry' });
      } else {
        await finishNewsReport(tx, reportId, {
          status: 'failed',
          message: `${feed.name} could not give news for ${pending.symbol}. Try again later.`,
          source: feed.name,
        });
      }
    }
  });
}

export interface NewsReportLoop {
  stop: () => Promise<void>;
}

export function startNewsReportLoop(
  options: NewsReportOptions & { pollMs?: number },
): NewsReportLoop {
  const pollMs = options.pollMs ?? 1000;
  let running = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      let handled = 0;
      try {
        handled = await setupRuns.time('railway.news', () => runNewsReports(options));
      } catch (error) {
        options.logger.warn({ err: { name: (error as Error).name } }, 'news queue unavailable');
      }
      if (handled === 0 && running) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, pollMs);
        });
      }
    }
  })();
  return {
    stop: async () => {
      running = false;
      clearTimeout(timer);
      wake?.();
      await done;
    },
  };
}
