import {
  listOptionUniverse,
  loadOptionSnapshot,
  loadOptionVolumeDay,
  replaceOptionVolumeDay,
  sumSnapshotVolumes,
  volumeDaysDue,
  type Database,
  type OptionVolumeRow,
} from '@tm/db';
import { addDays, nyDate, regularSession } from '@tm/domain';
import type { Logger } from 'pino';
import type { StockVolumes } from './stock-volume';

/**
 * The daily options-volume capture (N555, ADR 0151). Once per trading day,
 * after the evening session, the worker sums each underlying's stored chain
 * snapshot for that day (every contract, calls and puts apart), adds the
 * stock's own volume and the contract count, and writes one row per
 * underlying per day. Capture only: no factor, signal or screen reads it.
 *
 * - A day is only ever taken from its own snapshot (the recording stores each
 *   day's chain under that day), never filled in from a later one.
 * - Capturing a day again replaces all of that day's rows.
 * - Each row carries the chain feed it came from; Alpaca's OPRA feed is
 *   `opra` (N609); days taken from its free indicative feed stay `alpaca_indicative`.
 */

export const OPTION_VOLUME = {
  /** The first day captured: the capture starts going forward from its release. */
  firstDay: '2026-12-03',
  /** After the close plus the evening session, so the stock's daily bar is final. */
  afterCloseMinutes: 255,
  /** How far back a day without rows is still captured. */
  pendingDays: 10,
  /** A day whose capture failed waits this long before the next try. */
  retryMinutes: 15,
  /** The underlying whose stored sums are checked against its snapshot each day. */
  checkSymbol: 'SPY',
} as const;

export interface VolumeCaptureOptions {
  /** Core Store: the universe and the volume rows. */
  db: Database;
  /** Research Store: the raw chain snapshots; defaults to `db`. */
  research?: Database;
  /** The stock's daily volume; without it rows store no stock volume. */
  stockVolumes?: StockVolumes | undefined;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
  checkSymbol?: string;
}

export interface VolumeCaptureState {
  failedAt: Map<string, number>;
}

/** When `day` may be captured: 20:15 New York on a full day (17:15 on a half day). */
export function volumeCaptureFrom(day: string): number | undefined {
  const session = regularSession(day);
  if (!session) return undefined;
  return Date.parse(session.close) + OPTION_VOLUME.afterCloseMinutes * 60_000;
}

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : 'The capture failed').replace(/\s+/g, ' ').slice(0, 200);

export interface VolumeDayResult {
  day: string;
  rows: number;
  sources: string[];
  noChain: string[];
  stockVolume: { sip: number; iex: number; missing: string[] };
  check?: VolumeCheck | undefined;
}

export interface VolumeCheck {
  symbol: string;
  stored: { call: number; put: number; contracts: number; source: string };
  recomputed: { call: number; put: number; contracts: number; feed: string };
  tie: boolean;
}

