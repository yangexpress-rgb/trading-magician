import {
  COUNT_LIMITS,
  FEATURE_LIMITS,
  LIMIT_LABELS,
  type CountLimit,
  type PlanLimits,
} from '@tm/domain';

/** Words for Settings › Subscription and billing (ADR 0022). */

export function formatPrice(priceMinor: number, currency: string, interval: string): string {
  if (priceMinor === 0) return 'Free';
  const amount = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: priceMinor % 100 === 0 ? 0 : 2,
  }).format(priceMinor / 100);
  return `${amount} a ${interval}`;
}

/** Limits a user can see on the page; real-money trading stays out until Phase 7. */
const SHOWN_FEATURES = FEATURE_LIMITS.filter((f) => f !== 'realIntegrations');

export interface UsageRow {
  key: CountLimit;
  label: string;
  used: number;
  allowed: number;
  /** At or past the limit, as after a downgrade. */
  full: boolean;
  /** Raised above the plan by a platform admin's allowance (N621). */
  admin: boolean;
  /** A platform admin has no cap on this limit (N623): shown as "No limit (admin)", never full. */
  exempt: boolean;
  /** What the Allowed column shows. */
  allowedText: string;
}

export interface AdminLimits {
  /** Limits raised by an admin allowance (N621). */
  allowances?: readonly CountLimit[];
  /** Limits an admin has no cap on (N623). */
  exempt?: readonly CountLimit[];
}

export function usageRows(
  limits: PlanLimits,
  usage: Record<CountLimit, number>,
  admin: AdminLimits = {},
): UsageRow[] {
  const raised = admin.allowances ?? [];
  const exempt = admin.exempt ?? [];
  // N785 (spec Dec 18 P2-6): back tests at a time (waiting or running) show too.
  return COUNT_LIMITS.map((key) => ({
    key,
    label: LIMIT_LABELS[key],
    used: usage[key],
    allowed: limits[key],
    full: !exempt.includes(key) && usage[key] >= limits[key],
    admin: raised.includes(key),
    exempt: exempt.includes(key),
    allowedText: exempt.includes(key) ? 'No limit (admin)' : limits[key].toLocaleString('en-US'),
  }));
}

export function limitValue(limits: PlanLimits, key: keyof PlanLimits): string {
  const v = limits[key];
  if (typeof v === 'boolean') return v ? 'Included' : 'Not included';
  return v.toLocaleString('en-US');
}

/** Rows of the plan comparison, in the order they are shown. */
export const COMPARED_LIMITS: (keyof PlanLimits)[] = [...COUNT_LIMITS, ...SHOWN_FEATURES];

export interface SubscriptionNoteInput {
  planName: string;
  status: string | null;
  cancelAtPeriodEnd: boolean;
  /** Already formatted for the person. */
  periodEnd: string | null;
  /** Already formatted; when a failed payment stops keeping the plan. */
  graceEnd?: string | null;
  defaultPlanName: string;
}

/** One sentence on where the subscription stands, or null when there is nothing to say. */
export function subscriptionNote(s: SubscriptionNoteInput): { text: string; warn: boolean } | null {
  if (s.status === 'past_due') {
    return {
      text: s.graceEnd
        ? `Your last payment failed. Update your card in Manage billing by ${s.graceEnd} to keep your ${s.planName} plan; after that you move to ${s.defaultPlanName} and strategies over its limits pause.`
        : 'Your last payment failed. Update your card in Manage billing to keep your plan.',
      warn: true,
    };
  }
  if ((s.status === 'active' || s.status === 'trialing') && s.cancelAtPeriodEnd) {
    return {
      text: `Your ${s.planName} plan ends${s.periodEnd ? ` on ${s.periodEnd}` : ''}, and you move to ${s.defaultPlanName} then.`,
      warn: false,
    };
  }
  if (s.status === 'active' || s.status === 'trialing') {
    return {
      text: s.periodEnd
        ? `Your ${s.planName} plan renews on ${s.periodEnd}.`
        : `Your ${s.planName} plan is active.`,
      warn: false,
    };
  }
  return null;
}
