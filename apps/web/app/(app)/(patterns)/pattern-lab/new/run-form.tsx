'use client';

import {
  LAB_DEFAULT_OBJECTIVE,
  LAB_DEFAULT_PRECURSOR_KEEP,
  LAB_DEFAULT_SPIKE,
  LAB_1M_DEFAULTS,
  LAB_1M_STOCKS,
  LAB_5M_DEFAULTS,
  LAB_HOURLY_DEFAULTS,
  LAB_MAX_PRECURSOR_KEEP,
  LAB_PERIODS,
  LAB_PERIOD_WORDS,
  LAB_RUNNING_PERIODS,
  LAB_SOURCE_WORDS,
  type LabSourceKind,
  LAB_SEARCH_FIRST_DAY,
  LAB_SEARCH_LAST_DAY,
  labDay,
  labWinBars,
  type LabPeriod,
} from '@tm/domain';
import { Alert, Button, SelectField, TextField } from '@tm/ui';
import { useActionState, useState } from 'react';
import { requestRunAction, type RequestRunState } from '../actions';
import type { InstrumentOption } from '@/components/strategy/editor-context';
import { EventBuilder } from './event-builder';
import { NamedRules } from './named-rules';

const d = LAB_DEFAULT_OBJECTIVE;
const tb = d.win.kind === 'triple_barrier' ? d.win : undefined;
const sp = LAB_DEFAULT_SPIKE;

/**
 * The one form a discovery run needs (U3, N744): the objective in plain
 * language and the search period. Nothing else: the machine picks the
 * factors, parameters and thresholds itself.
 */
export function RunForm({
  lockboxLine,
  blocked,
  eventInstruments = [],
}: {
  lockboxLine: string;
  /** Why Discover is off (the ML host is offline, U6), or null. */
  blocked: string | null;
  /** What the event builder offers (N968). */
  eventInstruments?: readonly InstrumentOption[];
}) {
  const [state, action, pending] = useActionState<RequestRunState, FormData>(requestRunAction, {});
  const [kind, setKind] = useState<'triple_barrier' | 'forward_return' | 'spike'>('triple_barrier');
  const [source, setSource] = useState<LabSourceKind>('search');
  const [period, setPeriod] = useState<LabPeriod>('day');
  const f = state.fields ?? {};
  // Hourly (N914) and 5-minute (N915) bars: holdings in bars of regular hours, with defaults of
  // about a day on hours and about an hour on 5 minutes.
  const hourly = period !== 'day';
  const unit = {
    day: 'sessions',
    '1h': 'hourly bars',
    '5m': '5-minute bars',
    '1m': '1-minute bars',
  }[period];
  const h =
    period === '1m' ? LAB_1M_DEFAULTS : period === '5m' ? LAB_5M_DEFAULTS : LAB_HOURLY_DEFAULTS;
  const target = hourly ? h.triple_barrier.targetPct : tb?.targetPct;
  const stop = hourly ? h.triple_barrier.stopPct : tb?.stopPct;
  const move = hourly ? h.spike.movePct : sp.movePct;
  const within = hourly ? h.spike.bars : sp.bars;
  const holding = hourly
    ? kind === 'triple_barrier'
      ? h.triple_barrier.sessions
      : h.forward_return.sessions
    : labWinBars(d.win);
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
            onChange={(e) => {
              const next = e.target.value as LabSourceKind;
              setSource(next);
              // An event's win is a spike by default (v3 §3.5), on daily or hourly bars.
              if (next === 'event') {
                setKind('spike');
                if (period !== '1h') setPeriod('day');
              }
            }}
            error={f.source}
          >
            {(Object.keys(LAB_SOURCE_WORDS) as LabSourceKind[]).map((k) => (
              <option key={k} value={k}>
                {LAB_SOURCE_WORDS[k]}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Bar"
            name="period"
            value={period}
            onChange={(e) => setPeriod(e.target.value as LabPeriod)}
            error={f.period}
            hint={
              period === '1h'
                ? 'Regular hours on clock hours, 7 bars a day (9:30–10:00 first), as hourly back tests use them.'
                : period === '5m'
                  ? 'Regular hours, 78 bars a day (9:30–9:35 first), as 5-minute back tests use them. 5-minute runs go one at a time.'
                  : period === '1m'
                    ? `Regular hours, 390 bars a day, on the ${LAB_1M_STOCKS} most traded S&P 500 members of each year (chosen by the year before). 1-minute runs go one at a time.`
                    : undefined
            }
          >
            {LAB_PERIODS.map((p) => (
              <option
                key={p}
                value={p}
                disabled={
                  !LAB_RUNNING_PERIODS.includes(p) ||
                  (source === 'event' && p !== 'day' && p !== '1h')
                }
              >
                {LAB_PERIOD_WORDS[p]}
                {!LAB_RUNNING_PERIODS.includes(p) ||
                (source === 'event' && p !== 'day' && p !== '1h')
                  ? ' (not available yet)'
                  : ''}
              </option>
            ))}
          </SelectField>
        </div>
        {source === 'named' && <NamedRules key={period} period={period} error={f.rules} />}
        {source === 'event' && (
          <EventBuilder
            key={period}
            instruments={eventInstruments}
            error={f.event ?? f.cooldown}
            period={period === '1h' ? '1h' : 'day'}
          />
        )}
        {source === 'precursor' && (
          <TextField
            label="Signs to keep each year"
            name="keep"
            type="number"
            step="1"
            min="1"
            max={LAB_MAX_PRECURSOR_KEEP}
            defaultValue={LAB_DEFAULT_PRECURSOR_KEEP}
            error={f.keep}
            hint="Each year, the signs a win followed most often against the average stock on the same days, from the years before only; then as many pairs of them. Each is tested on the year after."
          />
        )}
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
          <option value="forward_return">The return over a fixed number of {unit}</option>
          <option value="spike">A spike: at least X% up within N bars</option>
        </SelectField>
        <div key={`${period}-${kind}`} className="grid gap-3 sm:grid-cols-3">
          {kind === 'triple_barrier' && (
            <>
              <TextField
                label="Target, % up"
                name="targetPct"
                type="number"
                step="0.5"
                min="0.5"
                max="50"
                defaultValue={target}
                error={f.targetPct}
              />
              <TextField
                label="Stop, % down"
                name="stopPct"
                type="number"
                step="0.5"
                min="0.5"
                max="50"
                defaultValue={stop}
                error={f.stopPct}
              />
            </>
          )}
          {kind === 'spike' ? (
            <>
              <TextField
                label="Move, % up"
                name="movePct"
                type="number"
                step="0.5"
                min="0.5"
                max="50"
                defaultValue={move}
                error={f.movePct}
                hint="A close at least this much above the buy, which fills at the next open."
              />
              <TextField
                label={`Within, ${unit}`}
                name="bars"
                type="number"
                step="1"
                min="1"
                max="60"
                defaultValue={within}
                error={f.bars}
                hint={`The buy's own ${hourly ? 'bar' : 'session'} counts as the first. No stop. At most 60 bars: on 1-minute bars that is one hour.`}
              />
            </>
          ) : (
            <TextField
              label={kind === 'triple_barrier' ? `Time limit, ${unit}` : `Holding, ${unit}`}
              name="sessions"
              type="number"
              step="1"
              min="1"
              max="60"
              defaultValue={holding}
              error={f.sessions}
            />
          )}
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
          hint={`5 bps is what the app's back tests use. Buys fill at ${period === 'day' ? "the next session's open" : "the next bar's open"} after the signal; long only.`}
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
