import { resolveLimits, type CountLimit, type FeatureLimit, type PlanLimits } from '@tm/domain';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import { isPlatformAdmin } from './admin';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import {
  backtestRuns,
  brokerConnections,
  entitlements,
  plans,
  strategies,
  strategyRuntimes,
  tradingAccounts,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * Plan limits, enforced on the server (Design v1.0 §4.3, §19.8; ADR 0022).
 * A user's limits are their plan's, resolved at read time so a change to the
 * plan catalog applies at once, with any per-user overrides on top.
 */

export interface PlanLimitDetails {
  limit: CountLimit | FeatureLimit;
  planCode: string;
  planName: string;
  allowed: number | boolean;
  used?: number;
}

export class PlanLimitError extends Error {
  readonly code = 'plan_limit' as const;
  constructor(
    message: string,
    public readonly details: PlanLimitDetails,
  ) {
    super(message);
    this.name = 'PlanLimitError';
  }
}

export interface Entitlement {
  planCode: string;
  planName: string;
  limits: PlanLimits;
}

export async function loadEntitlement(tx: Transaction): Promise<Entitlement> {
  const [row] = await tx
    .select({
      planCode: entitlements.planCode,
      overrides: entitlements.overrides,
      planName: plans.name,
      planLimits: plans.limits,
    })
    .from(entitlements)
    .innerJoin(plans, eq(plans.code, entitlements.planCode));
  // No entitlement means no workspace yet; the most restrictive limits apply.
  if (!row) return { planCode: 'none', planName: 'No', limits: resolveLimits(undefined) };
  return {
    planCode: row.planCode,
    planName: row.planName,
    limits: resolveLimits(row.planLimits, row.overrides),
  };
}

export type PlanUsage = Record<CountLimit, number>;

export async function loadUsage(tx: Transaction): Promise<PlanUsage> {
  const [s] = await tx
    .select({
      saved: sql<number>`count(*)::int`,
      active: sql<number>`count(*) filter (where ${strategies.status} = 'actively_executing')::int`,
    })
    .from(strategies)
    .where(isNull(strategies.deletedAt));
  const [b] = await tx
    .select({
      running: sql<number>`count(*) filter (where ${backtestRuns.status} in ('queued', 'running'))::int`,
      today: sql<number>`count(*) filter (where ${backtestRuns.createdAt} > now() - interval '1 day')::int`,
    })
    .from(backtestRuns);
  const [a] = await tx
    .select({ active: sql<number>`count(*)::int` })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.isActive, true));
  return {
    savedStrategies: s?.saved ?? 0,
    activeStrategies: s?.active ?? 0,
    backtestRunsPerDay: b?.today ?? 0,
    concurrentBacktests: b?.running ?? 0,
    connectedAccounts: a?.active ?? 0,
  };
}

const UPGRADE = 'See Settings › Subscription and billing to upgrade.';

const COUNT_MESSAGES: Record<CountLimit, (plan: string, n: number) => string> = {
  savedStrategies: (plan, n) =>
    `The ${plan} plan keeps up to ${n} ${n === 1 ? 'strategy' : 'strategies'}. Delete one, or upgrade. ${UPGRADE}`,
  activeStrategies: (plan, n) =>
    n === 0
      ? `The ${plan} plan can't run strategies. ${UPGRADE}`
      : `The ${plan} plan runs ${n} ${n === 1 ? 'strategy' : 'strategies'} at a time. Stop one first, or upgrade. ${UPGRADE}`,
  backtestRunsPerDay: (plan, n) =>
    `The ${plan} plan allows ${n} back tests a day. Try again tomorrow, or upgrade. ${UPGRADE}`,
  concurrentBacktests: (_plan, n) =>
    `You can run ${n} ${n === 1 ? 'back test' : 'back tests'} at a time. Wait for one to finish or cancel it.`,
  connectedAccounts: (plan, n) =>
    `The ${plan} plan allows ${n} active trading ${n === 1 ? 'account' : 'accounts'}. Turn one off first, or upgrade. ${UPGRADE}`,
};

