import { nyDate } from '../market/calendar';
import { QUOTE_QUALITY_CODES, UNCOUNTED_OPTION_CODES } from '../options/quotes';
import type { OrderState } from './order-state';

/**
 * Rejections in a row, counted by decision (N480, ADR 0142). The §8.6 pause
 * counts refused decisions, not order rows: every leg of one options combo
 * (one `orderGroupId`), and every options leg one decision placed at the same
 * time, is one rejection. A day's options refusals for quote quality (spread
 * too wide, quote missing or stale) are one rejection however many of the
 * morning's retries they took. Equity orders count one by one, as before.
 *
 * N506, N510 (ADR 0145): a budget deferral never counts, and neither does a
 * structural sit-out day: its marker row and every options quote refusal of
 * that New York day are left out.
 *
 * N550: a day whose quote retries are still running is not decided yet. Its
 * options quote refusals, and every leg of the decisions they belong to, are
 * left out until the day ends: in an entry, or a structural sit-out (left out
 * for good), or the last retry refused (one rejection). So the retry ladder
 * and the two-read structural test always finish before the pause can count
 * the day.
 */
export interface RejectionRow {
  intentId: string;
  state: OrderState;
  reason: string | null;
  eligibleAt: Date;
  orderGroupId: string | null;
  isOption: boolean;
}

const QUOTE_REASONS = new Set(QUOTE_QUALITY_CODES.map((c) => `Risk check failed: ${c}`));

const UNCOUNTED = new Set(UNCOUNTED_OPTION_CODES.map((c) => `Risk check failed: ${c}`));
const SIT_OUT = 'Risk check failed: option_sit_out';

export const isQuoteQualityReason = (reason: string | null | undefined) =>
  reason !== null && reason !== undefined && QUOTE_REASONS.has(reason);

const baseKey = (r: RejectionRow) => {
  if (!r.isOption) return `i:${r.intentId}`;
  if (r.orderGroupId) return `g:${r.orderGroupId}`;
  return `t:${r.eligibleAt.getTime()}`;
};

const refused = (s: OrderState) => s === 'rejected' || s === 'failed';

/**
 * The states of the newest `limit` decisions, newest first, from order rows
 * newest first. A decision is refused only when every one of its rows was.
 * `openDay` is the New York day whose quote retries are still to run (N550).
 */
export function decisionStates(
  all: readonly RejectionRow[],
  limit: number,
  openDay?: string,
): OrderState[] {
  const sitOutDays = new Set(
    all.filter((r) => r.isOption && r.reason === SIT_OUT).map((r) => nyDate(r.eligibleAt)),
  );
  const pending = new Set(
    all
      .filter(
        (r) =>
          openDay !== undefined &&
          r.isOption &&
          isQuoteQualityReason(r.reason) &&
          nyDate(r.eligibleAt) === openDay,
      )
      .map(baseKey),
  );
  const rows = all.filter(
    (r) =>
      !(r.isOption && r.reason !== null && UNCOUNTED.has(r.reason)) &&
      !(r.isOption && isQuoteQualityReason(r.reason) && sitOutDays.has(nyDate(r.eligibleAt))) &&
      !(r.isOption && pending.has(baseKey(r))),
  );
  // A decision any of whose orders was refused on the quote is one of that
  // day's quote decisions, all of which count once.
  const alias = new Map<string, string>();
  for (const r of rows)
    if (r.isOption && isQuoteQualityReason(r.reason))
      alias.set(baseKey(r), `q:${nyDate(r.eligibleAt)}`);
  const order: string[] = [];
  const states = new Map<string, OrderState>();
  for (const r of rows) {
    const b = baseKey(r);
    const k = alias.get(b) ?? b;
    const had = states.get(k);
    if (had === undefined) {
      if (order.length >= limit) continue;
      order.push(k);
      states.set(k, r.state);
    } else if (refused(had) && !refused(r.state)) states.set(k, r.state);
  }
  return order.map((k) => states.get(k) as OrderState);
}
