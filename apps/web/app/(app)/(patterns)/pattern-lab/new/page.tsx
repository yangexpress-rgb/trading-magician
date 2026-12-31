import { instrumentsForSymbols, labHostCandidates, sharedFeedOwner, withTenant } from '@tm/db';
import {
  LAB_EVENT_NAMED,
  SP500_SECTORS,
  LAB_LOCKBOX_FIRST_DAY,
  labHostState,
  LAB_MAX_CONDITIONS,
  LAB_TRIAL_CAP,
  LAB_CONTROL_RUNS,
  labDay,
  lastClosedDay,
} from '@tm/domain';
import { Card, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';
import { RunForm } from './run-form';

export const metadata: Metadata = { title: 'New discovery run · Discovery' };
export const dynamic = 'force-dynamic';

/** Pattern Lab › New discovery run (U3, N744): admins only at first (O318). */
export default async function NewRunPage() {
  const tenant = await requireAdmin();
  const { hosts, eventInstruments } = await withTenant(appDb(), tenant, async (tx) => ({
    hosts: await labHostCandidates(tx, await sharedFeedOwner(tx)),
    // The event builder's instruments (N968): the named nine and the S&P 500's members.
    eventInstruments: await instrumentsForSymbols(tx, [
      ...LAB_EVENT_NAMED,
      ...SP500_SECTORS.keys(),
    ]),
  }));
  const host = hosts.find((h) => h.chosen);
  const online = labHostState(host ? new Date(host.seenAt) : null, new Date()) === 'online';
  const lockboxTo = lastClosedDay(Date.now());
  const lockboxLine = `Lockbox: ${labDay(LAB_LOCKBOX_FIRST_DAY)} to ${labDay(lockboxTo)}. The search never sees it. These dates are recorded with the time when you press Discover, before the ML host gets the run.`;
  return (
    <div className="space-y-4">
      <PageHeader
        title="New discovery run"
        description="Say what counts as a win. The ML host searches the feature library for what came before wins, picks the factors and thresholds itself, and checks every result out of sample and against a control run."
      />
      <p className="text-sm">
        <Link href="/pattern-lab/discovery" className="underline">
          ← Discovery
        </Link>
      </p>
      <Card className="space-y-4">
        <RunForm
          lockboxLine={lockboxLine}
          eventInstruments={eventInstruments.map((i) => ({
            ...i,
            kind: i.kind === 'indicator_only' ? 'indicator_only' : 'tradable',
          }))}
          blocked={
            online
              ? null
              : 'The ML host is offline, so a run can’t start now. Discover works again once it checks in. The last results stay on Pattern Lab.'
          }
        />
      </Card>
      <p className="text-xs text-ink-muted">
        Each run tries up to {(LAB_TRIAL_CAP / 2).toLocaleString('en-US')} combinations of up to{' '}
        {LAB_MAX_CONDITIONS} conditions, and as many again in each of its {LAB_CONTROL_RUNS} control
        runs on scrambled outcomes.
      </p>
    </div>
  );
}