/** Captures one day from its stored snapshots, replacing any rows it already has. */
export async function captureOptionVolumeDay(
  o: VolumeCaptureOptions,
  day: string,
): Promise<VolumeDayResult> {
  const now = (o.now ?? (() => new Date()))();
  const research = o.research ?? o.db;
  const sums = await sumSnapshotVolumes(research, day);
  const universe = await listOptionUniverse(o.db, false);
  const symbolOf = new Map(universe.map((u) => [u.underlyingId, u.symbol]));

  const usable = sums.filter((s) => {
    if (s.feeds.length === 1) return true;
    // Never happens (a day's chain is replaced whole), but a mixed day gets no label it can't back.
    o.logger.warn(
      { symbol: symbolOf.get(s.underlyingId), day, feeds: s.feeds },
      'options volume skipped: the day’s chain mixes feeds',
    );
    return false;
  });
  const symbols = usable
    .map((s) => symbolOf.get(s.underlyingId))
    .filter((s): s is string => s !== undefined);
  const stock = o.stockVolumes ? await o.stockVolumes(symbols, day) : new Map();

  const rows: OptionVolumeRow[] = usable.map((s) => {
    const symbol = symbolOf.get(s.underlyingId);
    const sv = symbol ? stock.get(symbol) : undefined;
    return {
      underlyingId: s.underlyingId,
      callVolume: s.callVolume,
      putVolume: s.putVolume,
      contractCount: s.contractCount,
      contractsWithoutVolume: s.contractsWithoutVolume,
      stockVolume: sv?.volume ?? null,
      stockVolumeSource: sv?.source ?? null,
      source: s.feeds[0] as string,
      chainAsOf: s.chainAsOf,
      chainFetchedAt: s.chainFetchedAt,
    };
  });
  await replaceOptionVolumeDay(o.db, day, rows, now);

  const captured = new Set(rows.map((r) => r.underlyingId));
  const noChain = universe
    .filter((u) => u.active && !captured.has(u.underlyingId))
    .map((u) => u.symbol)
    .sort();
  const svs = rows.map((r) => r.stockVolumeSource);
  const result: VolumeDayResult = {
    day,
    rows: rows.length,
    sources: [...new Set(rows.map((r) => r.source))],
    noChain,
    stockVolume: {
      sip: svs.filter((s) => s === 'alpaca_sip').length,
      iex: svs.filter((s) => s === 'alpaca_iex').length,
      missing: rows
        .filter((r) => r.stockVolume === null)
        .map((r) => symbolOf.get(r.underlyingId) ?? r.underlyingId)
        .sort(),
    },
  };

  const checkSymbol = o.checkSymbol ?? OPTION_VOLUME.checkSymbol;
  const checked = universe.find((u) => u.symbol === checkSymbol);
  if (checked && captured.has(checked.underlyingId)) {
    result.check = await checkOptionVolume(o, checked.underlyingId, checkSymbol, day);
  }
  o.logger.info(result, 'options volume captured');
  return result;
}

/**
 * Recomputes one underlying-day from the stored snapshot rows one by one,
 * apart from the SQL sum the capture used, and compares with the stored row.
 */
export async function checkOptionVolume(
  o: VolumeCaptureOptions,
  underlyingId: string,
  symbol: string,
  day: string,
): Promise<VolumeCheck | undefined> {
  const snapshot = await loadOptionSnapshot(o.research ?? o.db, underlyingId, day);
  const stored = (await loadOptionVolumeDay(o.db, day)).find(
    (r) => r.underlyingId === underlyingId,
  );
  if (!snapshot || !stored) return undefined;
  let call = 0;
  let put = 0;
  for (const r of snapshot.rows) {
    if (r.right === 'call') call += r.volume ?? 0;
    else put += r.volume ?? 0;
  }
  const check: VolumeCheck = {
    symbol,
    stored: {
      call: stored.callVolume,
      put: stored.putVolume,
      contracts: stored.contractCount,
      source: stored.source,
    },
    recomputed: { call, put, contracts: snapshot.rows.length, feed: snapshot.feed },
    tie:
      stored.callVolume === call &&
      stored.putVolume === put &&
      stored.contractCount === snapshot.rows.length &&
      stored.source === snapshot.feed,
  };
  if (!check.tie) o.logger.warn({ day, ...check }, 'options volume does not tie to its snapshot');
  return check;
}

/** One pass: captures every day that is due and not yet captured. */
export async function runOptionVolumeCapture(
  o: VolumeCaptureOptions,
  state: VolumeCaptureState,
): Promise<VolumeDayResult[]> {
  const now = (o.now ?? (() => new Date()))();
  const back = addDays(nyDate(now), -OPTION_VOLUME.pendingDays);
  const since = back > OPTION_VOLUME.firstDay ? back : OPTION_VOLUME.firstDay;
  const days = await volumeDaysDue(o.research ?? o.db, o.db, since);
  const out: VolumeDayResult[] = [];
  for (const day of days) {
    const from = volumeCaptureFrom(day);
    if (from === undefined || now.getTime() < from) continue;
    const failed = state.failedAt.get(day);
    if (failed !== undefined && now.getTime() - failed < OPTION_VOLUME.retryMinutes * 60_000)
      continue;
    try {
      out.push(await captureOptionVolumeDay(o, day));
      state.failedAt.delete(day);
    } catch (e) {
      state.failedAt.set(day, now.getTime());
      o.logger.warn({ day, err: { message: shortError(e) } }, 'options volume capture failed');
    }
  }
  return out;
}
