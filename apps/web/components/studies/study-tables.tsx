import {
  evaluateBar,
  formatStudyNumber,
  ruleBarText,
  type BarActuals,
  type BarRule,
  type ConditionResult,
  type PassBar,
  type StudyTable,
  type StudyUnit,
} from '@tm/domain';
import { Table, Td, TdNumeric, Th } from '@tm/ui';

const unitOf = (bar: PassBar, key: string): StudyUnit => {
  const declared = bar.units?.[key];
  if (declared) return declared;
  const rule = bar.conditions.find((c) => c.type === 'threshold' && c.actual === key);
  return rule?.type === 'threshold' ? rule.unit : 'number';
};

function actualText(
  bar: PassBar,
  rule: BarRule,
  c: ConditionResult,
  actuals: BarActuals[string] | undefined,
) {
  if (c.value === null) return 'Not computed';
  if (rule.type === 'ratio') {
    const n = actuals?.[rule.numerator] ?? null;
    const d = actuals?.[rule.denominator] ?? null;
    return `${formatStudyNumber(c.value, 'ratio')} (${formatStudyNumber(n, unitOf(bar, rule.numerator))} ÷ ${formatStudyNumber(d, unitOf(bar, rule.denominator))})`;
  }
  const unit = unitOf(bar, rule.actual);
  if (rule.type === 'direction')
    return `${c.value > 0 ? 'Positive' : c.value < 0 ? 'Negative' : 'Zero'} (${formatStudyNumber(c.value, unit)})`;
  return formatStudyNumber(c.value, unit);
}

const STATE_WORDS = { met: 'Met', not_met: 'Not met', not_computed: 'Not met (not computed)' };

/**
 * The headline table (brief v0.2 §3.6): one row per bar condition, per scope:
 * Condition | Bar | Actual | Met / Not met. Every Met / Not met here is the
 * page's own recomputation. At phone width each row stacks, so nothing
 * scrolls sideways.
 */
export function BarTable({
  bar,
  actuals,
  title,
}: {
  bar: PassBar;
  /** The stored, unrounded actuals; the verdict is computed here from them. */
  actuals: BarActuals;
  title?: string;
}) {
  const r = evaluateBar(bar, actuals);
  return (
    <div className="space-y-3" data-testid="bar-table">
      {title && (
        <p className="text-sm font-medium">
          {title}:{' '}
          <span className="font-semibold">{r.verdict === 'met' ? 'Bar met' : 'Bar not met'}</span>
        </p>
      )}
      {r.scopes.map((s) => {
        const scope = bar.scopes.find((x) => x.id === s.scope);
        return (
          <div key={s.scope} className="rounded-md border border-line">
            <p className="border-b border-line bg-surface-2 px-3 py-2 text-xs font-semibold tracking-wide text-ink-muted uppercase">
              {scope?.label ?? s.scope} · {s.met ? 'all met' : 'not met'}
            </p>
            <div
              role="table"
              aria-label={`${title ?? 'Pass bar'}, ${scope?.label ?? s.scope}`}
              className="text-sm"
            >
              <div
                role="row"
                className="hidden gap-3 border-b border-line px-3 py-1 text-xs text-ink-muted sm:grid sm:grid-cols-[2fr_1fr_1.4fr_auto]"
              >
                <span role="columnheader">Condition</span>
                <span role="columnheader">Bar</span>
                <span role="columnheader">Actual</span>
                <span role="columnheader">Met / Not met</span>
              </div>
              {s.conditions.map((c) => {
                const rule = bar.conditions.find((x) => x.id === c.id);
                if (!rule) return null;
                return (
                  <div
                    role="row"
                    key={c.id}
                    className="grid gap-1 border-b border-line px-3 py-2 last:border-b-0 sm:grid-cols-[2fr_1fr_1.4fr_auto] sm:gap-3"
                  >
                    <span role="cell" className="text-content">
                      {rule.label.split(':')[0]}
                    </span>
                    <span role="cell" className="text-content">
                      <span className="text-xs text-ink-muted sm:hidden">Bar </span>
                      {ruleBarText(rule)}
                    </span>
                    <span role="cell" className="text-content tabular-nums">
                      <span className="text-xs text-ink-muted sm:hidden">Actual </span>
                      {actualText(bar, rule, c, actuals[s.scope])}
                    </span>
                    <span
                      role="cell"
                      className={
                        c.state === 'met'
                          ? 'font-semibold text-content'
                          : 'font-semibold text-ink-muted'
                      }
                    >
                      {STATE_WORDS[c.state]}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      {!title && (
        <p className="text-sm font-semibold">
          Verdict: {r.verdict === 'met' ? 'Completed — Bar met' : 'Completed — Bar not met'}
        </p>
      )}
    </div>
  );
}

const cell = (v: string | number | null, unit: StudyTable['columns'][number]) => {
  if (unit.unit === 'text' || typeof v === 'string') return v ?? '—';
  return formatStudyNumber(v, unit.unit, unit.places);
};

/** A supporting table (§3.6), labelled primary or secondary as registered. */
export function StudyDataTable({ table }: { table: StudyTable }) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">
        {table.title} <span className="text-xs font-normal text-ink-muted">({table.role})</span>
      </h3>
      {table.note && <p className="text-xs text-ink-muted">{table.note}</p>}
      <Table label={table.title}>
        <thead>
          <tr>
            {table.columns.map((c, i) => (
              <Th key={i} numeric={c.unit !== 'text'} sortable={false}>
                {c.label}
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, i) => (
            <tr key={i}>
              {table.columns.map((c, j) =>
                c.unit === 'text' ? (
                  <Td key={j}>{cell(row[j] ?? null, c)}</Td>
                ) : (
                  <TdNumeric key={j}>{cell(row[j] ?? null, c)}</TdNumeric>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
