import type { BarActuals, BarRule, Comparator, PassBar, ScopeActuals } from './schema';

/** Inclusive comparisons forgive this much float noise, as the study code does. */
export const STUDY_EPS = 1e-12;

export type ConditionState = 'met' | 'not_met' | 'not_computed';

export interface ConditionResult {
  id: string;
  /** The number compared with the bound: the actual, or the ratio. Null when not computed. */
  value: number | null;
  state: ConditionState;
}

export interface ScopeResult {
  scope: string;
  conditions: ConditionResult[];
  met: boolean;
}

export interface BarResult {
  scopes: ScopeResult[];
  /** Bar met only when the combination is met on computed values; a missing actual never helps. */
  verdict: 'met' | 'not_met';
}

export function compare(value: number, op: Comparator, bound: number): boolean {
  switch (op) {
    case '>=':
      return value >= bound - STUDY_EPS;
    case '>':
      return value > bound;
    case '<=':
      return value <= bound + STUDY_EPS;
    case '<':
      return value < bound;
  }
}

const get = (a: ScopeActuals | undefined, key: string): number | null => {
  const v = a?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

export function evaluateRule(rule: BarRule, actuals: ScopeActuals | undefined): ConditionResult {
  if (rule.type === 'threshold') {
    const v = get(actuals, rule.actual);
    if (v === null) return { id: rule.id, value: null, state: 'not_computed' };
    return { id: rule.id, value: v, state: compare(v, rule.op, rule.bound) ? 'met' : 'not_met' };
  }
  if (rule.type === 'direction') {
    const v = get(actuals, rule.actual);
    if (v === null) return { id: rule.id, value: null, state: 'not_computed' };
    return { id: rule.id, value: v, state: v > 0 ? 'met' : 'not_met' };
  }
  const n = get(actuals, rule.numerator);
  const d = get(actuals, rule.denominator);
  if (n === null || d === null || !(d > 0))
    return { id: rule.id, value: null, state: 'not_computed' };
  const v = n / d;
  return { id: rule.id, value: v, state: compare(v, rule.op, rule.bound) ? 'met' : 'not_met' };
}

const combine = (how: 'all' | 'any', xs: boolean[]) =>
  how === 'all' ? xs.every(Boolean) : xs.some(Boolean);

/** §6.2: the verdict, computed from the stored rules and unrounded actuals only. */
export function evaluateBar(bar: PassBar, actuals: BarActuals): BarResult {
  const scopes = bar.scopes.map((s) => {
    const conditions = bar.conditions.map((c) => evaluateRule(c, actuals[s.id]));
    return {
      scope: s.id,
      conditions,
      met: combine(
        bar.within,
        conditions.map((c) => c.state === 'met'),
      ),
    };
  });
  return {
    scopes,
    verdict: combine(
      bar.across,
      scopes.map((s) => s.met),
    )
      ? 'met'
      : 'not_met',
  };
}

/** Plain words for a rule's bar, e.g. "≥ 0.10%" or "> 0". */
export function ruleBarText(rule: BarRule): string {
  const op = (o: Comparator) => ({ '>=': '≥', '>': '>', '<=': '≤', '<': '<' })[o];
  if (rule.type === 'direction') return '> 0';
  if (rule.type === 'ratio') return `${op(rule.op)} ${formatStudyNumber(rule.bound, 'ratio')}`;
  // A whole-number t bound reads as registered: t ≥ 2, not 2.00.
  if (rule.unit === 't' && Number.isInteger(rule.bound)) return `${op(rule.op)} ${rule.bound}`;
  return `${op(rule.op)} ${formatStudyNumber(rule.bound, rule.unit)}`;
}

/** Display rounding only; the stored number is never rounded and never feeds a verdict. */
export function formatStudyNumber(
  v: number | null,
  unit: 'pct' | 'ratio' | 't' | 'count' | 'number',
  places?: number,
): string {
  if (v === null) return '—';
  if (unit === 'pct') {
    const p = places ?? Math.max(2, decimalsFor(v * 100));
    return `${(v * 100).toFixed(p)}%`;
  }
  if (unit === 'count') return Math.round(v).toLocaleString('en-US');
  if (unit === 't') return v.toFixed(places ?? 2);
  if (unit === 'ratio') return v.toFixed(places ?? 2);
  return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(places ?? 3);
}

/** Enough decimals to show a stored percentage as printed (0.182% not 0.18%), capped at 3. */
function decimalsFor(x: number): number {
  for (let p = 0; p <= 3; p += 1) {
    if (Math.abs(Number(x.toFixed(p)) - x) < 1e-9) return p;
  }
  return 3;
}

/** Deep equality for the lock check: the bar as uploaded against the bar as locked. */
export function sameJson(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}
