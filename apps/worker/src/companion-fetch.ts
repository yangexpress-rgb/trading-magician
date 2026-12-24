import {
  answerCompanionFetches,
  claimPatternScan,
  clearStaleCompanionFetches,
  exportResearchSlice,
  patternsDueForDecay,
  releaseStalledPatternScans,
  encodeBars,
  encodeEvents,
  instrumentRefs,
  labRunsForHost,
  outlookCallsSince,
  loadEventData,
  loadOptionSignals,
  readCoreMirrorPage,
  type Database,
  type FetchAnswerer,
  type FetchAnswers,
  type FetchRequest,
  type AlpacaProbeAnswer,
  type BacktestClaimAnswer,
  type IndexHistoryReader,
  type IndexQuotesAnswer,
  type LabSymbolBarsAnswer,
  type TrackbSipAnswer,
} from '@tm/db';
import type { HistoricalDataProvider } from '@tm/domain';
import type { Logger } from 'pino';
import type { FundamentalsLoader } from './fundamentals';

/**
 * Answers the Local Companion's data requests (ADR 0118): members, daily
 * bars, filings and earnings, through the same functions the cloud's ML
 * snapshot job calls, so what the companion computes equals the cloud's. Bars
 * come through the person's feeds (or the sharing admin's, N237) on the
 * background budget, like every research job. A quiet pass is one indexed read.
 */

export interface CompanionFetchDeps {
  db: Database;
  /** The Research Store, where pattern scans queue (ADR 0120); defaults to `db`. */
  research?: Database;
  /** Bars for a user, through their routes (createMemberHistory, patient and in the background). */
  history: (userId: string) => HistoricalDataProvider;
  fundamentals: FundamentalsLoader;
  /** A model universe's members today, as the ML snapshot job resolves them. */
  members: (universe: string) => Promise<string[]>;
  /** The factor store's members, as the pattern snapshot job resolves them (ADR 0119). */
  patternMembers: () => Promise<{ members: string[]; sessionMembers: string[]; from: string }>;
  /** Research runs on the companion (ADR 0121): scans it left running two days go back in the queue. */
  releaseStalledScans?: boolean;
  /** Track B SIP pages (N559, ADR 0153) through the admin's Alpaca feed key; absent when there is none. */
  sip?: ((request: FetchRequest<'trackb_sip'>) => Promise<TrackbSipAnswer>) | undefined;
  /** Pattern Lab's bars by ticker (N745) through the admin's Alpaca key; absent when there is none. */
  labSymbolBars?:
    ((request: FetchRequest<'lab_symbol_bars'>) => Promise<LabSymbolBarsAnswer>) | undefined;
  /**
   * The indices strip's Cboe quotes read now (N795, ADR 0216); throws when they are switched off.
   * Absent: the request is refused.
   */
  indexQuotes?: (() => Promise<IndexQuotesAnswer>) | undefined;
  /** The indices' daily histories for the Studio's store (N834), as the index feed holds them. */
  indexHistory?: IndexHistoryReader | undefined;
  /** The fixed, read-only Alpaca coverage check through the admin's key (outlook-model 4). */
  alpacaProbe?: ((check?: 'first' | 'second') => Promise<AlpacaProbeAnswer>) | undefined;
  /** Whether the person may use the admin's key: a platform admin. */
  isAdmin?: ((userId: string) => Promise<boolean>) | undefined;
  /**
   * N817: hands the Mac Studio its next back test with the run's work package
   * (studio-backtests.ts). Absent: the request is refused.
   */
  studioBacktests?:
    | ((
        connectionId: string,
        request: FetchRequest<'backtest_claim'>,
      ) => Promise<BacktestClaimAnswer>)
    | undefined;
}