const FEATURE_MESSAGES: Record<FeatureLimit, (plan: string) => string> = {
  paperIntegrations: (plan) =>
    `The ${plan} plan trades on the built-in paper account only. Connecting Alpaca or another broker needs a plan that includes it. ${UPGRADE}`,
  liveData: (plan) => `The ${plan} plan doesn't include market data from a provider. ${UPGRADE}`,
  realIntegrations: () => 'Real-money trading is not available yet.',
};

/**
 * Limits a platform admin (ADR 0037) is exempt from, so the person testing and
 * reviewing the product never has to delete or stop work to make room: the
 * saved-strategy count (N249) and how many strategies run at once (N250), on
 * Start and on Resume (ADR 0022), and active trading accounts (N707, ADR 0196),
 * in the app and in the worker's account discovery (N712).
 * Every feature gate and the paper risk limits still apply to admins as to
 * anyone on their plan.
 */
const ADMIN_EXEMPT: ReadonlySet<CountLimit> = new Set<CountLimit>([
  'savedStrategies',
  'activeStrategies',
  'connectedAccounts',
]);

/**
 * Limits a platform admin gets a larger allowance of instead of an exemption
 * (N621, ADR 0022): a research day of refinement runs and yearly matrices
 * passes the Pro plan's 100 back tests a day, so admins may start up to 1,000.
 * The higher of this and the plan's own allowance applies; everyone else
 * keeps their plan's. Admins may also have 25 back tests queued or running at
 * once (N707, ADR 0196), so a batch can be queued; the worker still runs them
 * one at a time.
 */
export const ADMIN_ALLOWANCES: Readonly<Partial<Record<CountLimit, number>>> = {
  backtestRunsPerDay: 1_000,
  concurrentBacktests: 25,
};

export interface PersonEntitlement extends Entitlement {
  /** Limits raised for this person by an admin allowance; the plan's own figure stays in `plans`. */
  adminAllowances: CountLimit[];
  /** Limits this person, a platform admin, has no cap on at all (`ADMIN_EXEMPT`, N623). */
  adminExempt: CountLimit[];
}

/**
 * The entitlement of the signed-in person, with a platform admin's raised
 * allowances applied. The worker's login holds tm_app and may call
 * `is_platform_admin()` too (N712); worker code that needs only the plan
 * keeps `loadEntitlement`.
 */
export async function loadPersonEntitlement(tx: Transaction): Promise<PersonEntitlement> {
  const entitlement = await loadEntitlement(tx);
  const raised = Object.entries(ADMIN_ALLOWANCES) as [CountLimit, number][];
  if (!(await isPlatformAdmin(tx))) {
    return { ...entitlement, adminAllowances: [], adminExempt: [] };
  }
  const limits = { ...entitlement.limits };
  const adminAllowances: CountLimit[] = [];
  for (const [key, n] of raised) {
    if (n > limits[key]) {
      limits[key] = n;
      adminAllowances.push(key);
    }
  }
  return { ...entitlement, limits, adminAllowances, adminExempt: [...ADMIN_EXEMPT] };
}

const ADMIN_MESSAGES: Partial<Record<CountLimit, (n: number) => string>> = {
  backtestRunsPerDay: (n) =>
    `Admins can run ${n.toLocaleString('en-US')} back tests a day. Try again tomorrow.`,
  concurrentBacktests: (n) =>
    `Admins can have ${n.toLocaleString('en-US')} back tests waiting or running at once. Wait for one to finish.`,
};

/**
 * Throws unless the user can add `adding` more of `limit`. Takes a per-user
 * lock first, so two requests at once can't both squeeze past the limit.
 * `tx` runs as `userId` (withTenant), which is who the admin check looks at.
 */
