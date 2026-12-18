import {
  labDay,
  ML_SUMMARY_RULE_INFO,
  mlSummaryStale,
  pctText,
  regimeGates,
  regimeTiles,
  twoDecimals,
  type LabMlSummary,
  type RegimeTile,
  pctNumber,
} from '@tm/domain';
import { Badge, Card } from '@tm/ui';
import type { ReactNode } from 'react';
import { RuleSignalsTabs, type RuleTab } from './rule-signals-tabs';

/**
 * Pattern Lab's "what matters today" cards (UI spec v1 §2, §3; N791, ADR 0213): the market
 * regime and today's rule signals, from the daily summary the ML host sends. Read-only.
 */

function CardShell({
  id,
  title,
  asOf,
  today,
  children,
}: {
  id: string;
  title: string;
  asOf: string | null;
  today: string;
  children: ReactNode;
}) {
  const stale = asOf !== null && mlSummaryStale(asOf, today);
  return (
    <Card aria-labelledby={`${id}-heading`} className="space-y-3" data-testid={id}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={`${id}-heading`} className="section-title">
          {title}
        </h2>
        {asOf && <span className="text-sm text-ink-muted">as of the {labDay(asOf)} close</span>}
        {stale && (
          <Badge tone="warn" className="self-center">
            Stale
          </Badge>
        )}
      </div>
      {children}
    </Card>
  );
}

/** A 60-session line, no axes: the shape is the point. */
export function Sparkline({
  values,
  label,
}: {
  values: readonly (number | null)[];
  label: string;
}) {
  const pts = values
    .map((v, i) => [i, v] as const)
    .filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return null;
  const w = 120;
  const h = 28;
  const ys = pts.map((p) => p[1]);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const span = hi - lo || 1;
  const n = Math.max(1, values.length - 1);
  const d = pts
    .map(
      ([i, v], k) =>
        `${k ? 'L' : 'M'}${((i / n) * w).toFixed(1)},${(h - 2 - ((v - lo) / span) * (h - 4)).toFixed(1)}`,
    )
    .join(' ');
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      width={w}
      height={h}
      role="img"
      aria-label={`${label}, last ${values.length} sessions`}
      className="text-accent"
    >
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} />
    </svg>
  );
}

function tileValue(t: RegimeTile): string {
  if (t.value === null) return '—';
  if (t.unit === 'pct')
    return t.id === 'breadth'
      ? `${pctNumber(Math.round(t.value * 10_000) / 100)}%`
      : pctText(t.value);
  return twoDecimals(t.value);
}

function tileChange(t: RegimeTile): string | null {
  if (t.change === null) return null;
  if (t.unit === 'pct') {
    const pts = Math.round(t.change * 10_000) / 100;
    return `${pts > 0 ? '+' : pts < 0 ? '−' : ''}${twoDecimals(Math.abs(pts))} pts`;
  }
  const v = Math.round(t.change * 100) / 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${twoDecimals(Math.abs(v))}`;
}

export function RegimeCard({
  summary,
  today,
}: {
  summary: LabMlSummary | undefined;
  today: string;
}) {
  if (!summary)
    return (
      <CardShell id="lab-regime" title="Market regime" asOf={null} today={today}>
        <p className="text-sm text-ink-muted">
          Nothing yet. The ML host sends the market regime after its next pass over the store.
        </p>
      </CardShell>
    );
  const tiles = regimeTiles(summary.regime);
  const gates = regimeGates(summary.regime);
  return (
    <CardShell id="lab-regime" title="Market regime" asOf={summary.asOf} today={today}>
      <ul
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        data-testid="lab-regime-tiles"
      >
        {tiles.map((t) => {
          // A carried VIX repeats the day before: its change would read 0 and its ratio to the
          // 20-day average is stale too, so both are left out (the carried note says why).
          const carried = t.id === 'vix' && summary.vixCarried === true;
          const change = carried ? null : tileChange(t);
          const note = carried ? null : t.note;
          return (
            <li key={t.id} className="rounded-md border border-line p-3" data-tile={t.id}>
              <div className="text-xs text-ink-muted">{t.label}</div>
              <div className="flex items-baseline gap-2">
                <span className="text-xl font-semibold tabular-nums">{tileValue(t)}</span>
                {change && (
                  <span className="text-xs text-ink-muted tabular-nums" data-testid="tile-change">
                    {change} on the day
                  </span>
                )}
              </div>
              {note && (
                <div className="text-xs text-ink-muted" data-testid="tile-note">
                  {note}
                </div>
              )}
              {t.id === 'vix' && summary.vixCarried && (
                <div className="text-xs text-ink-muted">
                  Carried from the session before (the feed is a day late).
                </div>
              )}
              <Sparkline values={t.series} label={t.label} />
            </li>
          );
        })}
      </ul>
      <ul className="space-y-1 text-sm" data-testid="lab-regime-gates">
        {gates.map((g) => (
          <li key={g.id} data-gate={g.id} data-on={g.on === null ? 'unknown' : String(g.on)}>
            <Badge tone={g.on === null ? 'neutral' : g.on ? 'ok' : 'danger'}>
              {g.on === null ? 'Unknown' : g.on ? 'On' : 'Off'}
            </Badge>{' '}
            {g.label}
            {g.id === 's00181' && summary.vixCarried && (
              <span className="text-ink-muted"> (VIX from the session before)</span>
            )}
          </li>
        ))}
      </ul>
    </CardShell>
  );
}

export interface RuleLive {
  number: string;
  strategyId: string;
  running: boolean;
  exposure: number | null;
}

export function SignalsCard({
  summary,
  today,
  live,
}: {
  summary: LabMlSummary | undefined;
  today: string;
  live: Record<string, RuleLive | undefined>;
}) {
  if (!summary)
    return (
      <CardShell id="lab-signals" title="Today’s rule signals" asOf={null} today={today}>
        <p className="text-sm text-ink-muted">
          Nothing yet. The ML host sends each strategy rule&rsquo;s signals after its next pass over
          the store.
        </p>
      </CardShell>
    );
  const tabs: RuleTab[] = summary.rules.map((r) => {
    const info = ML_SUMMARY_RULE_INFO[r.rule];
    return { rule: r, info, live: live[info.strategy] ?? null, regime: summary.regime };
  });
  return (
    <CardShell id="lab-signals" title="Today’s rule signals" asOf={summary.asOf} today={today}>
      <RuleSignalsTabs tabs={tabs} />
    </CardShell>
  );
}
