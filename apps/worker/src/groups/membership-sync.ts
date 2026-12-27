import {
  membershipCoverageByYear,
  syncMembershipPeriods,
  type Database,
  type MembershipSyncResult,
  type MembershipYear,
  type StoredMembershipPeriod,
} from '@tm/db';
import {
  currentSymbolFor,
  NDX_HISTORY_SOURCE,
  NDX_PERIODS,
  NDX_PERIODS_THROUGH,
  SP500_HISTORY_SOURCE,
  SP500_PERIODS,
  SP500_PERIODS_THROUGH,
  type MembershipPeriod,
} from '@tm/domain';
import type { Logger } from 'pino';
import { setupRuns } from '../setup-runs';

/**
 * Stores the imported S&P 500 history (data inputs part 2, item C, N324,
 * ADR 0112) in group_membership_period and reports what it stored. Runs when
 * the worker starts and once a day; running it again changes nothing unless
 * the file was re-imported or a symbol has since become resolvable. Each
 * period resolves through the symbol its company trades under now (FB and
 * META are one instrument); a period that ended before the price feed's
 * history begins, or whose symbol no feed lists, is stored without an
 * instrument.
 */

/** A group with an imported point-in-time history. */
export interface HistoryGroup {
  id: 'sp500' | 'ndx';
  source: string;
  through: string;
  periods: readonly MembershipPeriod[];
}

export const SP500_HISTORY_GROUP: HistoryGroup = {
  id: 'sp500',
  source: SP500_HISTORY_SOURCE,
  through: SP500_PERIODS_THROUGH,
  periods: SP500_PERIODS,
};

/**
 * The Nasdaq-100's history (ML feature store v1, 2026-12-17), stored for
 * Pattern Lab; the app's Nasdaq-100 back tests still read today's list.
 */
export const NDX_HISTORY_GROUP: HistoryGroup = {
  id: 'ndx',
  source: NDX_HISTORY_SOURCE,
  through: NDX_PERIODS_THROUGH,
  periods: NDX_PERIODS,
};

export interface MembershipReport extends MembershipSyncResult {
  group: string;
  through: string;
  periods: number;
  /** Periods stored without an instrument because they ended before the feed's history. */
  beforeBars: number;
  /** Symbols (as the file writes them) of periods inside the feed's history that matched nothing. */
  unresolved: string[];
  byYear: MembershipYear[];
}

export async function syncSp500Membership(options: {
  db: Database;
  /** The Research Store, for the coverage report's factor rows (ADR 0115); defaults to `db`. */
  research?: Database;
  /**
   * Whether the factor store is here to report coverage from (default true). False while
   * research runs on the Local Companion (N499): the report then leaves the years out.
   */
  factorStore?: boolean;
  /** Instruments for symbols, registering the ones the feed lists. */
  resolve: (symbols: readonly string[]) => Promise<Map<string, string>>;
  /** The first day the price feed has bars for; earlier periods have none. */
  barsFrom: string;
  now: () => Date;
  logger: Pick<Logger, 'info' | 'warn'>;
  periods?: readonly MembershipPeriod[];
  /** Which group's history; the S&P 500 when absent. */
  group?: HistoryGroup;
}): Promise<MembershipReport> {
  const group = options.group ?? SP500_HISTORY_GROUP;
  const periods = options.periods ?? group.periods;
  const inBars = (p: MembershipPeriod) => p.to === null || p.to > options.barsFrom;
  const targets = new Map<MembershipPeriod, string | undefined>();
  for (const p of periods) targets.set(p, inBars(p) ? currentSymbolFor(p) : undefined);
  const wanted = [...new Set([...targets.values()].filter((s): s is string => !!s))].sort();
  const ids = await options.resolve(wanted);
  const rows: StoredMembershipPeriod[] = periods.map((p) => {
    const target = targets.get(p);
    return {
      symbol: p.symbol,
      from: p.from,
      to: p.to,
      instrumentId: (target && ids.get(target)) ?? null,
    };
  });
  const sync = await syncMembershipPeriods(options.db, {
    groupId: group.id,
    source: group.source,
    periods: rows,
  });
  const unresolved = [
    ...new Set(periods.filter((p, i) => inBars(p) && !rows[i]?.instrumentId).map((p) => p.symbol)),
  ].sort();
  const year = Number(options.barsFrom.slice(0, 4));
  const report: MembershipReport = {
    group: group.id,
    through: group.through,
    ...sync,
    periods: rows.length,
    beforeBars: periods.filter((p) => !inBars(p)).length,
    unresolved,
    byYear:
      options.factorStore === false || group.id !== 'sp500'
        ? []
        : await membershipCoverageByYear(
            options.db,
            group.id,
            year,
            options.now().getUTCFullYear(),
            options.research ?? options.db,
          ),
  };
  options.logger.info(
    {
      group: report.group,
      through: report.through,
      periods: report.periods,
      inserted: report.inserted,
      updated: report.updated,
      deleted: report.deleted,
      unchanged: report.unchanged,
      beforeBars: report.beforeBars,
      unresolvedCount: report.unresolved.length,
      unresolved: report.unresolved,
      byYear: report.byYear,
    },
    'group membership stored',
  );
  return report;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

/**
 * Runs the sync now and then daily, so symbols a feed lists later resolve.
 * A failure is logged and retried after 10 minutes; it never stops the worker.
 */
export function startMembershipSync(
  options: Parameters<typeof syncSp500Membership>[0] & { everyMs?: number; retryMs?: number },
): { stop: () => void; done: Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const run = async () => {
    let wait = options.everyMs ?? DAY_MS;
    try {
      await setupRuns.time('railway.membership', async () => {
        for (const group of [SP500_HISTORY_GROUP, NDX_HISTORY_GROUP])
          await syncSp500Membership({ ...options, group });
      });
    } catch (error) {
      // A worker can start before the web deploy has added the table: try again soon.
      wait = options.retryMs ?? RETRY_MS;
      options.logger.warn({ err: error }, 'group membership not stored; trying again shortly');
    }
    if (!stopped) timer = setTimeout(() => void run(), wait);
  };
  const done = run();
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    done,
  };
}
