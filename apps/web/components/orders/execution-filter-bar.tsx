'use client';

import { ORDER_VIEWS, type OrderListDto } from '@tm/contracts';
import { STRATEGY_CATEGORIES, STRATEGY_CATEGORY_LABELS } from '@tm/domain';
import { Button, cx, SelectField, TextField } from '@tm/ui';
import { useEffect, useState } from 'react';
import { accountButtonText, buttonAccounts } from '@/components/accounts/account-label';
import {
  DATE_PRESETS,
  presetOf,
  presetRange,
  STRATEGY_STATUSES,
  type DatePreset,
} from '@/lib/execution-filters';
import type { ExecutionTab } from '@/lib/execution-tabs';
import type { OrderFilters } from '@/lib/order-filters';
import { VIEW_LABELS } from '@/lib/order-text';
import type { RuntimeShownStatus } from '@/lib/order-text';
import { sortByStrategyNumberDesc } from '@/lib/strategy-order';

export interface BarState {
  filters: OrderFilters;
  /** Strategies tab only. */
  status: RuntimeShownStatus | undefined;
  activeToday: boolean;
  /** Orders tab: All time chosen explicitly. */
  allTime: boolean;
}

export interface BarChange {
  filters?: Partial<OrderFilters>;
  status?: RuntimeShownStatus | undefined;
  activeToday?: boolean;
  allTime?: boolean;
}

export interface Chip {
  key: string;
  label: string;
  clear: BarChange;
}

/**
 * A group of one-click buttons; clicking the pressed one clears it, like FilterBar
 * toggles. With none pressed the filter is off (all accounts, every type).
 */
function Toggles<T extends string>({
  label,
  options,
  value,
  onChange,
  clearHint,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T | undefined;
  onChange: (v: T | undefined) => void;
  /** Tooltip on the pressed button, saying a second click clears it. */
  clearHint?: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      {options.map((o) => {
        const on = value === o.value;
        return (
          <Button
            key={o.value}
            size="sm"
            variant={on ? 'primary' : 'secondary'}
            aria-pressed={on}
            title={on ? clearHint : undefined}
            onClick={() => onChange(on ? undefined : o.value)}
          >
            {o.label}
          </Button>
        );
      })}
    </div>
  );
}

/** A date box that commits when a whole date is chosen or it loses focus, not per keystroke. */
function DateBox({
  label,
  name,
  value,
  onCommit,
}: {
  label: string;
  name: string;
  value: string | undefined;
  onCommit: (v: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  const commit = (v: string) => {
    if (v !== (value ?? '')) onCommit(v || undefined);
  };
  return (
    <TextField
      label={label}
      name={name}
      type="date"
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        // A date picker sets a whole date at once; a half-typed date stays a draft.
        if (e.target.value === '' || /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) {
          commit(e.target.value);
        }
      }}
      onBlur={(e) => commit(e.target.value)}
    />
  );
}

/** The active filters as removable chips, then Clear all (brief §3.2). */
function ActiveFilters({
  chips,
  onChange,
  tab,
}: {
  chips: Chip[];
  onChange: (change: BarChange) => void;
  tab: ExecutionTab;
}) {
  if (chips.length === 0) return null;
  return (
    <ul aria-label="Active filters" className="flex flex-wrap items-center gap-2">
      {chips.map((c) => (
        <li key={c.key}>
          <span
            className={cx(
              'inline-flex items-center gap-1 rounded-full border border-line bg-surface-2 py-0.5 pr-1 pl-3 text-sm',
            )}
          >
            {c.label}
            <button
              type="button"
              className="rounded-full px-1.5 text-ink-muted hover:bg-surface hover:text-ink"
              aria-label={`Remove filter: ${c.label}`}
              onClick={() => onChange(c.clear)}
            >
              ×
            </button>
          </span>
        </li>
      ))}
      <li>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            onChange({
              filters: {
                view: 'all',
                strategyId: undefined,
                runtimeId: undefined,
                cycleId: undefined,
                phase: undefined,
                instrumentId: undefined,
                accountId: undefined,
                type: undefined,
                from: undefined,
                to: undefined,
              },
              status: undefined,
              activeToday: false,
              // Clear all shows everything, so the Today default stays off.
              allTime: tab === 'orders',
            })
          }
        >
          Clear all
        </Button>
      </li>
    </ul>
  );
}

/**
 * The Account buttons. They sit in the tab row, before List / Cards, on all three
 * tabs (N486); one per account turned on, labelled PAPER-Alpaca ****4BD4 (N487). No account pressed means all accounts; clicking
 * the pressed one goes back to all.
 */
export function AccountButtons({
  accounts,
  value,
  onChange,
}: {
  accounts: { id: string; nickname: string; mode: 'paper' | 'live'; on: boolean }[];
  value: string | undefined;
  onChange: (change: BarChange) => void;
}) {
  return (
    <Toggles
      label="Account"
      clearHint="Click again to show all accounts"
      options={buttonAccounts(accounts, value).map((a) => ({
        value: a.id,
        label: accountButtonText(a.nickname, a.mode),
      }))}
      value={value}
      onChange={(accountId) =>
        onChange({ filters: { accountId, runtimeId: undefined, cycleId: undefined } })
      }
    />
  );
}

/**
 * One filter bar for the three Execution tabs (brief v0.3 §3.2): Account, Type and
 * Strategy everywhere, then each tab's own Status, plus Date on Orders, all on one row
 * (N485, N486); the Account buttons are in the tab row instead (`AccountButtons`). Its state is
 * the address alone; every change is a browser history entry.
 */
