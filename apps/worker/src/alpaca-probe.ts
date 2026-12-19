import { AlpacaAuthError, AlpacaRequestError, type AlpacaClient } from '@tm/alpaca';
import type { AlpacaProbeAnswer, AlpacaProbeStep } from '@tm/db';

/**
 * A one-off, read-only check of what the admin's Alpaca plan covers for the index outlook
 * (outlook-model 4, owner's decision of 2026-12-19): index values and bars for SPX, NDX and the
 * VIX, and SPX option snapshots (no option bars). Fixed GET requests only: nothing is subscribed,
 * signed or accepted. A 403 means the plan or an agreement does not cover it, and the check
 * reports that rather than trying another way. Each step keeps a short summary, never the
 * whole reply.
 */

type Step = { name: string; path: string; query: Record<string, string> };

const INDEXES = ['SPX', 'NDX', 'VIX'] as const;

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The second check (owner, 2026-12-19 12:22Z), options only: the first run's index steps were
 * all refused (403) and are not asked again. Fixed GETs on the OPRA feed, run once:
 *   1. SPX, the next monthly expiry, calls and puts within the strike window;
 *   2. SPX, no root filter, the first Monday and the first Wednesday after the run's New York
 *      date, within the window: which roots (SPX or SPXW) the weeklies sit under;
 *   3. SPXW as the underlying, once, only to record what it answers;
 *   4. SPX expiring on the run's own New York date (0DTE) within the window, if any is listed.
 * The strike window is fixed: SPX's official close of 2026-12-18 ± 3%, so the check takes no
 * parameters. A 403 ends the list there (the plan or an agreement does not cover it); a 404 or
 * an empty answer is recorded and the check goes on.
 */
/** SPX's official close of 2026-12-18 (Cboe's file, as held on the ML host). */
export const SECOND_CHECK_SPX_CLOSE = 7301.33;
const WINDOW = 0.03;
const SECOND_CHECK_LIMIT = '1000';

/** The New York date of `now`, as YYYY-MM-DD. */
const nyDay = (now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);

const addDays = (ymd: string, n: number) =>
  new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The first given weekday (0 Sunday ... 6 Saturday) strictly after the New York date. */
export function nextWeekday(ymd: string, weekday: number): string {
  for (let n = 1; n <= 7; n++) {
    const d = addDays(ymd, n);
    if (new Date(`${d}T12:00:00Z`).getUTCDay() === weekday) return d;
  }
  throw new Error('unreachable');
}

/** The next monthly expiry: the third Friday of the month, on or after the New York date. */
export function nextMonthly(ymd: string): string {
  let [y, m] = ymd.split('-').map(Number) as [number, number];
  for (;;) {
    const first = new Date(Date.UTC(y, m - 1, 1, 12)).getUTCDay();
    const third = 1 + ((5 - first + 7) % 7) + 14;
    const d = `${y}-${String(m).padStart(2, '0')}-${String(third).padStart(2, '0')}`;
    if (d >= ymd) return d;
    m += 1;
    if (m > 12) [y, m] = [y + 1, 1];
  }
}

export function secondCheckSteps(now: Date, level = SECOND_CHECK_SPX_CLOSE): Step[] {
  const today = nyDay(now);
  const strikes = {
    strike_price_gte: String(Math.floor(level * (1 - WINDOW))),
    strike_price_lte: String(Math.ceil(level * (1 + WINDOW))),
  };
  const spx = (name: string, expiration: string): Step => ({
    name,
    path: '/v1beta1/options/snapshots/SPX',
    query: { feed: 'opra', expiration_date: expiration, ...strikes, limit: SECOND_CHECK_LIMIT },
  });
  return [
    spx(`SPX monthly ${nextMonthly(today)}`, nextMonthly(today)),
    spx(`SPX weekly Monday ${nextWeekday(today, 1)}`, nextWeekday(today, 1)),
    spx(`SPX weekly Wednesday ${nextWeekday(today, 3)}`, nextWeekday(today, 3)),
    {
      name: 'SPXW as the underlying',
      path: '/v1beta1/options/snapshots/SPXW',
      query: { feed: 'opra', limit: '20' },
    },
    spx(`SPX same day ${today}`, today),
  ];
}

/** An OCC option symbol's parts: root, expiry, call or put, strike. */
export function occParts(
  symbol: string,
): { root: string; expiry: string; type: 'C' | 'P'; strike: number } | null {
  const m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(symbol);
  const [, root, yy, mm, dd, type, strike] = m ?? [];
  if (!root || !strike) return null;
  return {
    root,
    expiry: `20${yy}-${mm}-${dd}`,
    type: type === 'P' ? 'P' : 'C',
    strike: Number(strike) / 1000,
  };
}