export async function assertWithinLimit(
  tx: Transaction,
  userId: string,
  limit: CountLimit,
  adding = 1,
): Promise<void> {
  if (ADMIN_EXEMPT.has(limit) && (await isPlatformAdmin(tx))) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('plan-limit:' || ${userId}))`);
  const { planCode, planName, limits, adminAllowances } =
    ADMIN_ALLOWANCES[limit] !== undefined
      ? await loadPersonEntitlement(tx)
      : { ...(await loadEntitlement(tx)), adminAllowances: [] as CountLimit[] };
  const used = (await loadUsage(tx))[limit];
  const allowed = limits[limit];
  if (used + adding > allowed) {
    const adminMessage = adminAllowances.includes(limit) ? ADMIN_MESSAGES[limit] : undefined;
    throw new PlanLimitError(
      adminMessage ? adminMessage(allowed) : COUNT_MESSAGES[limit](planName, allowed),
      { limit, planCode, planName, allowed, used },
    );
  }
}

export async function assertFeature(tx: Transaction, feature: FeatureLimit): Promise<void> {
  const { planCode, planName, limits } = await loadEntitlement(tx);
  if (!limits[feature]) {
    throw new PlanLimitError(FEATURE_MESSAGES[feature](planName), {
      limit: feature,
      planCode,
      planName,
      allowed: false,
    });
  }
}

/** Whether one more of `limit` fits, without throwing; for work the worker does on its own. */
export async function hasRoomFor(tx: Transaction, limit: CountLimit): Promise<boolean> {
  // The worker's login holds tm_app, so it can ask too (N712): an account the
  // worker discovers for an admin's workspace is turned on past the plan's cap.
  if (ADMIN_EXEMPT.has(limit) && (await isPlatformAdmin(tx))) return true;
  const { limits } = await loadEntitlement(tx);
  return (await loadUsage(tx))[limit] < limits[limit];
}

export interface PlanSummary {
  code: string;
  name: string;
  description: string;
  priceMinor: number;
  currency: string;
  interval: string;
  limits: PlanLimits;
  isDefault: boolean;
}

/** The plans people can choose, cheapest first. */
export async function listOfferedPlans(tx: Transaction): Promise<PlanSummary[]> {
  const rows = await tx
    .select()
    .from(plans)
    .where(eq(plans.offered, true))
    .orderBy(asc(plans.sortOrder), asc(plans.priceMinor));
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    priceMinor: r.priceMinor,
    currency: r.currency,
    interval: r.interval,
    limits: resolveLimits(r.limits),
    isDefault: r.isDefault,
  }));
}

/** The plan a new workspace starts on: `requested` if it exists, else the catalog's default. */
export async function startingPlanCode(
  tx: Transaction,
  requested?: string | undefined,
): Promise<string> {
  if (requested) {
    const [row] = await tx
      .select({ code: plans.code })
      .from(plans)
      .where(eq(plans.code, requested));
    if (row) return row.code;
  }
  const [row] = await tx.select({ code: plans.code }).from(plans).where(eq(plans.isDefault, true));
  if (!row) throw new Error('The plan catalog has no default plan');
  return row.code;
}

// ---------------------------------------------------------------------------
// Running strategies and the plan (ADR 0024)

interface RunningStrategy {
  runtimeId: string;
  strategyId: string;
  strategyName: string;
  /** The run's own account (N308): the one account its orders go to. */
  accounts: string[];
}

async function runningStrategies(
  tx: Transaction,
  where: 'running' | { runtimeId: string },
): Promise<RunningStrategy[]> {
  const rows = await tx
    .select({
      runtimeId: strategyRuntimes.id,
      strategyId: strategyRuntimes.strategyId,
      strategyName: strategyLabelSql,
      accountId: strategyRuntimes.accountId,
    })
    .from(strategyRuntimes)
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(
      where === 'running'
        ? eq(strategyRuntimes.status, 'running')
        : eq(strategyRuntimes.id, where.runtimeId),
    )
    .orderBy(asc(strategyRuntimes.startedAt), asc(strategyRuntimes.id));
  return rows.map((r) => ({
    runtimeId: r.runtimeId,
    strategyId: r.strategyId,
    strategyName: r.strategyName ?? '',
    accounts: r.accountId ? [r.accountId] : [],
  }));
}

/** Accounts on a broker other than the built-in paper one. */
async function outsideAccounts(tx: Transaction): Promise<Set<string>> {
  const rows = await tx
    .select({ id: tradingAccounts.id })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(ne(brokerConnections.provider, 'demo'));
  return new Set(rows.map((r) => r.id));
}

export interface PausedForPlan {
  runtimeId: string;
  strategyName: string;
}

/**
 * Pauses running strategies the plan no longer covers: those trading through
 * a broker it doesn't include, then the most recently started beyond its
 * limit. Nothing is stopped or deleted, and nothing restarts by itself.
 */
export async function pauseStrategiesOverPlan(
  tx: Transaction,
  userId: string,
  context: Record<string, unknown>,
): Promise<PausedForPlan[]> {
  const { planName, planCode, limits } = await loadEntitlement(tx);
  const running = await runningStrategies(tx, 'running');
  const outside = limits.paperIntegrations ? new Set<string>() : await outsideAccounts(tx);
  const pause: (RunningStrategy & { reason: string })[] = [];
  const keep: RunningStrategy[] = [];
  for (const r of running) {
    if (r.accounts.some((a) => outside.has(a))) {
      pause.push({
        ...r,
        reason: `The ${planName} plan doesn't include the broker this strategy trades through.`,
      });
    } else keep.push(r);
  }
  // The plan counts strategies: one strategy running on several accounts is one (N308).
  const order = [...new Set(keep.map((r) => r.strategyId))];
  const beyond = new Set(order.slice(Math.max(limits.activeStrategies, 0)));
  for (const r of keep.filter((k) => beyond.has(k.strategyId))) {
    pause.push({
      ...r,
      reason: `The ${planName} plan runs ${limits.activeStrategies} ${limits.activeStrategies === 1 ? 'strategy' : 'strategies'} at a time.`,
    });
  }
  for (const r of pause) {
    await tx
      .update(strategyRuntimes)
      .set({ status: 'paused', pauseReason: r.reason })
      .where(and(eq(strategyRuntimes.id, r.runtimeId), eq(strategyRuntimes.status, 'running')));
    await recordAudit(tx, {
      userId,
      actorType: 'system',
      action: 'runtime.paused',
      resourceType: 'strategy_runtime',
      resourceId: r.runtimeId,
      context: { ...context, cause: 'plan_limit', plan: planCode },
    });
  }
  return pause.map((r) => ({ runtimeId: r.runtimeId, strategyName: r.strategyName }));
}

