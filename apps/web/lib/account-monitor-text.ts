import type { AccountMonitorCardDto } from '@tm/contracts';

/**
 * Words for the Accounts section (account monitoring brief v0.2 §3; N468,
 * ADR 0139): one plain-language status line per account that a person can
 * act on, with every number behind it a click away.
 */

/** Whole dollars, for the status line: "$99,672". */
export function dollars(value: string | number): string {
  const n = Math.round(Number(value));
  const body = `$${Math.abs(n).toLocaleString('en-US')}`;
  return n < 0 ? `−${body}` : body;
}

/** "2.7×" */
export function multipleText(multiple: string | null): string | null {
  return multiple === null ? null : `${Number(multiple).toFixed(1)}×`;
}

/** A ratio as a whole percentage: "139%". */
export function ratioText(ratio: string | null): string | null {
  return ratio === null ? null : `${Math.round(Number(ratio) * 100)}%`;
}

export type StatusTone = 'neutral' | 'warn' | 'danger';

/** O1: any shortfall or exposure above 2× warns; a halt comes first. */
export function statusTone(card: AccountMonitorCardDto): StatusTone {
  if (card.halt) return 'danger';
  if (card.coverage.verdict === 'short' || card.exposure.level === 'warn') return 'warn';
  return 'neutral';
}

/**
 * The account's status line (§3). A halted account says so first, because its
 * staged orders were canceled and a coverage verdict would mislead.
 */
export function statusLine(card: AccountMonitorCardDto, when: (iso: string) => string): string {
  if (card.halt) {
    const what = card.halt.kind === 'kill_switch' ? 'kill switch' : 'daily loss limit';
    return `${card.nickname}: Halted (${what}) since ${when(card.halt.since)}. Its runs are paused and working orders were canceled.`;
  }
  const b = card.broker;
  const parts: string[] = [];
  const multiple = multipleText(card.exposure.multiple);
  const longValue = Number(b.longMarketValue ?? 0);
  if (b.equity === null) {
    parts.push('the broker has not reported its figures yet');
  } else if (longValue > 0 || Number(b.shortMarketValue ?? 0) !== 0) {
    parts.push(`${dollars(b.equity)} equity`);
    const invested = Math.abs(longValue) + Math.abs(Number(b.shortMarketValue ?? 0));
    parts.push(`${dollars(invested)} invested${multiple ? ` (${multiple})` : ''}`);
  } else {
    parts.push(`${dollars(b.cash ?? b.equity)} cash`);
  }
  const ready = card.staged.readyOpening;
  if (ready.orders === 0 && card.staged.workingOpening.orders === 0) {
    parts.push('nothing staged');
  } else if (ready.orders > 0) {
    const verdict =
      card.coverage.verdict === 'short'
        ? `${dollars(card.coverage.shortBy)} more than this account can fill`
        : card.coverage.verdict === 'covered'
          ? 'covered by its buying power'
          : 'buying power not reported yet';
    parts.push(`${dollars(ready.total)} of orders not yet sent, ${verdict}`);
  } else {
    parts.push(`${dollars(card.staged.workingOpening.total)} of orders at the broker`);
  }
  const reserved = Number(card.reservations.total);
  if (reserved > 0) parts.push(`${dollars(reserved)} set aside for options`);
  return `${card.nickname}: ${parts.join(' · ')}.`;
}

/** One line for the Orders page (N472): the verdict only, with the amount when short. */
export function ordersStatusLine(card: AccountMonitorCardDto): string | null {
  if (card.halt) return `${card.nickname} is halted; its orders were canceled.`;
  if (card.coverage.verdict === 'short')
    return `${card.nickname}: orders not yet sent are ${dollars(card.coverage.shortBy)} more than the broker's buying power.`;
  if (card.exposure.level === 'warn')
    return `${card.nickname} holds ${multipleText(card.exposure.multiple)} its equity, above the 2× overnight margin limit.`;
  return null;
}

/** "as of 7:31 AM": every broker figure carries its age (§8); null when never reported. */
export function asOfText(asOf: string | null, when: (iso: string) => string): string {
  return asOf === null ? 'not reported yet' : `as of ${when(asOf)}`;
}

/** Figures older than the slowest refresh (15 minutes) and a little slack are called out. */
export function isStale(asOf: string | null, now: number = Date.now()): boolean {
  if (asOf === null) return true;
  return now - Date.parse(asOf) > 30 * 60_000;
}

/** Strategies in words: "S00012 Momentum, S00006 Dip buyer and 2 more". */
export function strategyList(labels: readonly string[], max = 3): string {
  if (labels.length <= max) {
    if (labels.length <= 1) return labels.join('');
    return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
  }
  return `${labels.slice(0, max).join(', ')} and ${labels.length - max} more`;
}
