'use client';

import type {
  AccountHoldingRowDto,
  AccountMonitorCardDto,
  AccountMonitorDto,
  ExecutionStatusDto,
  OrderListDto,
  PerformanceTradeDto,
} from '@tm/contracts';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Alert, Button, cx, Dialog, TextField } from '@tm/ui';
import Link from 'next/link';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { accountText } from '@/components/accounts/account-label';
import { strategyLabel } from '@/components/orders/strategy-ref';
import { GainMoney, GainPct } from '@/components/gain';
import { CompositionBar, gainHint } from '@/components/performance/accounts-section';
import { HoldingCards } from '@/components/performance/holding-cards';
import { HoldingPositionsDialog } from '@/components/performance/holding-positions';
import { CycleCards, CycleRecordDialog } from '@/components/cycles/cycle-records';
import { accountCycles } from '@/lib/account-cycles';
import { useExecutionStatus } from '@/components/phone/use-decisions';
import { HomeIndexBlock } from '@/components/indices/index-ticker';
import { usePhone } from '@/lib/phone';
import { withLivePassword } from '@/components/live-password';
import { apiClient } from '@/lib/api-client';
import { formatMoney, formatPct } from '@/lib/backtest-text';
import { decisions, type Decision } from '@/lib/decisions';
import { incidentTitle } from '@/lib/order-text';
import { subscribeLive } from '@/lib/live-events';

/**
 * Home, the cockpit (mobile cockpit brief v0.2 §2.3): what needs a decision,
 * the accounts, today's orders, each account's holdings, and the kill switch.
 * Everything is live: it reloads on every change and whenever the app comes
 * back to the front, and says when it last did.
 */
