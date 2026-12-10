import type { PerformanceTradeDto } from '@tm/contracts';
import { formatDateTime, type CycleNow, type DisplayPreferences } from '@tm/domain';

/**
 * Words for where an open cycle stands now (N675, Cycles live-data brief
 * v0.1). Every live figure names its time and basis (§3 rule 3): the stored
 * exit check's reading "at the touch", or the price Positions shows.
 */

const stamp = (iso: string, prefs: DisplayPreferences) =>
  formatDateTime(iso, prefs, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

/** "at the touch · exit check Dec 9, 3:45 PM" or "Positions price · Dec 9, 8:06 PM · stale". */
export function nowStampText(now: CycleNow, prefs: DisplayPreferences): string {
  const basis = now.source === 'exit_check' ? 'at the touch · exit check' : 'Positions price ·';
  const at = now.at ? stamp(now.at, prefs) : 'time not recorded';
  return `${basis} ${at}${now.stale ? ' · stale' : ''}`;
}

/** RETURN's basis while open. */
export function openReturnBasisText(now: CycleNow): string {
  switch (now.returnBasis) {
    case 'credit_captured':
      return 'of the credit captured so far';
    case 'debit_paid':
      return 'of debit paid, so far';
    case 'position_gain':
      return 'position gain so far';
    default:
      return '';
  }
}

/** The open cycle's figures, or null for a closed one (closed rows render as before). */
export function openNow(t: Pick<PerformanceTradeDto, 'closedAt' | 'now'>): CycleNow | null {
  return t.closedAt === null ? t.now : null;
}

/** NET P/L as the list sorts and filters it: open cycles by their open figure. */
export function netValue(t: Pick<PerformanceTradeDto, 'closedAt' | 'now' | 'net'>): number | null {
  const n = openNow(t);
  const v = n ? n.net : t.net;
  return v === null ? null : Number(v);
}

/** RETURN as the list sorts and filters it. */
export function returnValue(
  t: Pick<PerformanceTradeDto, 'closedAt' | 'now' | 'returnPct'>,
): number | null {
  const n = openNow(t);
  const v = n ? n.returnPct : t.returnPct;
  return v === null ? null : Number(v);
}

/** NOW as the list sorts and filters it. */
export function nowValue(t: Pick<PerformanceTradeDto, 'closedAt' | 'now'>): number | null {
  const n = openNow(t);
  return n?.price == null ? null : Number(n.price);
}

const num = (s: string) =>
  Number(s).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signedPct = (s: string) => {
  const v = Number(s);
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`;
};

/**
 * The ladder line in its fixed order (§2C), per-share underlying units:
 * "Underlying 64.10 · Strike 63.50 (+0.9%) · Breakeven 61.16 (cushion 4.6%)".
 * Each part is returned on its own so the cell can bold the prices.
 */
export function ladderParts(
  ladder: NonNullable<CycleNow['ladder']>,
): { term: string; value: string; note: string | null }[] {
  const parts: { term: string; value: string; note: string | null }[] = [];
  const u = ladder.underlying;
  parts.push({
    term: 'Underlying',
    value: u?.price != null ? num(String(u.price)) : '—',
    note: null,
  });
  const strikes = ladder.strikes;
  const many = strikes.length > 1;
  parts.push({
    term: ladder.strikeRole === 'cap' ? 'Cap' : many ? 'Strikes' : 'Strike',
    value: strikes.map((s) => (many ? s.label : num(s.strike))).join(' / '),
    note: !many && strikes[0]?.distancePct != null ? signedPct(strikes[0].distancePct) : null,
  });
  const lo = ladder.breakevenLow;
  const hi = ladder.breakevenHigh;
  parts.push({
    term: 'Breakeven',
    value: lo && hi ? `${num(lo)}–${num(hi)}` : num(lo ?? hi ?? '0'),
    note:
      ladder.cushionPct === null
        ? null
        : ladder.cushionKind === 'needs'
          ? `needs ${signedPct(ladder.cushionPct)}`
          : `cushion ${Number(ladder.cushionPct).toFixed(1)}%`,
  });
  return parts;
}

/** The ladder underlying's time and basis: "close Dec 9, 4:00 PM" or "last Dec 10, 10:31 AM". */
export function underlyingStampText(
  u: NonNullable<NonNullable<CycleNow['ladder']>['underlying']>,
  prefs: DisplayPreferences,
): string | null {
  if (u.price == null || !u.at) return null;
  return `${u.symbol} ${u.basis === 'close' ? 'official close' : 'last trade'} ${stamp(u.at, prefs)}`;
}