export function companionFetchAnswerer(deps: CompanionFetchDeps): FetchAnswerer {
  const answer = async (
    kind: string,
    request: unknown,
    userId: string,
    context?: { connectionId: string },
  ): Promise<unknown> => {
    switch (kind) {
      case 'members': {
        const { universe } = request as { universe: string };
        const ids = [...new Set(await deps.members(universe))].sort();
        const refs = await deps.db.transaction((tx) => instrumentRefs(tx, ids));
        return { ids, refs: [...refs] } satisfies FetchAnswers['members'];
      }
      case 'bars': {
        const { requests } = request as {
          requests: Parameters<HistoricalDataProvider['getBars']>[0][];
        };
        const history = deps.history(userId);
        const results = history.getBarsMany
          ? await history.getBarsMany(requests)
          : await Promise.all(
              requests.map((r) =>
                history
                  .getBars(r)
                  .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
              ),
            );
        return encodeBars(results);
      }
      case 'filings': {
        const { instruments, syncedSince } = request as {
          instruments: { id: string; symbol: string; cik?: number }[];
          syncedSince?: string;
        };
        const filings = await deps.fundamentals(userId, instruments, {
          perSymbolWarnings: false,
          ...(syncedSince ? { syncedSince: new Date(syncedSince) } : {}),
        });
        return { byId: [...filings.byId] } satisfies FetchAnswers['filings'];
      }
      case 'events': {
        const { ids, metrics } = request as { ids: string[]; metrics?: string[] };
        const reads = new Set(metrics ?? ['earnings.sue_ts']);
        const data = await loadEventData(deps.db, new Map(ids.map((id) => [id, reads])));
        return encodeEvents(data);
      }
      case 'pattern_members': {
        const found = await deps.patternMembers();
        const members = [...new Set(found.members)].sort();
        const refs = await deps.db.transaction((tx) => instrumentRefs(tx, members));
        return {
          members,
          sessionMembers: found.sessionMembers,
          refs: [...refs],
          from: found.from,
        } satisfies FetchAnswers['pattern_members'];
      }
      case 'option_signals': {
        const { ids, from } = request as { ids: string[]; from: string };
        return {
          byId: [...(await loadOptionSignals(deps.db, ids, from))],
        } satisfies FetchAnswers['option_signals'];
      }
      case 'pattern_scan':
        return claimPatternScan(deps.research ?? deps.db);
      case 'pattern_decay_due': {
        const { today } = request as { today: string };
        return patternsDueForDecay(deps.research ?? deps.db, today);
      }
      case 'trackb_sip': {
        if (!deps.sip) throw new Error('No Alpaca key is available for SIP data');
        if (!(await deps.isAdmin?.(userId)))
          throw new Error('Only a platform admin may ask for SIP data');
        return deps.sip(request as FetchRequest<'trackb_sip'>);
      }
      case 'research_export':
        return exportResearchSlice(
          deps.research ?? deps.db,
          request as Parameters<typeof exportResearchSlice>[1],
        );
      case 'lab_symbol_bars': {
        if (!deps.labSymbolBars) throw new Error('No Alpaca key is available for these bars');
        if (!(await deps.isAdmin?.(userId)))
          throw new Error('Only a platform admin may ask for bars by ticker');
        return deps.labSymbolBars(request as FetchRequest<'lab_symbol_bars'>);
      }
      case 'lab_runs':
        if (!context) throw new Error('The asking computer is unknown');
        return labRunsForHost(deps.db, context.connectionId, request as FetchRequest<'lab_runs'>);
      case 'index_outlook_calls':
        if (!(await deps.isAdmin?.(userId)))
          throw new Error('Only a platform admin may ask for the pre-open calls');
        return outlookCallsSince(deps.db, (request as FetchRequest<'index_outlook_calls'>).from);
      case 'index_quotes':
        // The same terms as the strip (ADR 0146): staging and the owner's own research only.
        if (!deps.indexQuotes) throw new Error('The index quotes are not set up on this server');
        if (!(await deps.isAdmin?.(userId)))
          throw new Error('Only a platform admin may ask for the index quotes');
        return deps.indexQuotes();
      case 'alpaca_probe':
        if (!deps.alpacaProbe) throw new Error('No Alpaca key is available for the check');
        if (!(await deps.isAdmin?.(userId)))
          throw new Error('Only a platform admin may run the Alpaca check');
        return deps.alpacaProbe((request as FetchRequest<'alpaca_probe'>).check);
      case 'core_mirror':
        // The admin's mirror of Core's inputs for the Studio's store (ADR 0223, N816).
        if (!(await deps.isAdmin?.(userId)))
          throw new Error('Only a platform admin may mirror Core’s data');
        // Recorded option chains (N818) live in the Research Store.
        return readCoreMirrorPage(deps.db, request as FetchRequest<'core_mirror'>, {
          research: deps.research,
          indexHistory: deps.indexHistory,
        });
      case 'backtest_claim':
        if (!context) throw new Error('The asking computer is unknown');
        if (!deps.studioBacktests)
          throw new Error('This server does not hand back tests to the Mac Studio');
        // The claim itself answers only the ML host's pairing, and only while back tests run
        // on the Studio (claim_studio_backtest_run).
        return deps.studioBacktests(
          context.connectionId,
          request as FetchRequest<'backtest_claim'>,
        );
      default:
        throw new Error(`Unknown request kind ${kind}`);
    }
  };
  return answer as FetchAnswerer;
}

/** Requests answered side by side in one pass (N706, ADR 0195). */
export const ANSWER_CONCURRENCY = 8;
/** The pause before the next pass while requests keep arriving (N706). */
export const BUSY_POLL_MS = 200;

export interface CompanionFetchLoop {
  stop(): Promise<void>;
}

export function startCompanionFetchLoop(
  options: CompanionFetchDeps & {
    logger: Pick<Logger, 'info' | 'warn' | 'error'>;
    pollMs?: number;
  },
): CompanionFetchLoop {
  const pollMs = options.pollMs ?? 3_000;
  const answer = companionFetchAnswerer(options);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let lastClear = 0;
  /** Whether the last pass answered anything: then the next one follows at once (N706). */
  let busy = false;

  const pass = async () => {
    try {
      const answered = await answerCompanionFetches({
        core: options.db,
        answer,
        concurrency: ANSWER_CONCURRENCY,
      });
      busy = answered.length > 0;
      for (const a of answered) {
        if (a.error)
          options.logger.warn(
            { fetch: a.id, kind: a.kind, error: a.error },
            'companion request failed',
          );
      }
      if (Date.now() - lastClear > 600_000) {
        lastClear = Date.now();
        await clearStaleCompanionFetches(options.db);
        if (options.releaseStalledScans) {
          const released = await releaseStalledPatternScans(options.research ?? options.db);
          if (released.length > 0)
            options.logger.warn(
              { scans: released },
              'pattern scans left running two days put back in the queue',
            );
        }
      }
    } catch (err) {
      options.logger.error({ err }, 'companion request pass failed');
    }
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(
      () => {
        running = pass().finally(schedule);
      },
      busy ? BUSY_POLL_MS : pollMs,
    );
  };
  running = pass().finally(schedule);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
