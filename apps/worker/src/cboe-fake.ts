import { addDays, isTradingDay, nyDate, regularSession, weekday } from '@tm/domain';
import type { Fetch } from './cboe';

/**
 * Tests only (`CBOE_FAKE=true`): CBOE's history file for the VIX, made up.
 * A mean-reverting series around 19 with occasional spikes, the same every
 * time, written the way CBOE writes it (MM/DD/YYYY, OPEN/HIGH/LOW/CLOSE).
 * Each year it also has one value on Good Friday, when the NYSE is closed,
 * and lacks the first trading day of June, so the calendar alignment and the
 * "most recent close on or before" join are exercised.
 */

export const FAKE_CBOE_START = '1990-01-02';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const us = (date: string) => `${date.slice(5, 7)}/${date.slice(8, 10)}/${date.slice(0, 4)}`;

/** The fake VIX history up to and including `to`. */
export function fakeVixHistory(to: string): string {
  const rand = mulberry32(0x5f1c3b);
  const gauss = () => {
    const u = Math.max(rand(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  const rows = ['DATE,OPEN,HIGH,LOW,CLOSE'];
  let x = Math.log(19);
  let skippedJune = '';
  for (let d = FAKE_CBOE_START; d <= to; d = addDays(d, 1)) {
    const wd = weekday(d);
    if (wd === 0 || wd === 6) continue;
    const trading = isTradingDay(d);
    // Good Friday: a value on a day the NYSE is closed.
    const goodFriday = !trading && wd === 5 && Number(d.slice(5, 7)) <= 4;
    if (!trading && !goodFriday) continue;
    const year = d.slice(0, 4);
    if (trading && d.slice(5, 7) === '06' && skippedJune !== year) {
      skippedJune = year;
      continue;
    }
    const spike = rand() < 0.01 ? 0.35 : 0;
    const open = Math.exp(x);
    x = x + 0.06 * (Math.log(19) - x) + 0.07 * gauss() + spike;
    const close = Math.exp(x);
    const high = Math.max(open, close) * (1 + 0.03 * rand());
    const low = Math.min(open, close) * (1 - 0.03 * rand());
    rows.push(
      [us(d), open, high, low, close]
        .map((v) => (typeof v === 'number' ? v.toFixed(2) : v))
        .join(','),
    );
  }
  return `${rows.join('\n')}\n`;
}

/** The fake VIX history as FRED writes VIXCLS: closes only, a blank on holidays. */
export function fakeVixclsHistory(to: string): string {
  const rows = ['observation_date,VIXCLS'];
  for (const line of fakeVixHistory(to).trim().split('\n').slice(1)) {
    const [d = '', , , , close = ''] = line.split(',');
    rows.push(`${d.slice(6, 10)}-${d.slice(0, 2)}-${d.slice(3, 5)},${close}`);
  }
  return `${rows.join('\n')}\n`;
}

/**
 * A made-up index level series (SPX, NDX), the same every time: a gentle
 * upward drift with noise, as `[date, close]` on NYSE trading days to `to`.
 */
export function fakeIndexCloses(symbol: 'SPX' | 'NDX', to: string, from = '2015-01-02') {
  const rand = mulberry32(symbol === 'SPX' ? 0x51c0de : 0x4d0a11);
  let level = symbol === 'SPX' ? 2050 : 4200;
  const out: [string, number][] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (!isTradingDay(d)) continue;
    level *= 1 + 0.0004 + 0.01 * (rand() - 0.5);
    out.push([d, Math.round(level * 100) / 100]);
  }
  return out;
}

/** Cboe's close-only S&P 500 file (`DATE,SPX`). */
export function fakeSpxHistory(to: string): string {
  const rows = ['DATE,SPX'];
  for (const [d, c] of fakeIndexCloses('SPX', to)) rows.push(`${us(d)},${c.toFixed(6)}`);
  return `${rows.join('\n')}\n`;
}

/** FRED's copy of an index (SP500, NASDAQ100): closes only. */
export function fakeFredIndex(symbol: 'SPX' | 'NDX', series: string, to: string): string {
  const rows = [`observation_date,${series}`];
  for (const [d, c] of fakeIndexCloses(symbol, to)) rows.push(`${d},${c.toFixed(2)}`);
  return `${rows.join('\n')}\n`;
}

/**
 * Cboe's delayed quote file for an index at `now`: 15 minutes behind, moving
 * from the previous close, struck no later than the close.
 */
export function fakeCboeQuote(symbol: 'SPX' | 'NDX' | 'VIX', now: Date) {
  const today = nyDate(now);
  const closes =
    symbol === 'VIX'
      ? fakeVixHistory(today)
          .trim()
          .split('\n')
          .slice(-3)
          .map((l) => Number(l.split(',')[4]))
      : fakeIndexCloses(symbol, today, addDays(today, -10)).map(([, c]) => c);
  const prev = closes.at(-2) ?? 100;
  const session = regularSession(today);
  const struck = new Date(
    Math.min(now.getTime() - 15 * 60_000, session ? Date.parse(session.close) : now.getTime()),
  );
  const last = Math.round(prev * 1.002 * 100) / 100;
  const wall = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
    .format(struck)
    .replace(' ', 'T');
  return {
    timestamp: now.toISOString().slice(0, 19).replace('T', ' '),
    data: {
      symbol: `^${symbol}`,
      security_type: 'index',
      current_price: last,
      price_change: Math.round((last - prev) * 100) / 100,
      price_change_percent: Math.round(((last - prev) / prev) * 10000) / 100,
      open: prev,
      high: Math.round(prev * 1.004 * 100) / 100,
      low: Math.round(prev * 0.997 * 100) / 100,
      prev_day_close: prev,
      last_trade_time: wall,
      volume: 0,
    },
  };
}

/**
 * A fetch that answers CBOE's VIX and S&P 500 history files, FRED's VIXCLS,
 * SP500 and NASDAQ100 downloads, and Cboe's delayed quote files (ADR 0146).
 * NDX has no Cboe history file: 403, as the real one answers.
 */
export function fakeCboeFetch(now: () => Date): Fetch {
  return async (url) => {
    const csv = (body: string) =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/csv' } });
    const today = nyDate(now());
    if (url.endsWith('/VIX_History.csv')) return csv(fakeVixHistory(today));
    if (url.endsWith('/SPX_History.csv')) return csv(fakeSpxHistory(today));
    if (/[?&]id=VIXCLS(&|$)/.test(url)) return csv(fakeVixclsHistory(today));
    if (/[?&]id=SP500(&|$)/.test(url)) return csv(fakeFredIndex('SPX', 'SP500', today));
    if (/[?&]id=NASDAQ100(&|$)/.test(url)) return csv(fakeFredIndex('NDX', 'NASDAQ100', today));
    const q = /\/_(SPX|NDX|VIX)\.json$/.exec(url);
    if (q)
      return new Response(JSON.stringify(fakeCboeQuote(q[1] as 'SPX' | 'NDX' | 'VIX', now())), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (url.endsWith('_History.csv')) return new Response('Forbidden', { status: 403 });
    return new Response('Not found', { status: 404 });
  };
}
