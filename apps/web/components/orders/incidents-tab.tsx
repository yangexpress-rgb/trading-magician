'use client';

import { ApiError } from '@tm/contracts';
import type {
  IncidentDetailDto,
  IncidentEventKindDto,
  IncidentLogRowDto,
  IncidentLogStatusDto,
} from '@tm/contracts';
import type { StrategyCategory } from '@tm/domain';
import { Alert, Badge, Button, Dialog, EmptyState, OrdersIcon, TextField } from '@tm/ui';
import { useEffect, useMemo, useState } from 'react';
import { accountText } from '@/components/accounts/account-label';
import { textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { PAGE_SIZE, Pager } from '@/components/list/pager';
import { apiClient } from '@/lib/api-client';
import { dayIn, type ListColumn } from '@/lib/list-table';

/**
 * Execution › Incidents (error rules brief v0.2 §7; N610, ADR 0161): every
 * incident, open ones first and then history, newest first, on the column
 * table with saved layouts (`execution.incidents`, header filters under `in.`).
 * A row opens its detail: the rule's conditions as sentences, the whole event
 * history with the readings at each step, and Mark resolved with a note
 * (a Hard error is refused while its conditions still hold, §5).
 */

export const INCIDENTS_LIST = 'execution.incidents';
export const INCIDENTS_PREFIX = 'in';

export const INCIDENT_STATUS_TEXT: Record<IncidentLogStatusDto, string> = {
  open: 'Open',
  escalated: 'Escalated',
  resolved: 'Resolved',
  dismissed: 'Dismissed',
  auto_closed: 'Auto-closed',
  closed_by_upgrade: 'Closed by upgrade',
};

const STATUS_TONE: Record<IncidentLogStatusDto, 'danger' | 'warn' | 'neutral' | 'ok'> = {
  open: 'warn',
  escalated: 'danger',
  resolved: 'ok',
  dismissed: 'neutral',
  auto_closed: 'neutral',
  closed_by_upgrade: 'neutral',
};

const BAND_TEXT = { notification: 'Notification', hard: 'Hard error' } as const;

const SCOPE_TEXT = { account: 'Account', run: 'Run', system: 'System' } as const;

export const EVENT_TEXT: Record<IncidentEventKindDto, string> = {
  opened: 'Opened',
  escalated: 'Escalated to a hard error',
  dismissed: 'Dismissed',
  resolve_refused: 'Resolve refused',
  resolved: 'Resolved',
  reopened: 'Re-opened',
  auto_closed: 'Closed on its own',
  closed_by_upgrade: 'Closed by upgrade',
  paused: 'Runs paused',
  auto_resumed: 'Resumed on its own',
  retry_scheduled: 'Retry scheduled',
  gave_up: 'Gave up resuming',
  entries_held: 'Entries held',
  note: 'Note',
};

/** Price incidents close themselves once prices are current again (N328). */
export const selfClosingKind = (kind: string) => kind === 'stale_data';

const isOpen = (r: { status: IncidentLogStatusDto }) =>
  r.status === 'open' || r.status === 'escalated';

const byText = (r: IncidentLogRowDto) =>
  r.resolvedBy === 'user' ? 'You' : r.resolvedBy ? 'System' : null;

function accountOf(r: IncidentLogRowDto) {
  return r.accountName && r.accountMode ? accountText(r.accountName, r.accountMode) : null;
}

function scopeOf(r: IncidentLogRowDto) {
  return r.scope === 'run' ? `Run: ${r.scopeName}` : SCOPE_TEXT[r.scope];
}

function incidentColumns(
  when: (iso: string | null) => string,
  timeZone: string,
  onOpen: (id: string) => void,
): ListColumn<IncidentLogRowDto>[] {
  const day = (iso: string | null) => (iso ? dayIn(iso, timeZone) : null);
  return [
    textColumn('incident', 'Incident', (r) => r.title, {
      width: 260,
      cell: (r) => (
        <button
          type="button"
          className="text-left font-medium text-accent hover:underline"
          onClick={() => onOpen(r.id)}
        >
          {r.title}
        </button>
      ),
    }),
    textColumn('band', 'Band', (r) => (r.band ? BAND_TEXT[r.band] : null), {
      cell: (r) =>
        r.band ? (
          <Badge tone={r.band === 'hard' ? 'danger' : 'warn'}>{BAND_TEXT[r.band]}</Badge>
        ) : (
          '—'
        ),
    }),
    textColumn('status', 'Status', (r) => INCIDENT_STATUS_TEXT[r.status], {
      cell: (r) => <Badge tone={STATUS_TONE[r.status]}>{INCIDENT_STATUS_TEXT[r.status]}</Badge>,
    }),
    textColumn('account', 'Account', accountOf),
    textColumn('scope', 'Scope', scopeOf, { width: 220 }),
    {
      id: 'opened',
      label: 'Opened',
      cellClassName: 'whitespace-nowrap',
      sortValue: (r) => r.openedAt,
      filter: { kind: 'date', value: (r) => day(r.openedAt) },
      cell: (r) => when(r.openedAt),
    },
    {
      id: 'readings',
      label: 'Readings',
      width: 220,
      cell: (r) => r.readings ?? '—',
    },
    {
      id: 'resolved',
      label: 'Closed',
      cellClassName: 'whitespace-nowrap',
      sortValue: (r) => r.resolvedAt,
      filter: { kind: 'date', value: (r) => day(r.resolvedAt), blankLabel: 'Still open' },
      cell: (r) => (r.resolvedAt ? when(r.resolvedAt) : '—'),
    },
    textColumn('by', 'Closed by', byText),
    textColumn('rule', 'Rule', (r) => r.ruleName ?? 'Built-in', { hidden: true }),
    {
      id: 'summary',
      label: 'Summary',
      width: 360,
      hidden: true,
      cell: (r) => r.summary,
    },
    {
      id: 'note',
      label: 'Resolution note',
      width: 260,
      hidden: true,
      cell: (r) => r.resolution ?? '—',
    },
  ];
}

export function IncidentsTab({
  ask,
  version,
  page,
  onPage,
  when,
  timeZone,
  onChanged,
}: {
  /** The bar's filters that apply here: account, strategy or run, type. */
  ask: {
    accountId?: string | undefined;
    strategyId?: string | undefined;
    runtimeId?: string | undefined;
    type?: StrategyCategory | undefined;
  };
  version: number;
  page: number;
  onPage: (page: number) => void;
  when: (iso: string | null) => string;
  timeZone: string;
  onChanged: () => void;
}) {
  const [data, setData] = useState<{ rows: IncidentLogRowDto[]; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    apiClient.execution
      .incidents()
      .then((d) => {
        if (!live) return;
        setData({ rows: d.incidents, total: d.total });
        setError(null);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof ApiError ? e.message : 'Could not load incidents.');
      });
    return () => {
      live = false;
    };
  }, [version, reload]);
  const columns = useMemo(() => incidentColumns(when, timeZone, setOpenId), [when, timeZone]);
  const rows = useMemo(
    () =>
      (data?.rows ?? []).filter(
        (r) =>
          (!ask.accountId || r.accountId === ask.accountId) &&
          (!ask.runtimeId || r.runtimeId === ask.runtimeId) &&
          (ask.runtimeId || !ask.strategyId || r.strategyId === ask.strategyId) &&
          (!ask.type || r.category === ask.type),
      ),
    [data, ask.accountId, ask.runtimeId, ask.strategyId, ask.type],
  );
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <p className="text-sm text-ink-muted">Loading incidents…</p>;
  if (data.rows.length === 0)
    return (
      <EmptyState icon={<OrdersIcon />} title="No incidents">
        Nothing has gone wrong yet. Incidents show here when they open and stay here after they
        close.
      </EmptyState>
    );
  return (
    <div className="space-y-3">
      <LayoutList
        listId={INCIDENTS_LIST}
        label="Incidents"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        addressPrefix={INCIDENTS_PREFIX}
        timeZone={timeZone}
        page={page}
        pageSize={PAGE_SIZE}
        footer={(total) => <Pager page={page} total={total} noun="incidents" onPage={onPage} />}
        empty="No incident matches these filters."
      />
      <p className="text-xs text-ink-muted">
        Open incidents first, then history, newest first. Incidents are never deleted.
        {data.total > data.rows.length
          ? ` Showing the newest ${data.rows.length.toLocaleString('en-US')} of ${data.total.toLocaleString('en-US')}.`
          : ''}
      </p>
      <IncidentDetailDialog
        incidentId={openId}
        when={when}
        onClose={() => setOpenId(null)}
        onChanged={() => {
          setReload((n) => n + 1);
          onChanged();
        }}
      />
    </div>
  );
}

