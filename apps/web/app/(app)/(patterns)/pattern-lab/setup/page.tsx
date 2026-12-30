import {
  backtestRunnerStatus,
  latestLabStatus,
  readStudioTimingRow,
  setupState,
  STUDIO_BARS,
  STUDIO_MINUTES_FROM,
  STUDIO_OPTIONS,
} from '@tm/db';
import { SETUP_JOBS, SETUP_RULES } from '@tm/domain';
import { EmptyState } from '@tm/ui';
import type { Metadata } from 'next';
import { PatternsNav } from '@/components/patterns/patterns-nav';
import { SetupView } from '@/components/patterns/setup-view';
import { StudioTimingCard } from '@/components/patterns/studio-timing-card';
import { readResearch } from '@/components/research/research-unavailable';
import { isAdmin } from '@/lib/server/admin';
import { appDb, researchFor } from '@/lib/server/db';
import { serverEnv } from '@/lib/server/env';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { withTenant } from '@tm/db';
import {
  backupWarning,
  dataRows,
  hostCards,
  jobRows,
  switchRows,
  changeRows,
  type SetupInputs,
} from '@/lib/setup-view';

export const metadata: Metadata = { title: 'Setup' };
export const dynamic = 'force-dynamic';

/**
 * Patterns › Setup (N909, spec patterns_setup_tab_spec_v1, v1 = §3.1–3.4): what runs by itself, on
 * which machine and when, how its last run went; what data is stored where and from when to when;
 * and which choices are switched on, from the registry in @tm/domain and what the hosts report.
 * The one thing the owner changes here is the Studio's job times (N949), which its hello takes.
 */
export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<{ focus?: string | string[] }>;
}) {
  const asked = (await searchParams).focus;
  const focus = typeof asked === 'string' ? asked.slice(0, 60) : undefined;
  const tenant = await requireTenant();
  const admin = await isAdmin();
  if (!admin)
    return (
      <div className="space-y-4">
        <PatternsNav heading />
        <EmptyState title="Only the owner sees Setup">
          This tab lists the system&apos;s scheduled jobs, data sets and switches.
        </EmptyState>
      </div>
    );
  const now = new Date();
  const alertKeys = SETUP_JOBS.flatMap((j) => (j.source.kind === 'alert' ? [j.source.rule] : []));
  const [profile, state, runner, lab, timing] = await Promise.all([
    getProfile(tenant),
    withTenant(appDb(), tenant, (tx) => setupState(tx, alertKeys)),
    backtestRunnerStatus(appDb(), now),
    readResearch(async () => (await researchFor(tenant)((tx) => latestLabStatus(tx))) ?? null),
    // N949: the owner's job times.
    withTenant(appDb(), tenant, (tx) => readStudioTimingRow(tx)),
  ]);
  const input: SetupInputs = {
    state,
    lab: lab ? { madeAt: lab.madeAt, receivedAt: lab.receivedAt, status: lab.status } : null,
    railway: { commit: serverEnv().RAILWAY_GIT_COMMIT_SHA ?? null },
    runner: { runsOn: runner.runsOn, changedAt: runner.changedAt },
    code: {
      studioBars: STUDIO_BARS,
      minutesFrom: STUDIO_MINUTES_FROM,
      optionsOnStudio: STUDIO_OPTIONS,
    },
    timing: timing.timing,
    now,
  };
  const data = dataRows(input);
  return (
    <div className="space-y-4">
      <div>
        <PatternsNav heading />
        <p className="-mt-2 text-sm text-ink-muted">
          What is set up in the system: what runs by itself, where and when; what data is stored
          where; and which choices are switched on. New York time. Only the job times below can be
          changed here.
        </p>
      </div>
      <StudioTimingCard
        timing={timing.timing}
        changedAt={timing.changedAt}
        studioSeenAt={state.studio?.seenAt ?? null}
      />
      <SetupView
        hosts={hostCards(input)}
        jobs={jobRows(input)}
        data={data}
        switches={switchRows(input)}
        changes={changeRows(state)}
        rules={SETUP_RULES}
        backupWarning={backupWarning(data)}
        reportAt={state.studio?.reportAt ?? null}
        labUnreachable={lab === undefined}
        locale={profile.locale}
        now={now.toISOString()}
        focus={focus}
      />
    </div>
  );
}
