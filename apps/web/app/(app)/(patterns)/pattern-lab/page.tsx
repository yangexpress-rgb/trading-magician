import {
  labHostCandidates,
  latestLabStatus,
  latestMlSummary,
  outlookAwaitingResult,
  outlookReleasedOnceFrom,
  outlookResultHistory,
  outlookCallsOn,
  outlookSnapshotsOn,
  ruleStrategiesLive,
  sharedFeedOwner,
  withTenant,
} from '@tm/db';
import {
  labHostState,
  ML_SUMMARY_RULE_INFO,
  nyDate,
  outlookCallWindow,
  outlookShownDay,
  type DisplayPreferences,
} from '@tm/domain';
import type { Metadata } from 'next';
import { hostLine, LabHostAlerts } from '@/components/patterns/lab-host-line';
import { RegimeCard, SignalsCard, type RuleLive } from '@/components/patterns/lab-today';
import { OutlookCard } from '@/components/patterns/outlook-card';
import { PatternsNav } from '@/components/patterns/patterns-nav';
import { SetupLinks } from '@/components/patterns/setup-links';
import { readResearch } from '@/components/research/research-unavailable';
import { isAdmin } from '@/lib/server/admin';
import { appDb, researchFor } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Daily outlook' };
export const dynamic = 'force-dynamic';

/**
 * Patterns › Daily outlook (tabs spec v1, 2026-12-19): the index outlook card,
 * market regime and signals for the next trading session, read only from what
 * the ML host last sent. Data, discovery runs and Advanced are on the Discovery
 * tab (/pattern-lab/discovery). Nothing here, and nothing in trading, waits on
 * the host.
 */
export default async function DailyOutlookPage() {
  const tenant = await requireTenant();
  const now = new Date();
  const strategyNumbers = Object.values(ML_SUMMARY_RULE_INFO).map((i) => i.strategy);
  const callWindow = outlookCallWindow(now);
  const outlookDay = outlookShownDay(now);
  const [profile, admin, hosts, liveMap, outlook] = await Promise.all([
    getProfile(tenant),
    isAdmin(),
    withTenant(appDb(), tenant, async (tx) => labHostCandidates(tx, await sharedFeedOwner(tx))),
    withTenant(appDb(), tenant, (tx) => ruleStrategiesLive(tx, strategyNumbers)),
    outlookDay
      ? withTenant(appDb(), tenant, async (tx) => ({
          calls: await outlookCallsOn(tx, outlookDay),
          snapshots: await outlookSnapshotsOn(tx, outlookDay),
          history: await outlookResultHistory(tx, outlookDay),
          releasedOnceFrom: await outlookReleasedOnceFrom(tx),
          awaiting: await outlookAwaitingResult(tx, outlookDay),
        }))
      : Promise.resolve({
          calls: [],
          snapshots: [],
          history: [],
          releasedOnceFrom: null,
          awaiting: null,
        }),
  ]);
  const live: Record<string, RuleLive> = {};
  for (const [key, v] of liveMap)
    live[key] = {
      number: v.number,
      strategyId: v.strategyId,
      running: v.runtimeId !== null,
      exposure: v.exposure,
    };
  const prefs: DisplayPreferences = { timeZone: profile.timezone, locale: profile.locale };
  const [read, summaryRead] = await Promise.all([
    readResearch(() => researchFor(tenant)((tx) => latestLabStatus(tx))),
    readResearch(() => researchFor(tenant)((tx) => latestMlSummary(tx))),
  ]);
  const summary = summaryRead?.summary;
  const today = nyDate(now);
  const unreachable = read === undefined;
  const latest = read ?? undefined;
  const host = hosts.find((h) => h.chosen);
  const state = labHostState(host ? new Date(host.seenAt) : null, now);
  const line = hostLine(state, host, latest, now, prefs);

  return (
    <div className="space-y-4">
      {/* Patterns › Daily outlook: the tabs are the heading (N484, N755). */}
      <div>
        <PatternsNav heading />
        <p className="-mt-2 text-sm text-ink-muted">
          What the system sees for the next trading session, and your own call. Information only;
          trading never waits on it.
        </p>
      </div>

      <LabHostAlerts state={state} line={line} unreachable={unreachable} />
      {/* N911: the Setup rows this tab depends on. */}
      {admin && (
        <SetupLinks
          jobs={['outlook.preopen', 'outlook.preclose', 'outlook.outcome']}
          data={['outlook.fit', 'outlook.record', 'store.daily']}
        />
      )}

      <OutlookCard
        day={outlookDay}
        callWindow={callWindow}
        calls={outlook.calls}
        snapshots={outlook.snapshots}
        history={outlook.history}
        releasedOnceFrom={outlook.releasedOnceFrom}
        awaiting={outlook.awaiting}
        now={now}
        admin={admin}
        prefs={prefs}
      />
      <RegimeCard summary={summary} today={today} />
      <SignalsCard summary={summary} today={today} live={live} />
    </div>
  );
}
