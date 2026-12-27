'use client';

import {
  LAB_DEFAULT_OBJECTIVE,
  LAB_PERIODS,
  LAB_PERIOD_WORDS,
  LAB_RUNNING_PERIODS,
  LAB_SOURCE_WORDS,
  type LabSourceKind,
  LAB_SEARCH_FIRST_DAY,
  LAB_SEARCH_LAST_DAY,
  labDay,
} from '@tm/domain';
import { Alert, Button, SelectField, TextField } from '@tm/ui';
import { useActionState, useState } from 'react';
import { requestRunAction, type RequestRunState } from '../actions';
import { NamedRules } from './named-rules';

const d = LAB_DEFAULT_OBJECTIVE;
const tb = d.win.kind === 'triple_barrier' ? d.win : undefined;

/**
 * The one form a discovery run needs (U3, N744): the objective in plain
 * language and the search period. Nothing else: the machine picks the
 * factors, parameters and thresholds itself.
 */
export function RunForm({
  lockboxLine,
  blocked,
}: {
  lockboxLine: string;
  /** Why Discover is off (the ML host is offline, U6), or null. */
  blocked: string | null;
}) {
  const [state, action, pending] = useActionState<RequestRunState, FormData>(requestRunAction, {});
  const [kind, setKind] = useState<'triple_barrier' | 'forward_return'>('triple_barrier');
  const [source, setSource] = useState<LabSourceKind>('search');
  const f = state.fields ?? {};
  return (
    <form action={action} className="space-y-6" data-testid="lab-run-form">
      {blocked && <Alert tone="warn">{blocked}</Alert>}
      {state.error && <Alert tone="danger">{state.error}</Alert>}
      <fieldset className="space-y-3">
        <legend className="section-title">Type of run</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            label="Type"
            name="sourceKind"
            value={source}
            onChange={(e) => setSource(e.target.value as LabSourceKind)}
            error={f.source}
          >
            {(Object.keys(LAB_SOURCE_WORDS) as LabSourceKind[]).map((k) => (
              <option key={k} value={k}>
                {LAB_SOURCE_WORDS[k]}
              </option>
            ))}
          </SelectField>
          <SelectField label="Bar" name="period" defaultValue="day" error={f.period}>
            {LAB_PERIODS.map((p) => (
              <option key={p} value={p} disabled={!LAB_RUNNING_PERIODS.includes(p)}>
                {LAB_PERIOD_WORDS[p]}
                {LAB_RUNNING_PERIODS.includes(p) ? '' : ' (not available yet)'}
              </option>
            ))}
          </SelectField>
        </div>
        {source === 'named' && <NamedRules error={f.rules} />}
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="section-title">What counts as a win</legend>
        <SelectField label="Stocks" name="universe" defaultValue="sp500" disabled>
          <option value="sp500">
            S&amp;P 500, as it was on each day (former members included)
          </option>
        </SelectField>
        <SelectField
          label="Win"
          name="winKind"
          value={kind}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="triple_barrier">
            Gains the target before it hits the stop, within a time limit
          </option>
          <option value="forward_return">The return over a fixed number of sessions</option>
        </SelectField>
        <div className="grid gap-3 sm:grid-cols-3">
          {kind === 'triple_barrier' && (
            <>
              <TextField
                label="Target, % up"
                name="targetPct"
                type="number"
                step="0.5"
                min="0.5"
                max="50"
                defaultValue={tb?.targetPct}
                error={f.targetPct}
              />
              <TextField
                label="Stop, % down"
                name="stopPct"
                type="number"
                step="0.5"
                min="0.5"
                max="50"
                defaultValue={tb?.stopPct}
                error={f.stopPct}
              />
            </>
          )}
          <TextField
            label={kind === 'triple_barrier' ? 'Time limit, sessions' : 'Holding, sessions'}
            name="sessions"
            type="number"
            step="1"
            min="1"
            max="60"
            defaultValue={d.win.sessions}
            error={f.sessions}
          />
        </div>
        <TextField
          label="Slippage each way, bps"
          name="slippageBps"
          type="number"
          step="1"
          min="0"
          max="100"
          defaultValue={d.costs.slippageBps}
          error={f.slippageBps}
          hint="5 bps is what the app's back tests use. Buys fill at the next session's open after the signal; long only."
        />
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="section-title">Search period</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="From"
            name="searchFrom"
            type="date"
            min={LAB_SEARCH_FIRST_DAY}
            max={LAB_SEARCH_LAST_DAY}
            defaultValue={d.searchFrom}
            error={f.searchFrom}
          />
          <TextField
            label="To"
            name="searchTo"
            type="date"
            min={LAB_SEARCH_FIRST_DAY}
            max={LAB_SEARCH_LAST_DAY}
            defaultValue={d.searchTo}
            error={f.searchTo}
            hint={`No later than ${labDay(LAB_SEARCH_LAST_DAY)}.`}
          />
        </div>
        <p className="text-sm text-ink-muted" data-testid="lab-lockbox-line">
          {lockboxLine}
        </p>
      </fieldset>
      <Button type="submit" variant="primary" disabled={pending || !!blocked}>
        Discover
      </Button>
    </form>
  );
}