/** One incident: what watches it, the rule as sentences, its history, and resolve (§7). */
export function IncidentDetailDialog({
  incidentId,
  when,
  onClose,
  onChanged,
}: {
  incidentId: string | null;
  when: (iso: string | null) => string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<IncidentDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!incidentId) return;
    let live = true;
    apiClient.execution
      .incident(incidentId)
      .then((d) => {
        if (live) {
          setDetail(d);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof ApiError ? e.message : 'Could not load this incident.');
      });
    return () => {
      live = false;
    };
  }, [incidentId, reload]);
  useEffect(() => {
    setDetail(null);
    setNote('');
    setRefused(null);
    setDone(null);
  }, [incidentId]);

  async function resolve(d: IncidentDetailDto) {
    setBusy(true);
    setRefused(null);
    setDone(null);
    try {
      await apiClient.execution.resolveIncident(d.id, note.trim() ? { note: note.trim() } : {});
      setDone(
        d.band === 'notification'
          ? 'Marked resolved. It stays quiet until its readings have been under both lines twice in a row.'
          : d.holdsEntries
            ? 'Marked resolved. New entries on the account are no longer held by it.'
            : 'Marked resolved. Paused strategies stay paused until you resume them.',
      );
      setNote('');
      onChanged();
    } catch (e) {
      setRefused(e instanceof ApiError ? e.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
      // A refusal is part of the history too.
      setReload((n) => n + 1);
    }
  }

  const d = detail && detail.id === incidentId ? detail : null;
  return (
    <Dialog
      open={incidentId !== null}
      onClose={onClose}
      title={d ? d.title : 'Incident'}
      size="xl"
      description={
        d ? (
          <span className="flex flex-wrap items-center gap-2">
            {d.band && (
              <Badge tone={d.band === 'hard' ? 'danger' : 'warn'}>{BAND_TEXT[d.band]}</Badge>
            )}
            <Badge tone={STATUS_TONE[d.status]}>{INCIDENT_STATUS_TEXT[d.status]}</Badge>
            <span>
              {scopeOf(d)}
              {d.scope !== 'account' && accountOf(d) ? ` on ${accountOf(d)}` : ''}
              {d.scope === 'account' && accountOf(d) ? `: ${accountOf(d)}` : ''} · Opened{' '}
              {when(d.openedAt)}
              {d.resolvedAt ? ` · Closed ${when(d.resolvedAt)}` : ''}
            </span>
          </span>
        ) : undefined
      }
    >
      {error && <Alert>{error}</Alert>}
      {!d && !error && <p className="text-sm text-ink-muted">Loading…</p>}
      {d && (
        <div className="space-y-4 text-sm">
          <p>{d.summary}</p>
          {d.holdsEntries && isOpen(d) && (
            <Alert tone="warn">
              New starts and new entries on this account are held. Exits, stops and covered calls
              keep running.
            </Alert>
          )}
          {d.rule && (
            <section aria-labelledby="incident-rule">
              <h3 id="incident-rule" className="font-semibold">
                The rule
              </h3>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {d.rule.notify && <li>Notification when {d.rule.notify}.</li>}
                {d.rule.hard && <li>Hard error when {d.rule.hard}.</li>}
                <li>{d.rule.consequence}</li>
                <li>
                  {d.rule.autoClose
                    ? 'It closes on its own once neither line is crossed.'
                    : 'It stays open until a person resolves it.'}
                </li>
              </ul>
              {d.readings && <p className="mt-1">Last readings: {d.readings}.</p>}
            </section>
          )}
          <section aria-labelledby="incident-history">
            <h3 id="incident-history" className="font-semibold">
              History
            </h3>
            <table className="mt-1 w-full text-left text-sm">
              <thead className="text-xs text-ink-muted">
                <tr>
                  <th className="py-1 pr-3 font-medium">When</th>
                  <th className="py-1 pr-3 font-medium">What</th>
                  <th className="py-1 pr-3 font-medium">By</th>
                  <th className="py-1 pr-3 font-medium">Readings</th>
                  <th className="py-1 font-medium">Note</th>
                </tr>
              </thead>
              <tbody>
                {d.events.map((e) => (
                  <tr key={e.id} className="border-t border-line align-top">
                    <td className="py-1 pr-3 whitespace-nowrap">{when(e.at)}</td>
                    <td className="py-1 pr-3">
                      {EVENT_TEXT[e.kind]}
                      {e.derived && <span className="sr-only"> (from the incident record)</span>}
                    </td>
                    <td className="py-1 pr-3">{e.actor === 'user' ? 'You' : 'System'}</td>
                    <td className="py-1 pr-3">{e.readings ?? '—'}</td>
                    <td className="py-1">{e.note ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          {d.resolution && (
            <p>
              <span className="font-semibold">Resolution note:</span> {d.resolution}
            </p>
          )}
          {done && <Alert tone="ok">{done}</Alert>}
          {isOpen(d) &&
            (selfClosingKind(d.kind) ? (
              <p className="text-ink-muted">Closes on its own once prices are current for 30 s.</p>
            ) : (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void resolve(d);
                }}
              >
                <TextField
                  label="What you found (optional)"
                  name="incident-detail-note"
                  value={note}
                  maxLength={500}
                  onChange={(e) => setNote(e.target.value)}
                />
                {refused && <Alert>{refused}</Alert>}
                <div className="flex justify-end gap-2">
                  <Button onClick={onClose}>Close</Button>
                  <Button type="submit" variant="primary" disabled={busy}>
                    Mark resolved
                  </Button>
                </div>
              </form>
            ))}
          {!isOpen(d) && (
            <div className="flex justify-end">
              <Button onClick={onClose}>Close</Button>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
