import {
  eq,
  getStrategy,
  listMlModels,
  listTenantInstruments,
  loadValidationContext,
  loadOptionSignals,
  optionUnderlyingOptions,
  pilotOf,
  preferredLegAccountId,
  schema,
  StrategyError,
  strategyIdByLabNumber,
  withTenant,
  type RunHistoryEntry,
  type StrategyRunState,
} from '@tm/db';
import type { StrategyRunStateDto } from '@tm/contracts';
import {
  addDays,
  formatDateTime,
  isLabNumber,
  ivGateUnderlying,
  nyDate,
  signalAt,
  optionsTradingEnabled,
  STATUS_LABELS,
  isTestStrategy,
  signsInWithOAuth,
  volTargetSummary,
} from '@tm/domain';
import { Alert, Badge, buttonClasses, Card, ModeBadge, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ShareButton } from '@/components/sharing/share-button';
import { SharedBy } from '@/components/sharing/shared-by';
import { ArchiveButton } from '@/components/strategy/archive-button';
import { RowVersionProvider } from '@/components/strategy/row-version';
import { StrategyNameHeading } from '@/components/strategy/strategy-name';
import { StrategyTheoryLine } from '@/components/strategy/strategy-theory';
import { StrategyStatusBadge } from '@/components/strategy-status-badge';
import { RunStateBadge } from '@/components/strategy/run-state';
import { RunEventDetail, runEventTitle } from '@/components/strategy/run-history';
import { DocumentTitle } from '@/components/document-title';
import { isAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { MachineView } from '@/components/strategy/machine-view';
import { machineRunsOf } from '@/lib/server/machine-runs';
import { volTargetRunsOf } from '@/lib/server/vol-target-runs';
import { VolTargetView } from '@/components/strategy/vol-target-view';
import { IvGateCard } from '@/components/strategy/iv-gate-card';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { StrategyDescription } from '@/components/strategy/strategy-description';
import { machineSummary, strategySummary } from '@/lib/server/agents/strategy-summary';
import { strategyTitle } from '@/lib/strategy-title';
import { StrategyEditor } from './strategy-editor';

// A fixed title arrives with the first paint, so the page is never without
// one; DocumentTitle then puts the S number and name on the tab (N444, N461).
export const metadata: Metadata = { title: 'Strategy' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function StrategyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const tenant = await requireTenant();
  // A Lab number (ADR 0065) opens the strategy's canonical URL.
  if (!UUID.test(id)) {
    const number = decodeURIComponent(id);
    if (!isLabNumber(number)) notFound();
    const found = await withTenant(appDb(), tenant, (tx) => strategyIdByLabNumber(tx, number));
    if (!found) notFound();
    redirect(`/strategy-lab/${found}`);
  }
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  const loaded = await withTenant(appDb(), tenant, async (tx) => {
    const strategy = await getStrategy(tx, id);
    // N787 (spec Dec 18 P2-8): the rules in words lead the description; free text is Notes.
    const symbols = (await loadValidationContext(tx)).instruments;
    const symbol = (instrumentId: string) => symbols.get(instrumentId)?.symbol;
    return {
      strategy,
      summary: strategy.machine
        ? machineSummary(strategy.machine, symbol)
        : strategy.volTarget
          ? volTargetSummary(strategy.volTarget, (id) => symbol(id) ?? '?')
          : strategySummary(strategy.definition, symbol),
      machineRuns: await machineRunsOf(tx, strategy),
      volTargetRuns: await volTargetRunsOf(tx, strategy),
      // Positions, Sales, Process and Trades moved to the strategy's execution page (N615).
      instruments: await listTenantInstruments(tx),
      optionUnderlyings: await optionUnderlyingOptions(tx),
      mlModels: await listMlModels(tx),
      accounts: await tx
        .select({
          id: schema.tradingAccounts.id,
          nickname: schema.tradingAccounts.nickname,
          mode: schema.tradingAccounts.mode,
          maxExposure: schema.tradingAccounts.maxExposure,
          dailyLossLimit: schema.tradingAccounts.dailyLossLimit,
          pilotMaxOrder: schema.tradingAccounts.pilotMaxOrder,
          pilotMaxExposure: schema.tradingAccounts.pilotMaxExposure,
          pilotEndedAt: schema.tradingAccounts.pilotEndedAt,
          brokerEquity: schema.tradingAccounts.brokerEquity,
          brokerDayTrades: schema.tradingAccounts.brokerDayTrades,
          brokerMargin: schema.tradingAccounts.brokerMargin,
          provider: schema.brokerConnections.provider,
        })
        .from(schema.tradingAccounts)
        .innerJoin(
          schema.brokerConnections,
          eq(schema.brokerConnections.id, schema.tradingAccounts.brokerConnectionId),
        )
        .where(eq(schema.tradingAccounts.isActive, true))
        .orderBy(schema.tradingAccounts.nickname),
      preferredAccountId: await preferredLegAccountId(tx),
      // P2 (N566): the IV gate's reading now, the one the next decision would use.
      ivGate: await (async () => {
        const id = ivGateUnderlying(strategy.definition);
        if (!id) return undefined;
        const list = (await loadOptionSignals(tx, [id], addDays(nyDate(new Date()), -14))).get(id);
        return { id, signal: signalAt(list, Date.now(), (ms) => nyDate(new Date(ms))) };
      })(),
    };
  }).catch((e: unknown) => {
    if (e instanceof StrategyError && e.code === 'not_found') notFound();
    throw e;
  });
  // Recorded options underlyings (options brief v2 §6) are offered only by the options picker.
  const { strategy, instruments, optionUnderlyings, mlModels } = loaded;
  // New legs start on the Alpaca paper account when there is one (pickLegAccount).
  const accounts = loaded.accounts.map(
    ({ pilotMaxOrder, pilotMaxExposure, pilotEndedAt, provider, ...a }) => ({
      ...a,
      // N958 (ADR 0241): a TradeStation live account only takes dry runs for now.
      dryRunOnly: a.mode === 'live' && signsInWithOAuth(provider),
      pilot: pilotOf({ mode: a.mode, pilotMaxOrder, pilotMaxExposure, pilotEndedAt }),
      isDefault: a.id === loaded.preferredAccountId,
    }),
  );

  // Moved from the side column into the Execution section (N176).
  // N671, N672: status changes and run actions, newest first. A start or stop
  // is written with its status change in one transaction, so they share a time:
  // the run action then reads as the detail of that status change.
  const atSecond = { dateStyle: 'medium', timeStyle: 'long' } as const;
  const runEvents = strategy.runHistory;
  const folded = new Set<RunHistoryEntry>();
  const statusEvents = strategy.statusHistory.map((h) => {
    const run = runEvents.find(
      (e) =>
        !folded.has(e) &&
        (e.kind === 'started' || e.kind === 'stopped') &&
        e.at.getTime() === h.changedAt.getTime(),
    );
    if (run) folded.add(run);
    return { kind: 'status' as const, at: h.changedAt, h, run };
  });
  const history = [
    ...statusEvents,
    ...runEvents.filter((e) => !folded.has(e)).map((r) => ({ kind: 'run' as const, at: r.at, r })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  const versionsCard = (
    <Card aria-labelledby="versions-heading">
      <h2 id="versions-heading" className="section-title">
        Versions and status history
      </h2>
      {strategy.versions.length === 0 ? (
        <p className="mt-1 text-sm text-ink-muted">
          Draft only. A version is saved when the strategy starts.
        </p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {strategy.versions.map((v) => (
            <li key={v.id}>
              <Link href={`/strategy-lab/${strategy.id}/versions/${v.versionNo}`}>
                Version {v.versionNo}
              </Link>
              {v.id === strategy.currentVersion?.id && ' (current)'}
              {v.capitalChange && ' · initial capital changed'} ·{' '}
              {formatDateTime(v.createdAt, prefs)}
            </li>
          ))}
        </ul>
      )}
      {strategy.hasUnpublishedChanges && strategy.currentVersion && (
        <p className="mt-2 text-sm text-ink-muted">
          The draft has changes since the current version.
        </p>
      )}
      {history.length > 0 && (
        <>
          <h3 className="mt-4 text-sm font-semibold">Status history</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {history.map((e) =>
              e.kind === 'status' ? (
                <li key={`${e.h.changedAt.toISOString()}-${e.h.toStatus}`}>
                  {STATUS_LABELS[e.h.fromStatus]} → {STATUS_LABELS[e.h.toStatus]}
                  {e.h.versionNo !== null && e.h.toStatus === 'actively_executing'
                    ? ` (version ${e.h.versionNo})`
                    : ''}{' '}
                  · {formatDateTime(e.h.changedAt, prefs, atSecond)}
                  {e.run && <RunEventDetail entry={e.run} />}
                  {e.h.reason && !e.run?.reason && (
                    <span className="block text-ink-muted">{e.h.reason}</span>
                  )}
                </li>
              ) : (
                <li key={`${e.r.at.toISOString()}-${e.r.kind}-${e.r.runtimeId ?? ''}`}>
                  {runEventTitle(e.r)} · {formatDateTime(e.r.at, prefs, atSecond)}
                  <RunEventDetail entry={e.r} />
                </li>
              ),
            )}
          </ul>
        </>
      )}
    </Card>
  );

  return (
    <RowVersionProvider initial={strategy.rowVersion}>
      <DocumentTitle title={strategyTitle(strategy)} />
      <p className="mb-2 text-sm">
        <Link href="/strategy-lab">← All strategies</Link>
      </p>
      <PageHeader
        // Its S number, then its name (N444); double-click the name to rename it (N190).
        title={
          <StrategyNameHeading
            strategyId={strategy.id}
            number={strategy.labNumber}
            name={strategy.name}
            initialRowVersion={strategy.rowVersion}
          />
        }
        // The theory it refers to, under its name; double-click to change it (N191).
        subtitle={
          <StrategyTheoryLine
            strategyId={strategy.id}
            library={strategy.library}
            initialRowVersion={strategy.rowVersion}
            editable={strategy.status !== 'actively_executing'}
          />
        }
        description={<StrategyDescription summary={loaded.summary} notes={strategy.description} />}
        actions={
          <>
            {strategy.archivedAt && <Badge tone="neutral">Archived</Badge>}
            {/* N772: a test strategy stops itself 7 days after Start unless chosen otherwise. */}
            {isTestStrategy(strategy.tags) && <Badge tone="warn">Test</Badge>}
            {strategy.currentVersion && <Badge>Version {strategy.currentVersion.versionNo}</Badge>}
            <StrategyStatusBadge status={strategy.displayStatus} />
            <RunStateBadge run={strategy.run} />
            {/* Its type, from its rules (N413). */}
            <StrategyTypeTag category={strategy.category} />
            <ModeBadge mode="paper" />
            {/* Positions, cycles and results live on its execution page (N615). */}
            {(strategy.runs.length > 0 || strategy.versions.length > 0) && (
              <Link
                href={`/execution/strategy/${strategy.id}`}
                className={buttonClasses('secondary', 'sm')}
              >
                Execution
              </Link>
            )}
            <Link
              href={`/strategy-lab?copy=${strategy.id}`}
              className={buttonClasses('secondary', 'sm')}
            >
              Make a copy
            </Link>
            {/* Sharing shares the strategy, never its optional theory (ADR 0056, 0072). */}
            {strategy.labNumber && (
              <ShareButton
                source={{ kind: 'lab', strategyId: strategy.id }}
                label={`${strategy.labNumber} ${strategy.name}`}
                isAdmin={await isAdmin()}
                size="sm"
              />
            )}
            {/* Archive or Restore, with the list's rule while it runs (N726). */}
            <ArchiveButton
              strategyId={strategy.id}
              archived={strategy.archivedAt !== null}
              running={strategy.status === 'actively_executing'}
              initialRowVersion={strategy.rowVersion}
            />
          </>
        }
      />
      {strategy.archivedAt && (
        <div className="-mt-4 mb-4">
          <Alert tone="info">
            Archived on {formatDateTime(strategy.archivedAt, prefs)}. It is hidden from the Strategy
            Lab list unless the Archived filter shows it. Restore puts it back.
          </Alert>
        </div>
      )}
      {strategy.sharedBy && (
        <div className="-mt-4 mb-4">
          <SharedBy sharedBy={strategy.sharedBy} prefs={prefs} />
        </div>
      )}
      {loaded.ivGate && (
        <IvGateCard
          definition={strategy.definition}
          signal={loaded.ivGate.signal}
          symbol={instruments.find((i) => i.id === loaded.ivGate?.id)?.symbol ?? 'the underlying'}
        />
      )}
      {strategy.form === 'vol_target' && strategy.volTarget ? (
        <VolTargetView
          strategyId={strategy.id}
          strategyName={
            strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name
          }
          tags={strategy.tags}
          status={strategy.status}
          run={strategy.run && runDto(strategy.run)}
          runs={strategy.runs.map(runDto)}
          volTarget={strategy.volTarget}
          carrier={strategy.definition}
          volTargetRuns={loaded.volTargetRuns}
          instruments={instruments}
          accounts={accounts}
          timeZone={profile.timezone}
          baseCurrency={profile.baseCurrency}
          history={versionsCard}
          initialRowVersion={strategy.rowVersion}
        />
      ) : strategy.form === 'state_machine' && strategy.machine ? (
        <MachineView
          strategyId={strategy.id}
          strategyName={
            strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name
          }
          tags={strategy.tags}
          status={strategy.status}
          run={strategy.run && runDto(strategy.run)}
          runs={strategy.runs.map(runDto)}
          machine={strategy.machine}
          carrier={strategy.definition}
          machineRuns={loaded.machineRuns}
          instruments={instruments}
          accounts={accounts}
          timeZone={profile.timezone}
          baseCurrency={profile.baseCurrency}
          history={versionsCard}
          initialRowVersion={strategy.rowVersion}
        />
      ) : (
        <StrategyEditor
          strategyId={strategy.id}
          strategyName={
            strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name
          }
          tags={strategy.tags}
          status={strategy.status}
          run={strategy.run && runDto(strategy.run)}
          runs={strategy.runs.map(runDto)}
          initialDefinition={strategy.definition}
          initialRowVersion={strategy.rowVersion}
          instruments={instruments}
          optionsTrading={optionsTradingEnabled()}
          optionUnderlyings={optionUnderlyings.map((u) => ({
            id: u.id,
            symbol: u.symbol,
            displayName: u.displayName,
            latestAsOf: u.latestAsOf,
            latestClose: u.latestClose ?? null,
          }))}
          mlModels={mlModels}
          accounts={accounts}
          timeZone={profile.timezone}
          baseCurrency={profile.baseCurrency}
          history={versionsCard}
        />
      )}
    </RowVersionProvider>
  );
}

/** A run as the client gets it: dates as ISO text (N308). */
function runDto(r: StrategyRunState): StrategyRunStateDto {
  return {
    ...r,
    startedAt: r.startedAt.toISOString(),
    pausedByYouAt: r.pausedByYouAt?.toISOString() ?? null,
  };
}
