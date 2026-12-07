import {
  ivHistoryDepth,
  listOptionUniverse,
  loadOptionSnapshot,
  optionScreenDays,
  optionSignalsOn,
  saveOptionScreenRun,
  type Database,
} from '@tm/db';
import {
  addDays,
  IV_RV_SCREEN_ID,
  ivRvScreenSettings,
  nyDate,
  pickScreenPut,
  registryVolatility,
  regularSession,
  runIvRvScreen,
  type IvRvScreenOutput,
  type IvRvSymbolInput,
} from '@tm/domain';
import type { Logger } from 'pino';
import type { MarketInputs } from './market-inputs';

/**
 * The IV/RV premium-selling screen's daily scan (brief v0.1, N644, ADR 0172).
 * Once per trading day, after the options recording has stored and derived
 * that day, the worker gathers each universe symbol's stored signal row, its
 * IV history depth, RV20/RV60 from adjusted daily bars (calm tests only) and
 * the ~30-DTE Δ≈0.3 put from the day's stored chain, runs the screen and
 * stores the output. A research job: it never runs under the production
 * profile, places no orders and changes no strategy.
 */

export const IV_RV_SCAN = {
  /** The first day scanned: the last completed trading day when the screen shipped. */
  firstDay: '2026-12-04',
  /** 20:30 New York on a full day: the 16:45 recording and its derive retries are done. */
  afterCloseMinutes: 270,
  /** How far back a day without a stored scan is still scanned. */
  pendingDays: 7,
  /** A day whose scan failed waits this long before the next try. */
  retryMinutes: 15,
  /** Calendar days of daily bars read for RV60 (61 closes with holidays to spare). */
  barDays: 120,
} as const;

export interface IvRvScanOptions {
  /** Core Store: the universe and the signal rows. */
  db: Database;
  /** Research Store: the chain snapshots and the screen's output; defaults to `db`. */
  research?: Database;
  inputs: MarketInputs;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
  env?: Record<string, string | undefined>;
}

export interface IvRvScanState {
  failedAt: Map<string, number>;
}

/** When `day` may be scanned, or undefined when it was no trading day. */
export function ivRvScanFrom(day: string): number | undefined {
  const session = regularSession(day);
  if (!session) return undefined;
  return Date.parse(session.close) + IV_RV_SCAN.afterCloseMinutes * 60_000;
}

/** Whether this server runs research jobs (ADR 0170 A2: never under the production profile). */
export function researchJobsAllowed(env: Record<string, string | undefined> = process.env) {
  return env.DEPLOY_PROFILE !== 'production';
}

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : 'The scan failed').replace(/\s+/g, ' ').slice(0, 200);

/** Scans one day and stores its output, replacing any earlier output for the day. */
export async function scanIvRvDay(o: IvRvScanOptions, day: string): Promise<IvRvScreenOutput> {
  const research = o.research ?? o.db;
  const settings = ivRvScreenSettings(o.env ?? process.env);
  const universe = await listOptionUniverse(o.db);
  const signals = await optionSignalsOn(o.db, day);
  const depth = await ivHistoryDepth(o.db, addDays(day, -365), day);

  const inputs: IvRvSymbolInput[] = [];
  for (const u of universe) {
    const signal = signals.get(u.underlyingId) ?? null;
    const ivDays = depth.get(u.underlyingId) ?? { recorded: 0, rebuilt: 0 };
    const snapshot = await loadOptionSnapshot(research, u.underlyingId, day);
    const ranked =
      signal?.iv30 != null &&
      signal.ivPercentile != null &&
      ivDays.recorded + ivDays.rebuilt >= settings.minIvHistoryDays;
    let rv20: number | null = null;
    let rv60: number | null = null;
    if (ranked) {
      try {
        const bars = await o.inputs.dailyBars(
          { id: u.underlyingId, symbol: u.symbol, assetClass: u.assetClass },
          addDays(day, -IV_RV_SCAN.barDays),
          day,
          'split_and_dividend',
        );
        const closes = bars.filter((b) => nyDate(b.start) <= day).map((b) => b.close.toNumber());
        // The last close must be the scan day's own, or the RVs are not "on" that day.
        const last = bars.filter((b) => nyDate(b.start) <= day).at(-1);
        if (last && nyDate(last.start) === day) {
          rv20 = registryVolatility(closes, 20);
          rv60 = registryVolatility(closes, 60);
        }
      } catch (e) {
        o.logger.warn(
          { symbol: u.symbol, day, err: { message: shortError(e) } },
          'iv/rv screen bars failed',
        );
      }
    }
    inputs.push({
      symbol: u.symbol,
      signal,
      ivDays,
      snapshot: snapshot !== undefined,
      rv20,
      rv60,
      put: snapshot
        ? pickScreenPut(
            day,
            snapshot.rows.map((r) => ({
              expiry: r.expiry,
              strike: r.strike,
              right: r.right,
              bid: r.bid,
              ask: r.ask,
              deltaCalc: r.deltaCalc,
              delta: r.delta,
            })),
            settings.put,
          )
        : null,
    });
  }
  const output = runIvRvScreen(day, inputs, settings);
  const madeAt = (o.now ?? (() => new Date()))();
  await saveOptionScreenRun(research, { screen: IV_RV_SCREEN_ID, scanDate: day, output, madeAt });
  o.logger.info(
    {
      day,
      universe: output.universe,
      ranked: output.ranked,
      qualifiers: output.qualifierCount,
      top: output.qualifiers.slice(0, 5).map((r) => r.symbol),
      nearMisses: output.nearMisses.length,
      unranked: output.unranked.length,
      noReading: output.noReading.length,
      passCounts: output.passCounts,
    },
    'iv/rv screen stored',
  );
  return output;
}

/** One pass: scans every trading day that is due and not yet stored. */
export async function runIvRvScan(
  o: IvRvScanOptions,
  state: IvRvScanState,
): Promise<IvRvScreenOutput[]> {
  if (!researchJobsAllowed(o.env ?? process.env)) return [];
  const now = (o.now ?? (() => new Date()))();
  const back = addDays(nyDate(now), -IV_RV_SCAN.pendingDays);
  const since = back > IV_RV_SCAN.firstDay ? back : IV_RV_SCAN.firstDay;
  const done = await optionScreenDays(o.research ?? o.db, IV_RV_SCREEN_ID, since);
  const out: IvRvScreenOutput[] = [];
  for (let day = since; day <= nyDate(now); day = addDays(day, 1)) {
    if (done.has(day)) continue;
    const from = ivRvScanFrom(day);
    if (from === undefined || now.getTime() < from) continue;
    const failed = state.failedAt.get(day);
    if (failed !== undefined && now.getTime() - failed < IV_RV_SCAN.retryMinutes * 60_000) continue;
    try {
      out.push(await scanIvRvDay(o, day));
      state.failedAt.delete(day);
    } catch (e) {
      state.failedAt.set(day, now.getTime());
      o.logger.warn({ day, err: { message: shortError(e) } }, 'iv/rv screen failed');
    }
  }
  return out;
}
