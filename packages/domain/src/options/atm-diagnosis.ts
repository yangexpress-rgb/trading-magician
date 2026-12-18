import { pctNumber } from '../decimals';
import { atmStrike, daysBetween } from './chain';
import { ATM_FALLBACK_BAND, MIN_EXPIRY_DAYS, type DeriveRow } from './derive';
import { DAYS_PER_YEAR, forwardPrice, type OptionRight } from './pricing';

/**
 * Why a day has no IV30 (N656): for the expiries IV30 could rest on, the ATM
 * strike's call and put quotes and why each gave no IV, and how many strikes
 * inside the fallback band had one. Read-only: it explains a derived row and
 * changes nothing. Logged by the worker for each symbol whose IV30 is empty.
 */

export type LegReason =
  | 'iv' // the leg has a computed IV
  | 'no_contract'
  | 'no_quote' // neither bid nor ask
  | 'no_bid' // bid missing or zero
  | 'no_ask'
  | 'crossed' // ask at or below bid
  | 'wide' // spread over 40% of the mid
  | 'no_solve'; // usable quote, but the IV solve gave none

export interface LegDiagnosis {
  bid: number | null;
  ask: number | null;
  /** Spread as % of the mid, when both sides are positive. */
  spreadPct: number | null;
  reason: LegReason;
}

export interface ExpiryDiagnosis {
  expiry: string;
  days: number;
  forward: number;
  atm: number | null;
  call: LegDiagnosis;
  put: LegDiagnosis;
  /** Strikes within the fallback band of the forward that have a computed IV, below and above it. */
  bandBelow: number;
  bandAbove: number;
  /** Listed strikes within the band, for the spacing. */
  bandStrikes: number;
}

const legOf = (row: Pick<DeriveRow, 'bid' | 'ask' | 'iv'> | undefined): LegDiagnosis => {
  if (!row) return { bid: null, ask: null, spreadPct: null, reason: 'no_contract' };
  const { bid, ask, iv } = row;
  const spreadPct =
    bid != null && ask != null && bid > 0 && ask > 0
      ? ((ask - bid) / ((ask + bid) / 2)) * 100
      : null;
  const base = { bid, ask, spreadPct };
  if (iv != null && Number.isFinite(iv) && iv > 0) return { ...base, reason: 'iv' };
  if (bid == null && ask == null) return { ...base, reason: 'no_quote' };
  if (bid == null || !(bid > 0)) return { ...base, reason: 'no_bid' };
  if (ask == null) return { ...base, reason: 'no_ask' };
  if (!(ask > bid)) return { ...base, reason: 'crossed' };
  if (ask - bid > 0.4 * ((ask + bid) / 2)) return { ...base, reason: 'wide' };
  return { ...base, reason: 'no_solve' };
};

/**
 * The expiries IV30 could rest on (at least 2 days out), nearest 30 days
 * first, at most `limit` of them.
 */
export function diagnoseAtm(input: {
  asOfDate: string;
  S: number;
  r: number;
  q: number;
  rows: readonly DeriveRow[];
  limit?: number;
}): ExpiryDiagnosis[] {
  const byExpiry = new Map<string, DeriveRow[]>();
  for (const x of input.rows) {
    const list = byExpiry.get(x.expiry) ?? [];
    list.push(x);
    byExpiry.set(x.expiry, list);
  }
  const out: ExpiryDiagnosis[] = [];
  for (const [expiry, rows] of byExpiry) {
    const days = daysBetween(input.asOfDate, expiry);
    if (days < MIN_EXPIRY_DAYS) continue;
    const F = forwardPrice(input.S, days / DAYS_PER_YEAR, input.r, input.q);
    const strikes = [...new Set(rows.map((x) => x.strike))];
    const atm = atmStrike(strikes, F) ?? null;
    const leg = (right: OptionRight) =>
      legOf(rows.find((x) => x.strike === atm && x.right === right));
    const inBand = (k: number) => Math.abs(k - F) <= ATM_FALLBACK_BAND * F;
    const withIv = new Set(
      rows.filter((x) => inBand(x.strike) && x.iv != null && x.iv > 0).map((x) => x.strike),
    );
    out.push({
      expiry,
      days,
      forward: F,
      atm,
      call: leg('call'),
      put: leg('put'),
      bandBelow: [...withIv].filter((k) => k < F).length,
      bandAbove: [...withIv].filter((k) => k > F).length,
      bandStrikes: strikes.filter(inBand).length,
    });
  }
  return out
    .sort((a, b) => Math.abs(a.days - 30) - Math.abs(b.days - 30) || a.days - b.days)
    .slice(0, input.limit ?? 4);
}

/** One line per expiry for the log, e.g. "2027-01-15 37d atm 65: C wide 1.10/2.40 (74%) · P iv · band 0↓/1↑ of 3". */
export function diagnosisText(d: ExpiryDiagnosis): string {
  const leg = (name: string, l: LegDiagnosis) =>
    `${name} ${l.reason}${l.reason === 'iv' ? '' : ` ${l.bid ?? '–'}/${l.ask ?? '–'}${l.spreadPct == null ? '' : ` (${pctNumber(l.spreadPct)}%)`}`}`;
  return `${d.expiry} ${d.days}d atm ${d.atm ?? '–'} F ${d.forward.toFixed(2)}: ${leg('C', d.call)} · ${leg('P', d.put)} · band ${d.bandBelow}↓/${d.bandAbove}↑ of ${d.bandStrikes}`;
}