/** The fixed requests, relative to `now`. */
export function probeSteps(now: Date): Step[] {
  const week = day(new Date(now.getTime() - 7 * 86_400_000));
  const steps: Step[] = [];
  for (const symbol of INDEXES) {
    steps.push({
      name: `${symbol} latest value`,
      path: '/v1beta1/indices/latest/values',
      query: { symbols: symbol },
    });
    // The oldest daily bars on offer: how far back the history goes.
    steps.push({
      name: `${symbol} daily bars, oldest`,
      path: '/v1beta1/indices/bars',
      query: { symbols: symbol, timeframe: '1Day', start: '1990-01-01', limit: '5', sort: 'asc' },
    });
    steps.push({
      name: `${symbol} daily bars, newest`,
      path: '/v1beta1/indices/bars',
      query: { symbols: symbol, timeframe: '1Day', start: week, limit: '10', sort: 'desc' },
    });
    steps.push({
      name: `${symbol} 5-minute bars, last week`,
      path: '/v1beta1/indices/bars',
      query: { symbols: symbol, timeframe: '5Min', start: week, limit: '2000', sort: 'asc' },
    });
    steps.push({
      name: `${symbol} values, last week`,
      path: '/v1beta1/indices/values',
      query: { symbols: symbol, start: week, limit: '10', sort: 'desc' },
    });
  }
  // SPX options: the OPRA feed asked for by name (a 403 means the plan or the OPRA agreement
  // does not cover it), and the free indicative feed for comparison.
  for (const feed of ['opra', 'indicative'])
    for (const root of ['SPX', 'SPXW'])
      steps.push({
        name: `${root} option snapshots, ${feed}`,
        path: '/v1beta1/options/snapshots/SPX',
        query: { feed, root_symbol: root, limit: '20', expiration_date_gte: day(now) },
      });
  return steps;
}

/** A short summary of a reply: counts, first and last times, a few values. */
export function summarise(path: string, body: unknown, level?: number): Record<string, unknown> {
  const b = (body ?? {}) as Record<string, unknown>;
  if (path.includes('/indices/')) {
    const series = (b.values ?? b.bars ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = { nextPage: Boolean(b.next_page_token) };
    for (const [symbol, rows] of Object.entries(series)) {
      const list = Array.isArray(rows)
        ? (rows as Record<string, unknown>[])
        : [rows as Record<string, unknown>];
      out[symbol] = {
        n: list.length,
        first: list[0] ?? null,
        last: list.length > 1 ? list.at(-1) : null,
      };
    }
    return out;
  }
  const snaps = (b.snapshots ?? {}) as Record<string, Record<string, unknown>>;
  const entries = Object.entries(snaps);
  const has = (k: string) => entries.filter(([, s]) => s[k] !== undefined && s[k] !== null).length;
  const [firstSymbol, first] = entries[0] ?? [];
  const roots: Record<string, number> = {};
  for (const [sym] of entries) {
    const root = occParts(sym)?.root ?? '?';
    roots[root] = (roots[root] ?? 0) + 1;
  }
  // The contract nearest the given level (a call first on a tie), not simply the first one.
  const near =
    level === undefined
      ? undefined
      : entries
          .flatMap(([sym, snap]) => {
            const parts = occParts(sym);
            return parts ? [{ sym, snap, parts }] : [];
          })
          .sort(
            (x, y) =>
              Math.abs(x.parts.strike - level) - Math.abs(y.parts.strike - level) ||
              x.parts.type.localeCompare(y.parts.type),
          )[0];
  return {
    contracts: entries.length,
    roots,
    nextPage: Boolean(b.next_page_token),
    withQuote: has('latestQuote'),
    withTrade: has('latestTrade'),
    withGreeks: has('greeks'),
    withImpliedVolatility: has('impliedVolatility'),
    ...(near
      ? {
          nearTheMoney: {
            symbol: near.sym,
            latestQuote: near.snap.latestQuote ?? null,
            latestTrade: near.snap.latestTrade ?? null,
            impliedVolatility: near.snap.impliedVolatility ?? null,
            greeks: near.snap.greeks ?? null,
          },
        }
      : {}),
    example: firstSymbol
      ? {
          symbol: firstSymbol,
          latestQuote: first?.latestQuote ?? null,
          impliedVolatility: first?.impliedVolatility ?? null,
          greeks: first?.greeks ?? null,
        }
      : null,
  };
}

export async function runAlpacaProbe(
  client: Pick<AlpacaClient, 'data'>,
  now: Date = new Date(),
  check: 'first' | 'second' = 'first',
): Promise<AlpacaProbeAnswer> {
  const steps: AlpacaProbeStep[] = [];
  const second = check === 'second';
  for (const s of second ? secondCheckSteps(now) : probeSteps(now)) {
    try {
      const body = await client.data<unknown>(s.path, s.query);
      steps.push({
        ...s,
        status: 200,
        summary: summarise(s.path, body, second ? SECOND_CHECK_SPX_CLOSE : undefined),
      });
    } catch (e) {
      if (e instanceof AlpacaRequestError) {
        steps.push({ ...s, status: e.status, message: e.message });
        // The second check stops at the first 403: what is not covered is the owner's call.
        if (second && e.status === 403) break;
      } else if (e instanceof AlpacaAuthError)
        steps.push({ ...s, status: 401, message: 'Alpaca refused the key' });
      else
        steps.push({ ...s, status: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ranAt: now.toISOString(), steps };
}
