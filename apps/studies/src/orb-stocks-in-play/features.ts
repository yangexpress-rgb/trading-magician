import { regularSession } from '@tm/domain';
import type { Minute } from '../intraday-momentum/days';
import { ORB } from './definitions';
import { openingRange, sideOf, tradeOf, type Trade } from './trade';

/**
 * One name's member-days as the study keeps them (pure): the filters' inputs, the relative volume,
 * the side and the trade on that side. Nothing here depends on other names.
 */

/** A daily bar: [day, open, high, low, close, volume]. */
export type Daily = [string, number, number, number, number, number];

export interface Record {
  date: string;
  symbol: string;
  side: 1 | -1 | 0;
  /** Null without 14 earlier sessions that each have an opening range. */
  relVol: number | null;
  open: number;
  avgVolume: number | null;
  atr: number | null;
  trade: Trade | null;
}

/** Why a member-day has no record. */
export type Missing = 'noDaily' | 'noMinutes' | 'noFirstMinute';

export interface NameDays {
  records: Record[];
  missing: { date: string; why: Missing }[];
}

export interface Checks {
  open: boolean;
  avgVolume: boolean;
  atr: boolean;
  history: boolean;
}

/** Each filter on its own (so each can be counted), and the history the averages need. */
export function checksOf(r: Record): Checks {
  const f = ORB.filters;
  return {
    open: r.open > f.minOpen,
    avgVolume: r.avgVolume !== null && r.avgVolume >= f.minAvgVolume,
    atr: r.atr !== null && r.atr > f.minAtr,
    history: r.relVol !== null && r.avgVolume !== null && r.atr !== null,
  };
}

export const passes = (r: Record) => {
  const c = checksOf(r);
  return c.open && c.avgVolume && c.atr && c.history;
};

/** The day's trade if it passes the filters and has a side. */
export const tradable = (r: Record) => passes(r) && r.side !== 0;
export const inPlay = (r: Record) => tradable(r) && (r.relVol as number) >= ORB.minRelVol;

/**
 * One name's records on its member days, from its daily bars and its minutes by day. The averages
 * read the 14 sessions before each day; the ATR is the mean true range of those 14 sessions.
 */
export function nameDays(
  symbol: string,
  daily: readonly Daily[],
  minutes: ReadonlyMap<string, Minute[]>,
  memberDays: readonly string[],
): NameDays {
  const n = ORB.lookback;
  const rows = [...daily].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const index = new Map(rows.map((r, i) => [r[0], i]));
  const orOf = new Map<string, ReturnType<typeof openingRange>>();
  const orAt = (date: string) => {
    if (!orOf.has(date)) orOf.set(date, openingRange(minutes.get(date) ?? [], ORB.orMinutes));
    return orOf.get(date) ?? null;
  };
  const records: Record[] = [];
  const missing: NameDays['missing'] = [];
  for (const date of memberDays) {
    const i = index.get(date);
    const session = regularSession(date);
    if (i === undefined || !session) {
      missing.push({ date, why: 'noDaily' });
      continue;
    }
    const mine = minutes.get(date) ?? [];
    if (mine.length === 0) {
      missing.push({ date, why: 'noMinutes' });
      continue;
    }
    const or = orAt(date);
    if (!or) {
      missing.push({ date, why: 'noFirstMinute' });
      continue;
    }
    const length = Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000);
    const before = i >= n ? rows.slice(i - n, i) : [];
    const avgVolume = before.length === n ? before.reduce((a, r) => a + r[5], 0) / n : null;
    let atr: number | null = null;
    if (i >= n + 1) {
      let sum = 0;
      for (let k = i - n; k < i; k++) {
        const [, , h, l] = rows[k] as Daily;
        const prevClose = (rows[k - 1] as Daily)[4];
        sum += Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
      }
      atr = sum / n;
    }
    let relVol: number | null = null;
    if (before.length === n) {
      const vols = before.map((r) => orAt(r[0])?.v ?? null);
      if (vols.every((v): v is number => v !== null && v > 0))
        relVol = or.v / (vols.reduce((a, v) => a + v, 0) / n);
    }
    const side = sideOf(or);
    const trade =
      side !== 0 && atr !== null
        ? tradeOf(mine, length, or, side, ORB.stopAtr * atr, ORB.orMinutes)
        : null;
    records.push({
      date,
      symbol,
      side,
      relVol,
      open: (rows[i] as Daily)[1],
      avgVolume,
      atr,
      trade,
    });
  }
  return { records, missing };
}