/** Throws unless resuming this paused strategy fits the plan. */
export async function assertCanResume(tx: Transaction, runtimeId: string): Promise<void> {
  const { planCode, planName, limits } = await loadEntitlement(tx);
  const [target] = await runningStrategies(tx, { runtimeId });
  if (!target) return;
  if (!limits.paperIntegrations) {
    const outside = await outsideAccounts(tx);
    if (target.accounts.some((a) => outside.has(a))) {
      throw new PlanLimitError(FEATURE_MESSAGES.paperIntegrations(planName), {
        limit: 'paperIntegrations',
        planCode,
        planName,
        allowed: false,
      });
    }
  }
  if (ADMIN_EXEMPT.has('activeStrategies') && (await isPlatformAdmin(tx))) return;
  const running = await runningStrategies(tx, 'running');
  // Another run of a strategy that already runs adds no strategy to the count (N308).
  if (running.some((r) => r.strategyId === target.strategyId)) return;
  const used = new Set(running.map((r) => r.strategyId)).size;
  if (used >= limits.activeStrategies) {
    throw new PlanLimitError(COUNT_MESSAGES.activeStrategies(planName, limits.activeStrategies), {
      limit: 'activeStrategies',
      planCode,
      planName,
      allowed: limits.activeStrategies,
      used,
    });
  }
}
