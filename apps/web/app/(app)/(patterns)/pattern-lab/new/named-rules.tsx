'use client';

import {
  LAB_MAX_CONDITIONS,
  LAB_MAX_NAMED_RULES,
  LAB_TENTHS,
  labColumns,
  labHourlyColumns,
  labIntradayColumns,
  type LabCondition,
  type LabPeriod,
} from '@tm/domain';
import { Button, SelectField } from '@tm/ui';
import { useState } from 'react';

const DAY_COLUMNS = labColumns();
const HOUR_COLUMNS = labHourlyColumns();
const FIVE_COLUMNS = labIntradayColumns('5m');
const MINUTE_COLUMNS = labIntradayColumns('1m');
const PERIOD_COLUMNS = {
  day: DAY_COLUMNS,
  '1h': HOUR_COLUMNS,
  '5m': FIVE_COLUMNS,
  '1m': MINUTE_COLUMNS,
};
const PERIOD_BAR = { day: 'session', '1h': 'hour', '5m': '5-minute bar', '1m': 'minute' };
const FIRST: LabCondition = { column: 'ret[n=1]', side: 'ge', q: 0.9 };
/** "Top 10%" is ge 0.9; "bottom 10%" is le 0.1. */
const share = (c: LabCondition) => Math.round((c.side === 'ge' ? 1 - c.q : c.q) * 10) / 10;
const qOf = (side: LabCondition['side'], s: number) =>
  Math.round((side === 'ge' ? 1 - s : s) * 10) / 10;

/**
 * The rules a "Test rules I name" run tests (N899): up to ten, each of up to three conditions
 * on the library's features. Each threshold is the feature's tenth on the fold's training rows.
 */
export function NamedRules({
  error,
  period = 'day',
}: {
  error?: string | undefined;
  /** Hourly and 5-minute runs name their own columns (N913, N915). */
  period?: LabPeriod;
}) {
  const COLUMNS = PERIOD_COLUMNS[period];
  const [rules, setRules] = useState<LabCondition[][]>([[FIRST]]);
  const set = (r: number, c: number, next: Partial<LabCondition>) =>
    setRules((all) =>
      all.map((rule, i) =>
        i === r ? rule.map((cond, j) => (j === c ? { ...cond, ...next } : cond)) : rule,
      ),
    );
  return (
    <div className="space-y-4" data-testid="lab-named-rules">
      <input type="hidden" name="namedRules" value={JSON.stringify(rules)} />
      <p className="text-sm text-ink-muted">
        Each rule is tested in every year, with its cut points worked out from the years before. A
        stock that meets every condition of a rule is bought at the next {PERIOD_BAR[period]}
        &rsquo;s open.
      </p>
      {error && <p className="text-xs font-medium text-danger">{error}</p>}
      {rules.map((rule, r) => (
        <div key={r} className="space-y-2 rounded-md border border-line p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold">Rule {r + 1}</span>
            {rules.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => setRules((all) => all.filter((_, i) => i !== r))}
              >
                Remove rule
              </Button>
            )}
          </div>
          {rule.map((c, j) => (
            <div key={j} className="grid gap-2 sm:grid-cols-[1fr_8rem_7rem_auto] sm:items-end">
              <SelectField
                label="Feature"
                name={`rule${r}-${j}-column`}
                value={c.column}
                onChange={(e) => set(r, j, { column: e.target.value })}
              >
                {COLUMNS.map((col) => (
                  <option key={col.key} value={col.key}>
                    {col.label}
                  </option>
                ))}
              </SelectField>
              <SelectField
                label="In the"
                name={`rule${r}-${j}-side`}
                value={c.side}
                onChange={(e) => {
                  const side = e.target.value as LabCondition['side'];
                  set(r, j, { side, q: qOf(side, share(c)) });
                }}
              >
                <option value="ge">top</option>
                <option value="le">bottom</option>
              </SelectField>
              <SelectField
                label="Share"
                name={`rule${r}-${j}-share`}
                value={String(share(c))}
                onChange={(e) => set(r, j, { q: qOf(c.side, Number(e.target.value)) })}
              >
                {LAB_TENTHS.map((t) => (
                  <option key={t} value={String(t)}>
                    {Math.round(t * 100)}%
                  </option>
                ))}
              </SelectField>
              {rule.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() =>
                    setRules((all) =>
                      all.map((x, i) => (i === r ? x.filter((_, k) => k !== j) : x)),
                    )
                  }
                >
                  Remove
                </Button>
              )}
            </div>
          ))}
          {rule.length < LAB_MAX_CONDITIONS && (
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                setRules((all) =>
                  all.map((x, i) =>
                    i === r
                      ? [
                          ...x,
                          {
                            column:
                              COLUMNS.find((col) => !x.some((y) => y.column === col.key))?.key ??
                              FIRST.column,
                            side: 'ge',
                            q: 0.9,
                          },
                        ]
                      : x,
                  ),
                )
              }
            >
              Add a condition
            </Button>
          )}
        </div>
      ))}
      {rules.length < LAB_MAX_NAMED_RULES && (
        <Button
          type="button"
          variant="secondary"
          onClick={() => setRules((all) => [...all, [FIRST]])}
        >
          Add a rule
        </Button>
      )}
    </div>
  );
}
