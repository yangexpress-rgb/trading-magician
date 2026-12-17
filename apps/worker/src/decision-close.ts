import Decimal from 'decimal.js';
import {
  dailyClose,
  lastRegularPriceTime,
  nyDate,
  regularSessionOpenAt,
  type HistoricalDataProvider,
  type SeriesResolver,
} from '@tm/domain';
import { withTimeout } from './providers';

/** What reading a decision close needs from a pass (strategy runs and state machines). */
export interface DecisionCloseContext {
  now: Date;
  history: HistoricalDataProvider;
  logger: { warn: (o: object, m: string) => void };
  work: { instruments: ReadonlyMap<string, { symbol: string; assetClass: string }> };
}

/** How long reading one session close for a held order's reference may take. */
const DECISION_CLOSE_TIMEOUT_MS = 10_000;

/**
 * N743 (ADR 0207): the close an order recorded while the regular session is
 * closed was decided on: the daily close of the latest session that closed,
 * from the pass's own bars when they hold it (strategy runs and state
 * machines alike), else read from the feed.
 * Undefined while the session is open, on any day after that close's evening,
 * or when that close can't be read (the
 * order then keeps the feed's last trade, as before).
 */
export async function decisionCloseOf(
  ctx: DecisionCloseContext,
  view: SeriesResolver,
  instrumentId: string,
): Promise<{ price: Decimal; session: string } | undefined> {
  const t = ctx.now.getTime();
  if (regularSessionOpenAt(t)) return undefined;
  const closeAt = lastRegularPriceTime(t);
  if (closeAt === undefined) return undefined;
  const session = nyDate(new Date(closeAt));
  // Only the evening of that close: an order recorded the next morning (an
  // Entry that waited for a session price and joined the pre-open batch) is
  // priced on the pre-open quote it waited for (N459), not on the old close.
  if (nyDate(ctx.now) !== session) return undefined;
  const expr = dailyClose(instrumentId);
  const own = view.value(expr, 0);
  const end = view.barEnd?.(expr, 0);
  if (own && end !== undefined && nyDate(new Date(end - 1)) === session)
    return { price: own, session };
  const ref = ctx.work.instruments.get(instrumentId);
  if (!ref) return undefined;
  try {
    const series = await withTimeout(
      ctx.history.getBars({
        instrumentId,
        symbol: ref.symbol,
        assetClass: ref.assetClass,
        interval: '1d',
        from: session,
        to: session,
        adjustment: 'none',
        session: 'regular',
      }),
      DECISION_CLOSE_TIMEOUT_MS,
      'The price feed',
    );
    const bar = series.bars.find((b) => nyDate(new Date(b.start)) === session);
    return bar ? { price: new Decimal(bar.close), session } : undefined;
  } catch (error) {
    ctx.logger.warn(
      { instrumentId, session, err: error },
      'decision close could not be read; the order keeps the last trade as its reference',
    );
    return undefined;
  }
}