export function Cockpit({ prefs }: { prefs: DisplayPreferences }) {
  const { status, updatedAt, reload } = useExecutionStatus();
  const phone = usePhone();
  const accounts = useLive(
    useCallback(() => apiClient.performance.accounts({ mode: 'paper' }), []),
  );
  // Each account's cycles under Runs, phones only (Yong 2026-12-10, N697).
  const cycles = useLive(
    useCallback(
      () =>
        phone
          ? apiClient.performance.trades({ mode: 'paper' }).then((d) => d.trades)
          : Promise.resolve(null),
      [phone],
    ),
  );
  const session = status?.todaySession;
  const today = useLive(
    useCallback(
      () =>
        session
          ? apiClient.orders.list({
              from: session,
              to: session,
              tz: 'America/New_York',
              view: 'closed',
              limit: 50,
            })
          : Promise.resolve(null),
      [session],
    ),
  );
  const time = (iso: string) => formatDateTime(iso, prefs, { timeStyle: 'short' });
  const when = (iso: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(iso)
      ? formatDateTime(`${iso}T12:00:00Z`, { ...prefs, timeZone: 'UTC' }, { dateStyle: 'medium' })
      : formatDateTime(iso, prefs);

  return (
    <div className="space-y-6">
      {/* Phones skip the title row to save room (Yong 2026-12-10, N696); the heading stays for screen readers. */}
      {phone ? (
        <h1 className="sr-only">Home</h1>
      ) : (
        <div className="flex items-baseline justify-between gap-3">
          <h1 className="text-2xl font-semibold">Home</h1>
          {updatedAt && (
            <p className="text-xs text-ink-muted" aria-live="polite">
              Updated {time(updatedAt.toISOString())}
            </p>
          )}
        </div>
      )}
      {/* SPX and NDX at the top of the phone's Home (N688); the desktop has the sidebar banner. */}
      {phone && <HomeIndexBlock />}
      {status && <NeedsDecision status={status} when={when} onChanged={reload} />}
      <Accounts data={accounts} />
      <Today orders={today} status={status} />
      {phone ? (
        <Runs data={accounts} cycles={cycles} when={when} prefs={prefs} />
      ) : (
        <Holdings data={accounts} when={when} />
      )}
      {status && <KillSwitch status={status} onChanged={reload} />}
    </div>
  );
}

/** Loads now, on every live change, and when the app comes back to the front. */
function useLive<T>(load: () => Promise<T>): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    let cancelled = false;
    const run = () =>
      load().then(
        (v) => !cancelled && setValue(v),
        () => undefined,
      );
    void run();
    const unsubscribe = subscribeLive({ onChange: () => void run() });
    const onVisible = () => {
      if (document.visibilityState === 'visible') void run();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);
  return value;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = `home-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

const card = 'rounded-lg border border-line bg-surface p-3';

// ---------------------------------------------------------------------------
// Needs your decision

function NeedsDecision({
  status,
  when,
  onChanged,
}: {
  status: ExecutionStatusDto;
  when: (iso: string) => string;
  onChanged: () => void;
}) {
  const rows = decisions(status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState<Extract<Decision, { kind: 'incident' }> | null>(null);
  const [note, setNote] = useState('');
  if (rows.length === 0) return null;
  const act = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn()
      .then(
        () => {
          setResolving(null);
          setNote('');
          onChanged();
        },
        (e: unknown) => setError(e instanceof Error ? e.message : 'That did not work.'),
      )
      .finally(() => setBusy(false));
  };
  return (
    <Section title="Needs your decision">
      {error && !resolving && <Alert>{error}</Alert>}
      <ul className="space-y-2">
        {rows.map((d) => (
          <li key={d.key} className={cx(card, 'border-warn/50 bg-warn-soft')}>
            {d.kind === 'halted' && (
              <>
                <p className="font-semibold">All trading is paused</p>
                <p className="text-sm">
                  Since {when(d.at)}
                  {d.reason ? `: ${d.reason}` : ''}. {d.paused}{' '}
                  {d.paused === 1 ? 'strategy is' : 'strategies are'} waiting.
                </p>
                <Link className={action} href="/execution/strategies">
                  Review in Execution
                </Link>
              </>
            )}
            {d.kind === 'incident' && (
              <>
                <p className="font-semibold">{incidentTitle(d.incident)}</p>
                <p className="text-sm">{d.incident.summary}</p>
                {d.paused.length > 0 && (
                  <p className="text-sm">
                    Paused: {d.paused.map((r) => strategyLabel(r)).join(', ')}.
                  </p>
                )}
                <p className="text-xs text-ink-muted">Since {when(d.incident.openedAt)}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={action} onClick={() => setResolving(d)}>
                    Mark resolved
                  </button>
                  {d.paused.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className={action}
                      disabled={busy || status.halted !== null}
                      onClick={() =>
                        act(() =>
                          withLivePassword((password) =>
                            apiClient.execution.resume(r.id, { password }),
                          ),
                        )
                      }
                    >
                      Resume {strategyLabel(r)}
                    </button>
                  ))}
                </div>
              </>
            )}
            {d.kind === 'paused' && (
              <>
                <p className="font-semibold">{strategyLabel(d.runtime)} is paused</p>
                {d.runtime.pauseReason && <p className="text-sm">{d.runtime.pauseReason}</p>}
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={action}
                    disabled={busy || status.halted !== null}
                    onClick={() =>
                      act(() =>
                        withLivePassword((password) =>
                          apiClient.execution.resume(d.runtime.id, { password }),
                        ),
                      )
                    }
                  >
                    Resume {strategyLabel(d.runtime)}
                  </button>
                </div>
              </>
            )}
            {d.kind === 'confirm' && (
              <>
                <p className="font-semibold">Confirm Start: {strategyLabel(d.runtime)}</p>
                <p className="text-sm">
                  It has placed no orders yet. Check what Start would buy and confirm it.
                </p>
                <Link className={action} href={`/strategy-lab/${d.runtime.strategyId}`}>
                  Review and confirm
                </Link>
              </>
            )}
          </li>
        ))}
      </ul>
      <Dialog
        open={resolving !== null}
        onClose={() => setResolving(null)}
        title="Mark this incident resolved?"
        description="Confirm you have checked it. Paused strategies stay paused until you resume them."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const r = resolving;
            if (!r) return;
            act(() =>
              apiClient.execution.resolveIncident(
                r.incident.id,
                note.trim() ? { note: note.trim() } : {},
              ),
            );
          }}
        >
          <TextField
            label="What you found (optional)"
            name="home-incident-note"
            value={note}
            maxLength={500}
            onChange={(e) => setNote(e.target.value)}
          />
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setResolving(null)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              Mark resolved
            </Button>
          </div>
        </form>
      </Dialog>
    </Section>
  );
}

/** A full-size action on a card: at least 44 px tall. */
const action =
  'inline-flex min-h-11 items-center rounded-md border border-line bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-50';

// ---------------------------------------------------------------------------
// Accounts

function Accounts({ data }: { data: AccountMonitorDto | null }) {
  if (!data) return null;
  if (data.cards.length === 0 && data.builtIn.length === 0) return null;
  return (
    <Section title="Accounts">
      <ul className="space-y-2">
        {data.cards.map((c) => (
          <li key={c.accountId}>
            <Link
              href={`/performance/accounts?account=${c.accountId}#account-${c.accountId}`}
              className={cx(card, 'block hover:bg-surface-2')}
            >
              <p className="font-semibold">{accountText(c.nickname, c.mode)}</p>
              <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                <Figure
                  label="Equity"
                  value={c.broker.equity ? formatMoney(c.broker.equity) : '—'}
                />
                <Figure label="Cash" value={c.broker.cash ? formatMoney(c.broker.cash) : '—'} />
                <GainLine label="Gain" figure={c.gain.total} hint={gainHint(c.gain, 'total')} />
                <GainLine label="Today" figure={c.gain.today} hint={gainHint(c.gain, 'today')} />
                <Figure
                  label="Invested"
                  value={c.exposure.multiple ? `${Number(c.exposure.multiple).toFixed(2)}×` : '—'}
                  warn={c.exposure.level === 'warn'}
                />
                <Figure
                  label="Books"
                  value={c.books.ratio ? formatPct(Number(c.books.ratio) * 100) : '—'}
                  warn={c.books.ratio !== null && Number(c.books.ratio) > 1}
                />
              </dl>
              {c.halt && (
                <p className="mt-1 text-sm font-medium text-danger">
                  Trading paused on this account
                  {c.halt.reason ? `: ${c.halt.reason}` : ''}
                </p>
              )}
              {c.alerts.map((a) => (
                <p key={a.id} className="mt-1 text-sm font-medium text-warn">
                  {a.summary}
                </p>
              ))}
            </Link>
          </li>
        ))}
        {data.builtIn.map((b) => (
          <li key={b.accountId} className={card}>
            <p className="font-semibold">{accountText(b.nickname, 'paper')}</p>
            <p className="text-sm text-ink-muted">
              {b.runs} {b.runs === 1 ? 'strategy' : 'strategies'} · books {formatMoney(b.books)}
            </p>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Figure({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-ink-muted">{label}</dt>
      <dd className={cx('text-right tabular-nums', warn && 'font-semibold text-warn')}>{value}</dd>
    </div>
  );
}

/** An account gain on its card: "+$1,234.56" over "+1.23%" (N689). */
function GainLine({
  label,
  figure,
  hint,
}: {
  label: string;
  figure: { amount: string; pct: string | null } | null;
  hint: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2" title={hint}>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="text-right tabular-nums">
        {figure ? (
          <>
            <GainMoney value={figure.amount} />{' '}
            <span className="text-xs">
              <GainPct value={figure.pct} />
            </span>
          </>
        ) : (
          '—'
        )}
      </dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Today

function Today({
  orders,
  status,
}: {
  orders: OrderListDto | null;
  status: ExecutionStatusDto | null;
}) {
  if (!orders || !status) return null;
  const day = status.todaySession;
  const href = `/execution/orders?from=${day}&to=${day}`;
  const rejected = orders.orders.filter((o) => o.state === 'rejected').slice(0, 3);
  const n = orders.counts;
  return (
    <Section title="Orders today">
      <Link href={href} className={cx(card, 'block hover:bg-surface-2')}>
        <p className="grid grid-cols-3 text-center">
          <Count n={n.filled} label="Filled" />
          <Count n={n.rejected} label="Rejected" warn={n.rejected > 0} />
          <Count n={n.working} label="Working" />
        </p>
        {rejected.map((o) => (
          <p key={o.id} className="mt-2 text-sm">
            <span className="font-medium">
              {o.side === 'buy' ? 'Buy' : o.side === 'sell' ? 'Sell' : o.side} {o.quantity}{' '}
              {o.symbol}
            </span>
            : <span className="text-warn">{o.reason ?? 'rejected'}</span>
          </p>
        ))}
      </Link>
    </Section>
  );
}

function Count({ n, label, warn = false }: { n: number; label: string; warn?: boolean }) {
  return (
    <span className="flex flex-col">
      <span className={cx('text-2xl font-semibold tabular-nums', warn && 'text-warn')}>{n}</span>
      <span className="text-xs text-ink-muted">{label}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Holdings

/**
 * What each broker account holds (Yong, 2026-12-02; it replaces Running
 * strategies here): cash against long and short, then each position with its
 * value and gain, as on Performance › Accounts (N514, N515) in card form.
 */
function Holdings({
  data,
  when,
}: {
  data: AccountMonitorDto | null;
  when: (iso: string) => string;
}) {
  if (!data) return null;
  return (
    <Section title="Holdings">
      {data.cards.length === 0 ? (
        <p className="text-sm text-ink-muted">No broker account is connected.</p>
      ) : (
        <div className="space-y-4">
          {data.cards.map((c) => (
            <AccountHoldings key={c.accountId} c={c} when={when} />
          ))}
        </div>
      )}
    </Section>
  );
}

function AccountHoldings({ c, when }: { c: AccountMonitorCardDto; when: (iso: string) => string }) {
  const h = c.holdings;
  const n = h.rows.length;
  // As on Performance › Accounts (N679): a tap on the card opens the runs'
  // positions in that instrument; the ticker keeps its own pop-up (N659).
  const [shown, setShown] = useState<AccountHoldingRowDto | null>(null);
  return (
    <div className="space-y-2">
      <p className="flex items-baseline justify-between gap-2">
        <Link
          href={`/performance/accounts?account=${c.accountId}#account-${c.accountId}`}
          className="min-w-0 truncate font-semibold hover:underline"
        >
          {accountText(c.nickname, c.mode)}
        </Link>
        <span className="shrink-0 text-xs text-ink-muted">
          {n} {n === 1 ? 'position' : 'positions'}
        </span>
      </p>
      <CompositionBar holdings={h} />
      {n === 0 ? (
        <p className={cx(card, 'text-sm')}>No positions: the account is all cash.</p>
      ) : (
        <HoldingCards rows={h.rows} label={`${c.nickname} holdings`} onOpen={setShown} />
      )}
      <HoldingPositionsDialog
        accountId={c.accountId}
        holding={shown}
        source={h.source}
        onClose={() => setShown(null)}
        when={when}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Runs (phones)

/** Cycles shown per account before "Show more". */
const CYCLES_SHOWN = 10;

/**
 * Phone Home's Runs (Yong, 2026-12-10, N697; it was Holdings): per broker
 * account, the cash/long/short bar, the holdings folded away until tapped,
 * then the account's cycles as Execution › Cycles cards (N682), latest
 * activity first.
 */
function Runs({
  data,
  cycles,
  when,
  prefs,
}: {
  data: AccountMonitorDto | null;
  cycles: PerformanceTradeDto[] | null;
  when: (iso: string) => string;
  prefs: DisplayPreferences;
}) {
  if (!data) return null;
  return (
    <Section title="Runs">
      {data.cards.length === 0 ? (
        <p className="text-sm text-ink-muted">No broker account is connected.</p>
      ) : (
        <div className="space-y-6">
          {data.cards.map((c) => (
            <AccountRuns key={c.accountId} c={c} cycles={cycles} when={when} prefs={prefs} />
          ))}
        </div>
      )}
    </Section>
  );
}

function AccountRuns({
  c,
  cycles,
  when,
  prefs,
}: {
  c: AccountMonitorCardDto;
  cycles: PerformanceTradeDto[] | null;
  when: (iso: string) => string;
  prefs: DisplayPreferences;
}) {
  const h = c.holdings;
  const n = h.rows.length;
  const [holdingsOpen, setHoldingsOpen] = useState(false);
  const [shown, setShown] = useState<AccountHoldingRowDto | null>(null);
  const [details, setDetails] = useState<PerformanceTradeDto | null>(null);
  const [more, setMore] = useState(false);
  const mine = cycles ? accountCycles(cycles, c.accountId) : null;
  const visible = mine ? (more ? mine : mine.slice(0, CYCLES_SHOWN)) : null;
  const holdingsId = `home-holdings-${c.accountId}`;
  return (
    <div className="space-y-2">
      <p className="flex items-baseline justify-between gap-2">
        <Link
          href={`/performance/accounts?account=${c.accountId}#account-${c.accountId}`}
          className="min-w-0 truncate font-semibold hover:underline"
        >
          {accountText(c.nickname, c.mode)}
        </Link>
        <span className="shrink-0 text-xs text-ink-muted">
          {n} {n === 1 ? 'position' : 'positions'}
        </span>
      </p>
      <CompositionBar holdings={h} />
      {/* Holdings start folded (Yong 2026-12-10); a tap opens them. */}
      <button
        type="button"
        aria-expanded={holdingsOpen}
        aria-controls={holdingsId}
        onClick={() => setHoldingsOpen((o) => !o)}
        className={cx(card, 'flex min-h-11 w-full items-center justify-between text-left text-sm')}
      >
        <span className="font-semibold">Holdings</span>
        <span className="text-ink-muted">
          {n} {n === 1 ? 'position' : 'positions'} {holdingsOpen ? '▴' : '▾'}
        </span>
      </button>
      {holdingsOpen && (
        <div id={holdingsId}>
          {n === 0 ? (
            <p className={cx(card, 'text-sm')}>No positions: the account is all cash.</p>
          ) : (
            <HoldingCards rows={h.rows} label={`${c.nickname} holdings`} onOpen={setShown} />
          )}
        </div>
      )}
      <HoldingPositionsDialog
        accountId={c.accountId}
        holding={shown}
        source={h.source}
        onClose={() => setShown(null)}
        when={when}
      />
      <h3 className="pt-1 text-sm font-semibold">Cycles</h3>
      {!visible || !mine ? (
        <p className="text-sm text-ink-muted">Loading cycles…</p>
      ) : mine.length === 0 ? (
        <p className="text-sm text-ink-muted">No cycle has traded in this account yet.</p>
      ) : (
        <>
          <CycleCards
            label={`${c.nickname} cycles`}
            trades={visible}
            prefs={prefs}
            showStrategy
            onDetails={setDetails}
          />
          {mine.length > CYCLES_SHOWN && (
            <Button variant="secondary" className="w-full" onClick={() => setMore((m) => !m)}>
              {more ? 'Show fewer' : `Show all ${mine.length} cycles`}
            </Button>
          )}
        </>
      )}
      <CycleRecordDialog
        trade={details}
        when={(iso) => (iso ? when(iso) : '—')}
        onClose={() => setDetails(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pause all trading

function KillSwitch({ status, onChanged }: { status: ExecutionStatusDto; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (status.halted) return null;
  return (
    <section aria-label="Pause all trading" className="pt-2">
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="min-h-11 w-full rounded-md border border-danger px-4 font-medium text-danger hover:bg-danger-soft"
      >
        Pause all trading
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Pause all trading?"
        description="The kill switch stops every strategy from sending new orders. It cancels nothing; you can cancel working orders separately afterwards."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            apiClient.execution
              .killSwitch({ engaged: true, ...(reason.trim() ? { reason: reason.trim() } : {}) })
              .then(
                () => {
                  setOpen(false);
                  onChanged();
                },
                (err: unknown) =>
                  setError(err instanceof Error ? err.message : 'Could not pause trading.'),
              )
              .finally(() => setBusy(false));
          }}
        >
          <TextField
            label="Reason (optional)"
            name="home-kill-reason"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
          />
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={busy}>
              {busy ? 'Pausing…' : 'Pause all trading'}
            </Button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