export function ExecutionFilterBar({
  tab,
  state,
  today,
  onChange,
  strategies,
  instruments,
  shownStrategyId,
  counts,
  chips,
}: {
  tab: ExecutionTab;
  state: BarState;
  /** Today in the profile's time zone. */
  today: string;
  onChange: (change: BarChange) => void;
  strategies: { id: string; name: string; labNumber: string | null }[];
  instruments: { id: string; symbol: string }[];
  /** The strategy the dropdown shows: chosen, or the one a run filter belongs to. */
  shownStrategyId: string | undefined;
  counts: OrderListDto['counts'] | undefined;
  chips: Chip[];
}) {
  const f = state.filters;
  const preset = state.allTime ? 'all' : presetOf(f, today);
  const pickPreset = (p: DatePreset) =>
    onChange({
      filters: { from: undefined, to: undefined, ...presetRange(p, today) },
      allTime: p === 'all',
    });
  return (
    <div role="search" aria-label="Filter" className="mb-4 space-y-3">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <Toggles
          label="Type"
          options={STRATEGY_CATEGORIES.map((c) => ({
            value: c,
            label: STRATEGY_CATEGORY_LABELS[c],
          }))}
          value={f.type}
          onChange={(type) =>
            onChange({ filters: { type, runtimeId: undefined, cycleId: undefined } })
          }
        />
        <div className="w-56 max-w-full">
          <SelectField
            label="Strategy"
            name="strategy"
            value={shownStrategyId ?? ''}
            // Picking a strategy clears any run or cycle filter (brief §3.3).
            onChange={(e) =>
              onChange({
                filters: {
                  strategyId: e.target.value || undefined,
                  runtimeId: undefined,
                  cycleId: undefined,
                },
              })
            }
          >
            <option value="">Any strategy</option>
            {sortByStrategyNumberDesc(strategies).map((s) => (
              <option key={s.id} value={s.id}>
                {s.labNumber ? `${s.labNumber} ${s.name}` : s.name}
              </option>
            ))}
          </SelectField>
        </div>
        {/* Status and Active today share the row (N485). */}
        {tab === 'strategies' && (
          <>
            <div className="w-40 max-w-full">
              <SelectField
                label="Status"
                name="status"
                value={state.status ?? ''}
                onChange={(e) =>
                  onChange({
                    status: (e.target.value || undefined) as RuntimeShownStatus | undefined,
                  })
                }
              >
                <option value="">Any status</option>
                {STRATEGY_STATUSES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </SelectField>
            </div>
            <Button
              size="sm"
              variant={state.activeToday ? 'primary' : 'secondary'}
              aria-pressed={state.activeToday}
              title="Holds a position, or entered, completed or was rejected in today’s session"
              onClick={() => onChange({ activeToday: !state.activeToday })}
            >
              Active today
            </Button>
          </>
        )}
        {/* Instrument, From, To and Phase share the row (N486, N488). */}
        {tab === 'orders' && (
          <>
            <SelectField
              label="Instrument"
              name="asset"
              value={f.instrumentId ?? ''}
              onChange={(e) => onChange({ filters: { instrumentId: e.target.value || undefined } })}
            >
              <option value="">Any instrument</option>
              {instruments.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.symbol}
                </option>
              ))}
            </SelectField>
            <DateBox
              label="From"
              name="from"
              value={f.from}
              onCommit={(from) => onChange({ filters: { from }, allTime: false })}
            />
            <DateBox
              label="To"
              name="to"
              value={f.to}
              onCommit={(to) => onChange({ filters: { to }, allTime: false })}
            />
            <SelectField
              label="Phase"
              name="phase"
              value={f.phase ?? ''}
              onChange={(e) =>
                onChange({
                  filters: { phase: (e.target.value || undefined) as OrderFilters['phase'] },
                })
              }
            >
              <option value="">Entry and Exit</option>
              <option value="entry">Entry</option>
              <option value="exit">Exit</option>
              <option value="flatten">Close</option>
            </SelectField>
          </>
        )}
      </div>

      {/* Orders: views, date presets, active filters and Clear all on one row (N488). */}
      {tab === 'orders' ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {/* The order views with their counts are this tab's Status (brief §3.2). */}
          <nav aria-label="Order views" className="flex flex-wrap gap-2">
            {ORDER_VIEWS.map((v) => (
              <Button
                key={v}
                size="sm"
                variant={f.view === v ? 'primary' : 'secondary'}
                aria-pressed={f.view === v}
                onClick={() => onChange({ filters: { view: v } })}
              >
                {VIEW_LABELS[v]}
                <span className="tabular-nums">{counts ? counts[v] : '…'}</span>
              </Button>
            ))}
          </nav>
          <div role="group" aria-label="Date" className="flex flex-wrap gap-1">
            {DATE_PRESETS.map((p) => (
              <Button
                key={p.id}
                size="sm"
                variant={preset === p.id ? 'primary' : 'secondary'}
                aria-pressed={preset === p.id}
                onClick={() => pickPreset(p.id)}
              >
                {p.label}
              </Button>
            ))}
          </div>
          <ActiveFilters chips={chips} onChange={onChange} tab={tab} />
        </div>
      ) : (
        <ActiveFilters chips={chips} onChange={onChange} tab={tab} />
      )}
    </div>
  );
}
