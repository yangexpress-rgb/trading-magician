import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { addDays, nyDate, regularSession } from '@tm/domain';
import type { OptionQuotesVendor, VendorOptionSnapshot } from './vendor';

/**
 * Recorded option quotes (N927). Alpaca serves no past option bid/ask, only the latest, so the
 * store records it while the market is open: every few minutes, for a short list of underlyings,
 * each contract near the money (strike within a band around the underlying's last trade) and
 * expiring within some days, its OPRA best bid and offer, last trade, implied volatility and
 * greeks, from Alpaca's option snapshots endpoint.
 *
 * Each snapshot goes to one gzip JSON file in the quotes folder,
 * `<dir>/<New York date>/<HHMM>.json.gz`, written atomically. The recorder never signs in to the
 * store's database, so it needs no Postgres running in the day and takes no run lock; the files
 * are the record, and the store loads them later. A slot's file that exists is not taken again,
 * so a tick that runs twice does nothing.
 */

export interface OptionQuoteSettings {
  underlyings: readonly string[];
  /** Strikes within this many percent of the underlying's last trade, both sides. */
  strikeBandPct: number;
  /** Expiries from today to this many calendar days ahead. */
  maxDays: number;
  /** Minutes between snapshots, from the open. */
  everyMinutes: number;
}

const MINUTE = 60_000;

/**
 * The snapshot slot a moment falls in (pure): the New York date and the slot's start, counted in
 * `everyMinutes` from the open, from the open through the close itself; undefined outside the
 * regular session (holidays, weekends, before the open, after the close's slot).
 */
export function quoteSlot(
  t: number,
  everyMinutes: number,
): { date: string; slot: number; hhmm: string } | undefined {
  const date = nyDate(new Date(t));
  const session = regularSession(date);
  if (!session) return undefined;
  const open = Date.parse(session.open);
  const close = Date.parse(session.close);
  if (t < open) return undefined;
  const step = everyMinutes * MINUTE;
  const slot = open + Math.floor((t - open) / step) * step;
  if (slot > close) return undefined;
  return { date, slot, hhmm: hhmmNy(slot) };
}

/** The slots of one New York date (pure): from the open through the close. */
export function slotsOn(date: string, everyMinutes: number): number[] {
  const session = regularSession(date);
  if (!session) return [];
  const out: number[] = [];
  const close = Date.parse(session.close);
  for (let s = Date.parse(session.open); s <= close; s += everyMinutes * MINUTE) out.push(s);
  return out;
}

const hhmmNy = (t: number): string =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(new Date(t))
    .replace(':', '');

export const quoteFile = (dir: string, date: string, hhmm: string) =>
  join(dir, date, `${hhmm}.json.gz`);

/** The strike band and expiry range asked for one underlying (pure). */
export function bandFor(
  price: number,
  date: string,
  settings: Pick<OptionQuoteSettings, 'strikeBandPct' | 'maxDays'>,
) {
  const f = settings.strikeBandPct / 100;
  return {
    // Cents, widened outward; rounded first so 110.00000000000001 stays 110.
    strikeGte: Math.floor(Math.round(price * (1 - f) * 1e6) / 1e4) / 100,
    strikeLte: Math.ceil(Math.round(price * (1 + f) * 1e6) / 1e4) / 100,
    expiryGte: date,
    expiryLte: addDays(date, settings.maxDays),
  };
}

export interface QuoteSnapshotFile {
  format: 'tm-option-quotes/1';
  vendor: string;
  feed: string;
  date: string;
  /** The slot's start (ISO). */
  slot: string;
  startedAt: string;
  finishedAt: string;
  settings: OptionQuoteSettings;
  requests: number;
  underlyings: {
    underlying: string;
    price: { p: number; t: string } | null;
    band: ReturnType<typeof bandFor> | null;
    error?: string;
    contracts: VendorOptionSnapshot[];
  }[];
}

export interface TickResult {
  status: 'outside' | 'taken' | 'exists';
  file?: string;
  requests: number;
  contracts: number;
  failed: string[];
}

/**
 * One tick of the recorder: inside the session, takes this slot's snapshot unless its file is
 * there. One underlying failing is noted in the file and the others go on.
 */
export async function recordQuotesTick(
  vendor: OptionQuotesVendor,
  settings: OptionQuoteSettings,
  dir: string,
  now: () => number = Date.now,
  log: (line: string) => void = () => {},
  /** A trial outside the session: the moment's own minute, into `<dir>/trial/`. */
  trial = false,
): Promise<TickResult> {
  const startedAt = now();
  const at = trial
    ? { date: 'trial', slot: startedAt, hhmm: hhmmNy(startedAt) }
    : quoteSlot(startedAt, settings.everyMinutes);
  if (!at) return { status: 'outside', requests: 0, contracts: 0, failed: [] };
  const file = quoteFile(dir, at.date, at.hhmm);
  if (await exists(file)) return { status: 'exists', file, requests: 0, contracts: 0, failed: [] };
  let requests = 0;
  const failed: string[] = [];
  const latest = await vendor.latestPrices(settings.underlyings);
  requests += latest.requests;
  const out: QuoteSnapshotFile['underlyings'] = [];
  for (const underlying of settings.underlyings) {
    const price = latest.prices.get(underlying) ?? null;
    if (!price) {
      failed.push(underlying);
      out.push({ underlying, price, band: null, error: 'no last trade', contracts: [] });
      continue;
    }
    const band = bandFor(price.p, trial ? nyDate(new Date(startedAt)) : at.date, settings);
    try {
      const r = await vendor.optionSnapshots(underlying, band);
      requests += r.requests;
      r.snapshots.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
      out.push({ underlying, price, band, contracts: r.snapshots });
    } catch (e) {
      failed.push(underlying);
      out.push({
        underlying,
        price,
        band,
        error: String((e as Error).message ?? e),
        contracts: [],
      });
    }
  }
  const body: QuoteSnapshotFile = {
    format: 'tm-option-quotes/1',
    vendor: vendor.vendor,
    feed: vendor.optionsFeed,
    date: at.date,
    slot: new Date(at.slot).toISOString(),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(now()).toISOString(),
    settings: { ...settings, underlyings: [...settings.underlyings] },
    requests,
    underlyings: out,
  };
  await mkdir(join(dir, at.date), { recursive: true });
  const tmp = `${file}.part`;
  await writeFile(tmp, gzipSync(JSON.stringify(body)));
  await rename(tmp, file);
  const contracts = out.reduce((n, u) => n + u.contracts.length, 0);
  log(
    `Option quotes ${at.date} ${at.hhmm}: ${contracts} contracts, ${requests} requests` +
      (failed.length ? `, failed: ${failed.join(', ')}` : '') +
      '.',
  );
  return { status: 'taken', file, requests, contracts, failed };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
