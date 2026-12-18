'use client';

import { shownDecimal } from '@tm/domain';
import type {
  AccountAdjustmentDto,
  AccountHoldingRowDto,
  AccountHoldingsDto,
  AccountMonitorCardDto,
  AccountMonitorDto,
  StagedSetDto,
} from '@tm/contracts';
import { ApiError } from '@tm/contracts';
import { Alert, Badge, Button, Card, Table, Td, TextField, Th } from '@tm/ui';
import Link from 'next/link';
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { AccountLabel } from '@/components/accounts/account-label';
import { GainMoney, GainPct } from '@/components/gain';
import { apiClient } from '@/lib/api-client';
import {
  asOfText,
  dollars,
  isStale,
  multipleText,
  ratioText,
  statusLine,
  statusTone,
  strategyList,
} from '@/lib/account-monitor-text';
import { formatMoney } from '@/lib/backtest-text';
import { subscribeLive } from '@/lib/live-events';
import { describeHolding, formatPrice, INCIDENT_LABELS, incidentTitle } from '@/lib/order-text';
import { Ticker } from '@/components/ticker/ticker';
import { HoldingCards } from './holding-cards';
import { HOLDING_ROW_INTERACTIVE, HoldingPositionsDialog } from './holding-positions';
import { usePhone } from '@/lib/phone';

/**
 * The account cards on Performance › Accounts (account monitoring brief
 * v0.2; N468, ADR 0139; their own tab since N483): one card per broker account, with the broker's cash,
 * equity and buying power, the orders staged against them, the runs' books
 * against the account, what options set aside, and the account's alerts. It
 * follows the account and paper/live filters and ignores From/To. Read-only:
 * it never stops, cancels or holds anything.
 */

export function useAccountMonitor(accountId: string | undefined, mode: 'paper' | 'live') {
  const [data, setData] = useState<AccountMonitorDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await apiClient.performance.accounts({ accountId, mode }));
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Accounts could not be loaded.');
    }
  }, [accountId, mode]);
  useEffect(() => {
    void load();
    return subscribeLive({ onChange: () => void load() });
  }, [load]);
  return { data, error };
}

export function AccountsSection({
  data,
  when,
}: {
  data: AccountMonitorDto;
  when: (iso: string) => string;
}) {
  const id = useId();
  if (data.cards.length === 0 && data.builtIn.length === 0) return null;
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="sr-only">
        Accounts
      </h2>
      {data.cards.length > 1 && <SummaryStrip cards={data.cards} />}
      {data.cards.map((card) => (
        <AccountCard key={card.accountId} card={card} when={when} />
      ))}
      {data.builtIn.map((b) => (
        <p key={b.accountId} className="text-sm text-ink-muted">
          {b.nickname}: {b.runs} {b.runs === 1 ? 'run' : 'runs'}, {dollars(b.books)} of books,{' '}
          {dollars(b.staged)} staged.
        </p>
      ))}
    </section>
  );
}

/** "All accounts": one line per account, paper and live never summed (§2). */
function SummaryStrip({ cards }: { cards: AccountMonitorCardDto[] }) {
  return (
    <Card aria-label="All accounts" className="p-3">
      <ul className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((c) => (
          <li key={c.accountId} className="flex flex-wrap items-baseline gap-x-2">
            <a href={`#account-${c.accountId}`} className="underline">
              <AccountLabel name={c.nickname} mode={c.mode} />
            </a>
            <span className="text-content">
              {c.broker.equity ? `${dollars(c.broker.equity)} equity` : 'not reported'}
            </span>
            {c.gain.total && (
              <span className="whitespace-nowrap" title={gainHint(c.gain, 'total')}>
                <GainMoney value={c.gain.total.amount} /> <GainPct value={c.gain.total.pct} />
              </span>
            )}
            <StatusBadge card={c} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

function StatusBadge({ card }: { card: AccountMonitorCardDto }) {
  if (card.halt) return <Badge tone="danger">Halted</Badge>;
  if (card.coverage.verdict === 'short')
    return <Badge tone="warn">Short by {dollars(card.coverage.shortBy)}</Badge>;
  if (card.coverage.verdict === 'covered' && card.staged.readyOpening.orders > 0)
    return <Badge tone="ok">Covered</Badge>;
  return null;
}

const TONE_CLASS = {
  neutral: '',
  warn: 'border-warn/50',
  danger: 'border-danger/50',
} as const;

function AccountCard({
  card,
  when,
}: {
  card: AccountMonitorCardDto;
  when: (iso: string) => string;
}) {
  const tone = statusTone(card);
  const b = card.broker;
  const stale = isStale(b.asOf);
  return (
    <Card
      id={`account-${card.accountId}`}
      aria-label={card.nickname}
      className={`space-y-3 ${TONE_CLASS[tone]}`}
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <AccountLabel name={card.nickname} mode={card.mode} className="font-semibold" />
        <span className="text-xs text-ink-muted">{card.maskedExternalId}</span>
        {/* Above 2× is the rule "Exposure above 2× equity" now (D1, N613); Margin stays a badge. */}
        {card.exposure.level !== 'cash' && <Badge tone="neutral">Margin</Badge>}
        <StatusBadge card={card} />
      </div>
      <p className={tone === 'neutral' ? 'text-sm' : 'text-sm font-medium'} role="status">
        {statusLine(card, when)}
      </p>
      <p className="text-xs text-ink-muted">
        Broker figures {asOfText(b.asOf, when)}
        {stale && b.asOf ? '. They are older than the regular refresh.' : '.'}
      </p>

      {card.alerts.length > 0 && (
        <ul className="space-y-1">
          {card.alerts.map((a) => (
            <li key={a.id}>
              <Alert
                tone={
                  a.kind === 'account_daily_loss' ||
                  a.kind === 'account_drawdown' ||
                  a.band === 'hard'
                    ? 'danger'
                    : 'warn'
                }
              >
                <strong>
                  {a.kind in INCIDENT_LABELS
                    ? incidentTitle({
                        kind: a.kind as keyof typeof INCIDENT_LABELS,
                        details: a.details,
                        band: a.band,
                      })
                    : 'Alert'}
                  :
                </strong>{' '}
                {a.summary}
              </Alert>
            </li>
          ))}
        </ul>
      )}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
        <Figure label="Broker cash" value={b.cash} />
        <Figure
          label="App cash"
          value={card.appCash?.value ?? null}
          hint={
            card.appCash
              ? `The app's own cash from its fills, fees and corrections, ${when(card.appCash.asOf)}`
              : 'No valuation yet'
          }
        />
        <Figure label="Equity" value={b.equity} />
        <GainFigure label="Gain since start" gain={card.gain} which="total" />
        <GainFigure label="Gain today" gain={card.gain} which="today" />
        <Figure label="Buying power" value={b.buyingPower} hint="What the broker will accept now" />
        {b.optionsBuyingPower !== null && (
          <Figure label="Options buying power" value={b.optionsBuyingPower} />
        )}
        <Figure label="Long" value={b.longMarketValue} />
        <Figure label="Short" value={b.shortMarketValue} />
        <Figure
          label="Exposure"
          text={
            multipleText(card.exposure.multiple)
              ? `${multipleText(card.exposure.multiple)} equity`
              : '—'
          }
        />
        <Figure
          label="Account limit"
          text={card.maxExposure ? dollars(card.maxExposure) : 'None set'}
        />
      </dl>

      <Holdings card={card} when={when} />
      <Coverage card={card} />
      <Books card={card} />
      {card.reservations.items.length > 0 && <Reservations card={card} />}
      <Reconciliation card={card} when={when} />
      <BrokerFees card={card} />
      <Corrections card={card} when={when} />

      <Detail title="Broker detail">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
          <Figure
            label="Reg T buying power"
            value={b.regtBuyingPower}
            hint="The overnight figure"
          />
          <Figure label="Initial margin" value={b.initialMargin} />
          <Figure label="Maintenance margin" value={b.maintenanceMargin} />
          <Figure label="Last equity" value={b.lastEquity} hint="At the last close" />
        </dl>
      </Detail>
      <p className="text-xs">
        <Link href="/settings/accounts" className="underline">
          Set account limit
        </Link>
        : the account&apos;s max exposure holds back new Entry orders once reached, in the order
        they come, without pausing runs. This view never holds an order itself.
      </p>
    </Card>
  );
}

/** What a gain is measured against, for its hover text (N689). */
export function gainHint(gain: AccountMonitorCardDto['gain'], which: 'total' | 'today'): string {
  if (which === 'today') {
    return gain.today
      ? `The broker's equity now against ${formatMoney(gain.today.base)} at the last close`
      : "The broker hasn't reported equity at the last close yet";
  }
  return gain.total
    ? `The broker's equity now against the starting figure ${formatMoney(gain.total.base)}, with its corrections${gain.total.since ? `, since ${gain.total.since}` : ''}`
    : 'No starting figure yet: it is set at the first valuation';
}

/** An account gain as "+$1,234.56 +1.23%" (N689). */
function GainFigure({
  label,
  gain,
  which,
}: {
  label: string;
  gain: AccountMonitorCardDto['gain'];
  which: 'total' | 'today';
}) {
  const g = gain[which];
  return (
    <div title={gainHint(gain, which)}>
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="whitespace-nowrap">
        {g ? (
          <>
            <GainMoney value={g.amount} /> <GainPct value={g.pct} />
          </>
        ) : (
          <span className="text-ink-muted">—</span>
        )}
      </dd>
    </div>
  );
}

function Figure({
  label,
  value,
  text,
  hint,
}: {
  label: string;
  value?: string | null;
  text?: string;
  hint?: string;
}) {
  return (
    <div title={hint}>
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="whitespace-nowrap text-content">
        {text ?? (value === null || value === undefined ? '—' : formatMoney(value))}
      </dd>
    </div>
  );
}

function Detail({ title, children, open }: { title: string; children: ReactNode; open?: boolean }) {
  return (
    <details className="rounded border border-line p-2" open={open}>
      <summary className="cursor-pointer text-sm font-medium">{title}</summary>
      <div className="mt-2 space-y-2">{children}</div>
    </details>
  );
}

function Coverage({ card }: { card: AccountMonitorCardDto }) {
  const s = card.staged;
  const c = card.coverage;
  const verdict = card.halt
    ? 'Halted: no coverage verdict while its orders are canceled.'
    : c.verdict === 'short'
      ? `Short by ${formatMoney(c.shortBy)}.${c.tail.length > 0 ? ` The last to go are ${strategyList(c.tail.map((t) => t.label))}.` : ''}`
      : c.verdict === 'covered'
        ? 'Covered: the orders not yet sent fit within the broker’s buying power.'
        : 'No verdict until the broker reports its buying power.';
  return (
    <Detail title={`Orders staged · ${verdict}`}>
      <p className="text-xs text-ink-muted">
        Values are quantity left × reference price × contract size, the account limit&apos;s basis.
        Only orders not yet sent are subtracted from buying power: the broker has already set aside
        buying power for the ones it holds.
      </p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
        <Figure
          label="Headroom"
          value={c.headroom}
          hint="Buying power less opening orders not yet sent"
        />
        {c.optionsHeadroom !== null && (
          <Figure
            label="Options headroom"
            value={c.optionsHeadroom}
            hint="Options buying power less the app's reserve for options orders not yet sent"
          />
        )}
      </dl>
      <StagedTable title="Opening orders not yet sent" set={s.readyOpening} />
      <StagedTable
        title="Opening orders already at the broker (already held by the broker)"
        set={s.workingOpening}
      />
      <StagedTable title="Closing orders (free buying power as they fill)" set={s.closing} />
      {s.scheduled > 0 && (
        <p className="text-sm">
          {s.scheduled} {s.scheduled === 1 ? 'leg' : 'legs'} scheduled, not yet priced.
        </p>
      )}
      {s.untracked && s.untracked.count > 0 ? (
        <Alert tone="warn">
          {s.untracked.count} broker {s.untracked.count === 1 ? 'order' : 'orders'} not placed by
          this app, holding about {formatMoney(s.untracked.held)}
          {s.untracked.unpriced > 0 ? ` (${s.untracked.unpriced} without an amount)` : ''}. They
          take buying power that no app total sees.
          <ul className="mt-1 list-disc pl-5 text-xs">
            {s.untracked.orders.map((o, i) => (
              <li key={i}>
                {o.side === 'buy' ? 'Buy' : 'Sell'} {o.quantity} <Ticker symbol={o.symbol} />
                {o.limitPrice ? ` at ${formatMoney(o.limitPrice)}` : ''}
                {o.held ? `, about ${formatMoney(o.held)}` : ''}
              </li>
            ))}
          </ul>
        </Alert>
      ) : s.untracked ? (
        <p className="text-xs text-ink-muted">
          Every order open at the broker was placed by this app.
        </p>
      ) : null}
    </Detail>
  );
}

function StagedTable({ title, set }: { title: string; set: StagedSetDto }) {
  if (set.orders === 0) return <p className="text-sm">{title}: none.</p>;
  return (
    <Table label={title} phoneStack>
      <thead>
        <tr>
          <Th>{title}</Th>
          <Th numeric>Orders</Th>
          <Th numeric>Value</Th>
        </tr>
      </thead>
      <tbody>
        {set.byStrategy.map((g) => (
          <tr key={g.strategyId}>
            <Td>{g.label}</Td>
            <Td numeric>{g.orders}</Td>
            <Td numeric>{formatMoney(g.total)}</Td>
          </tr>
        ))}
        <tr>
          <Td className="font-semibold">Total</Td>
          <Td numeric className="font-semibold">
            {set.orders}
          </Td>
          <Td numeric className="font-semibold">
            {formatMoney(set.total)}
          </Td>
        </tr>
      </tbody>
    </Table>
  );
}

const RUN_STATUS = {
  running: 'Running',
  paused: 'Paused',
  awaiting_confirmation: 'Awaiting confirmation',
} as const;

function Books({ card }: { card: AccountMonitorCardDto }) {
  const r = card.books;
  if (r.runs.length === 0) return null;
  const ratio = ratioText(r.ratio);
  return (
    <Detail
      title={`Books vs account · ${dollars(r.total)} across ${r.runs.length} active ${r.runs.length === 1 ? 'run' : 'runs'}${ratio ? `, ${ratio} of the account` : ''}`}
    >
      <p className="text-xs text-ink-muted">
        Each run trades its own book; the account&apos;s money is shared. Above 100% the runs can
        ask for more than the account holds. This is information, not an error.
      </p>
      <Table label="Books vs account" phoneStack>
        <thead>
          <tr>
            <Th>Run</Th>
            <Th>Status</Th>
            <Th numeric>Book cash</Th>
            <Th numeric>Book equity</Th>
            <Th numeric>% of account</Th>
            <Th numeric>Starting capital</Th>
          </tr>
        </thead>
        <tbody>
          {r.runs.map((b) => (
            <tr key={b.runtimeId}>
              <Td>{b.label}</Td>
              <Td>{RUN_STATUS[b.status]}</Td>
              <Td numeric>{formatMoney(b.cash)}</Td>
              <Td numeric>{formatMoney(b.equity)}</Td>
              <Td numeric>{b.pctOfAccount === null ? '—' : `${shownDecimal(b.pctOfAccount)}%`}</Td>
              <Td numeric>{formatMoney(b.startingCapital)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Detail>
  );
}

function Reservations({ card }: { card: AccountMonitorCardDto }) {
  const r = card.reservations;
  return (
    <Detail title={`Options reservations · ${dollars(r.total)} set aside by the app's rule`}>
      <p className="text-xs text-ink-muted">
        Set aside by the app&apos;s rule: a sold put its strike × 100, a spread its full width ×
        sets. The broker&apos;s own figure can be lower; the coverage verdict always uses the
        broker&apos;s options buying power.
      </p>
      <Table label="Options reservations" phoneStack>
        <thead>
          <tr>
            <Th>Strategy</Th>
            <Th>Holding or order</Th>
            <Th>When</Th>
            <Th numeric>Set aside by the app&apos;s rule</Th>
          </tr>
        </thead>
        <tbody>
          {r.items.map((i, n) => (
            <tr key={n}>
              <Td>{i.label}</Td>
              <Td>{i.words}</Td>
              <Td>{i.kind === 'open' ? 'Held' : 'Staged'}</Td>
              <Td numeric>{i.reserve === null ? 'No limit' : formatMoney(i.reserve)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      {r.cashAfter !== null && (
        <p className="text-sm">Cash after reservations: {formatMoney(r.cashAfter)}.</p>
      )}
    </Detail>
  );
}

function Reconciliation({
  card,
  when,
}: {
  card: AccountMonitorCardDto;
  when: (iso: string) => string;
}) {
  const r = card.reconciliation;
  if (!r) return null;
  const text = !r.flagged
    ? `The app and the broker agreed at the ${r.sessionDate} close.`
    : r.explainedByOptions
      ? `At the ${r.sessionDate} close the broker's equity differed by ${formatMoney(r.difference ?? '0')}, all of it options the app values at cost for want of a price.`
      : `At the ${r.sessionDate} close the broker's figures differed from the app's${r.difference ? ` by ${formatMoney(r.difference)}` : ''}${r.positionsDiffer > 0 ? `, and ${r.positionsDiffer} ${r.positionsDiffer === 1 ? 'holding differs' : 'holdings differ'}` : ''}. The broker's figures are the ones that count.`;
  const status =
    r.closeStatus === 'provisional'
      ? 'Provisional: the 4:00 pm read, made final from the broker’s official close before the next open.'
      : r.closeSource === 'official'
        ? 'Final: from the broker’s official close.'
        : r.closeSource === 'provisional_kept'
          ? 'Final: the broker’s official close was missed, so the 4:00 pm read stands.'
          : r.closeSource === 'caught_up'
            ? 'Close missed: the app was not running at the close, so it valued the day later at its closing prices. Holdings were not compared with the broker’s.'
            : r.closeSource === 'missed'
              ? 'Close missed: the app was not running at the close and the day’s closing prices could not be read, so the last valuation of the day stands.'
              : 'Final.';
  return (
    <div className="space-y-1">
      <p className="text-sm">
        Reconciliation: {text}{' '}
        <span className="text-xs text-ink-muted">(checked {when(r.asOf)})</span>
      </p>
      <p className="text-xs text-ink-muted">
        {status}
        {r.appCash !== null && (
          <>
            {' '}
            Cash at that close: app {formatMoney(r.appCash)}
            {r.brokerCash !== null && <>, broker {formatMoney(r.brokerCash)}</>}.
          </>
        )}
      </p>
    </div>
  );
}

const FEE_KIND: Record<string, string> = {
  reg: 'SEC fee (REG)',
  taf: 'FINRA fee (TAF)',
  cat: 'CAT fee',
  other: 'Fee',
};

/**
 * The broker's regulatory fees on the account (N541): each one charged to the
 * runs that traded that day, or marked outside the app; late ones marked as
 * catch-up so none is booked silently.
 */
function BrokerFees({ card }: { card: AccountMonitorCardDto }) {
  const f = card.fees;
  if (f.fees.length === 0) return null;
  return (
    <Detail
      title={`Broker fees · ${formatMoney(f.charged)} charged to runs${Number(f.outside) > 0 ? ` · ${formatMoney(f.outside)} outside the app` : ''}`}
    >
      <p className="text-xs text-ink-muted">
        The broker charges an SEC fee on each day&apos;s sells and a CAT fee per trade, posted the
        next morning. Each is charged to the runs that traded that day: the SEC fee by what each
        sell brought in, the CAT fee evenly across the day&apos;s fills. A fee for a day the app did
        not trade is kept here and charged to no run.
        {Number(f.caughtUp) > 0 &&
          ` ${formatMoney(f.caughtUp)} of them were recorded late, as a catch-up of fees the app had missed.`}
      </p>
      <Table label={`${card.nickname} broker fees`} phoneStack>
        <thead>
          <tr>
            <Th>Trade date</Th>
            <Th>Fee</Th>
            <Th numeric>Amount</Th>
            <Th>Charged to</Th>
          </tr>
        </thead>
        <tbody>
          {f.fees.map((x) => (
            <tr key={x.id}>
              <Td className="whitespace-nowrap">{x.tradeDate}</Td>
              <Td>
                {FEE_KIND[x.kind] ?? 'Fee'}
                {x.catchUp && (
                  <>
                    {' '}
                    <Badge tone="neutral">Catch-up</Badge>
                  </>
                )}
              </Td>
              <Td numeric>{formatMoney(x.amount)}</Td>
              <Td>
                {x.attributed ? (
                  <ul>
                    {x.charges.map((c) => (
                      <li key={c.runtimeId} className="whitespace-nowrap">
                        {c.label}: {formatMoney(c.amount)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  'Outside the app'
                )}
              </Td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <Td>Charged to runs</Td>
            <Td>{Number(f.caughtUp) > 0 ? `${formatMoney(f.caughtUp)} of it catch-up` : ''}</Td>
            <Td numeric>{formatMoney(f.charged)}</Td>
            <Td />
          </tr>
          <tr>
            <Td>Outside the app</Td>
            <Td>Charged to no run</Td>
            <Td numeric>{formatMoney(f.outside)}</Td>
            <Td />
          </tr>
          <tr className="font-medium">
            <Td>All fees</Td>
            <Td>
              {f.fees.length} {f.fees.length === 1 ? 'fee' : 'fees'}
            </Td>
            <Td numeric>{formatMoney(f.total)}</Td>
            <Td />
          </tr>
        </tfoot>
      </Table>
      {f.byRun.length > 0 && (
        <Table label={`${card.nickname} broker fees by run`} phoneStack>
          <thead>
            <tr>
              <Th>Run</Th>
              <Th numeric>Charged</Th>
              <Th numeric>Of which catch-up</Th>
            </tr>
          </thead>
          <tbody>
            {f.byRun.map((r) => (
              <tr key={r.runtimeId}>
                <Td>{r.label}</Td>
                <Td numeric>{formatMoney(r.amount)}</Td>
                <Td numeric>{formatMoney(r.caughtUp)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Detail>
  );
}

/**
 * Corrections to the starting figure (N542, ADR 0149): money that moved at
 * the broker outside the app's ledger, recorded by the owner with a date and
 * a label. Each one is listed; none is ever made silently.
 */
function Corrections({
  card,
  when,
}: {
  card: AccountMonitorCardDto;
  when: (iso: string) => string;
}) {
  const id = useId();
  const [added, setAdded] = useState<AccountAdjustmentDto[]>([]);
  const [effectiveDate, setEffectiveDate] = useState('');
  const [amount, setAmount] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = [
    ...added.filter((a) => !card.adjustments.some((b) => b.id === a.id)),
    ...card.adjustments,
  ];
  const total = rows.reduce((t, r) => t + Number(r.amount), 0);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const row = await apiClient.accounts.addAdjustment(card.accountId, {
        effectiveDate,
        amount: amount.trim(),
        label,
      });
      setAdded((a) => [row, ...a]);
      setEffectiveDate('');
      setAmount('');
      setLabel('');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The correction could not be recorded.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Detail
      title={`Starting-figure corrections · ${rows.length === 0 ? 'none' : `${rows.length} · ${formatMoney(total.toFixed(2))}`}`}
    >
      <p className="text-xs text-ink-muted">
        When money moved at the broker outside the app (holdings the account had before the
        app&apos;s first valuation, trades placed by hand), the app&apos;s equity and the
        broker&apos;s part by that amount for good. A correction records it with a date and a label,
        and counts in every close from that date on.
      </p>
      {rows.length > 0 && (
        <Table label={`${card.nickname} starting-figure corrections`} phoneStack>
          <thead>
            <tr>
              <Th>From</Th>
              <Th numeric>Amount</Th>
              <Th>What it is</Th>
              <Th>Recorded</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <Td className="whitespace-nowrap">{r.effectiveDate}</Td>
                <Td numeric>
                  <GainMoney value={r.amount} />
                </Td>
                <Td>{r.label}</Td>
                <Td className="whitespace-nowrap">{when(r.recordedAt)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <form
        className="grid gap-2 sm:grid-cols-[10rem_8rem_1fr_auto] sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <TextField
          label="From session"
          name={`${id}-date`}
          type="date"
          required
          value={effectiveDate}
          onChange={(e) => setEffectiveDate(e.target.value)}
        />
        <TextField
          label="Amount ($)"
          name={`${id}-amount`}
          inputMode="decimal"
          placeholder="-1.83"
          required
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        <TextField
          label="What it is"
          name={`${id}-label`}
          required
          minLength={3}
          maxLength={300}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <Button type="submit" disabled={busy}>
          Record correction
        </Button>
      </form>
      {error && <Alert tone="danger">{error}</Alert>}
    </Detail>
  );
}

const pctText = (v: string | null) => (v === null ? '' : ` (${shownDecimal(v)}%)`);

/**
 * What the account holds (N514): cash against invested, as a bar and in
 * words, then each position at its price and value. The broker's list where it
 * has reported one; the app's own holdings are set beside it, and a row where
 * they differ is flagged.
 */
function Holdings({ card, when }: { card: AccountMonitorCardDto; when: (iso: string) => string }) {
  const h = card.holdings;
  const n = h.rows.length;
  // A click on a row (a card on phones) opens its positions (N679); the ticker keeps its pop-up.
  const [shown, setShown] = useState<AccountHoldingRowDto | null>(null);
  const phone = usePhone();
  return (
    <Detail
      open
      title={`Holdings · ${h.cash === null ? 'cash not reported' : `${dollars(h.cash)} cash${pctText(h.cashPct)}`} · ${dollars(h.long)} long${pctText(h.longPct)}${Number(h.short) !== 0 ? ` · ${dollars(h.short)} short${pctText(h.shortPct)}` : ''} · ${n} ${n === 1 ? 'position' : 'positions'}`}
    >
      <CompositionBar holdings={h} />
      <p className="text-xs text-ink-muted">
        {h.source === 'broker'
          ? `The broker's positions ${h.asOf ? `as of ${when(h.asOf)}` : ''}, at the broker's price and value. "App's fills" is what this app's own fills hold on the account, across every run.`
          : "The broker hasn't reported its positions yet, so these are the app's own holdings from its fills, at the latest valuation prices."}
        {h.unpriced > 0
          ? ` ${h.unpriced} ${h.unpriced === 1 ? 'position has' : 'positions have'} no price yet and ${h.unpriced === 1 ? 'is' : 'are'} left out of the totals.`
          : ''}
      </p>
      {h.differences > 0 && (
        <Alert tone="warn">
          {h.differences} {h.differences === 1 ? 'holding differs' : 'holdings differ'} between the
          broker and the app&apos;s own fills. The broker&apos;s figures are the ones that count.
        </Alert>
      )}
      {n === 0 ? (
        <p className="text-sm">No positions: the account is all cash.</p>
      ) : phone ? (
        // On a phone the holdings are cards, as on Home (N690).
        <HoldingCards rows={h.rows} label={`${card.nickname} holdings`} onOpen={setShown} />
      ) : (
        <Table label={`${card.nickname} holdings`} phoneStack>
          <thead>
            <tr>
              <Th>Instrument</Th>
              <Th numeric>Position</Th>
              <Th numeric>Avg cost</Th>
              <Th numeric>Price</Th>
              <Th numeric>Value</Th>
              <Th numeric>Gain $</Th>
              <Th numeric>Gain %</Th>
              <Th numeric>% of account</Th>
              {h.source === 'broker' && <Th numeric>App&apos;s fills</Th>}
            </tr>
          </thead>
          <tbody>
            {h.rows.map((r) => (
              <tr
                key={`${r.instrumentId ?? ''}:${r.symbol}`}
                tabIndex={0}
                title={`Click to see which strategies hold ${r.symbol}`}
                className="cursor-pointer hover:bg-surface-2"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest(HOLDING_ROW_INTERACTIVE)) return;
                  setShown(r);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && e.target === e.currentTarget) setShown(r);
                }}
              >
                <Td>
                  <Ticker symbol={r.symbol}>
                    <span title={r.symbol}>{r.words}</span>
                  </Ticker>
                </Td>
                <Td numeric>{describeHolding(r.quantity)}</Td>
                <Td numeric>{formatPrice(r.averageCost)}</Td>
                <Td numeric>
                  <span title={r.priceAt ? `Price ${when(r.priceAt)}` : undefined}>
                    {formatPrice(r.price)}
                  </span>
                </Td>
                <Td numeric>{r.value === null ? '—' : formatMoney(r.value)}</Td>
                <Td numeric sortValue={r.unrealized === null ? undefined : Number(r.unrealized)}>
                  <GainMoney value={r.unrealized} />
                </Td>
                <Td
                  numeric
                  sortValue={r.unrealizedPct === null ? undefined : Number(r.unrealizedPct)}
                >
                  <GainPct value={r.unrealizedPct} />
                </Td>
                <Td numeric>{r.pctOfEquity === null ? '—' : `${shownDecimal(r.pctOfEquity)}%`}</Td>
                {h.source === 'broker' && (
                  <Td numeric>
                    {r.differs ? (
                      <Badge tone="warn">{describeHolding(r.appQuantity)}</Badge>
                    ) : (
                      <span className="text-ink-muted">Same</span>
                    )}
                  </Td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <HoldingPositionsDialog
        accountId={card.accountId}
        holding={shown}
        source={h.source}
        onClose={() => setShown(null)}
        when={when}
      />
    </Detail>
  );
}

/** Cash, long and short as shares of the account, side by side. */
export function CompositionBar({ holdings: h }: { holdings: AccountHoldingsDto }) {
  const cash = Math.max(Number(h.cashPct ?? 0), 0);
  const long = Math.max(Number(h.longPct ?? 0), 0);
  const short = Math.abs(Number(h.shortPct ?? 0));
  const total = cash + long + short;
  if (h.equity === null || total <= 0) return null;
  const part = (v: number) => `${(v / total) * 100}%`;
  return (
    <div
      role="img"
      aria-label={`Cash ${shownDecimal(h.cashPct)}%, long ${shownDecimal(h.longPct)}%${short > 0 ? `, short ${short.toFixed(2)}%` : ''} of ${dollars(h.equity)} equity`}
      className="space-y-1"
    >
      <div className="flex h-3 w-full overflow-hidden rounded bg-line">
        <div className="bg-ink-muted/40" style={{ width: part(cash) }} />
        <div className="bg-accent" style={{ width: part(long) }} />
        {short > 0 && <div className="bg-warn" style={{ width: part(short) }} />}
      </div>
      <p className="flex flex-wrap gap-x-4 text-xs">
        <span>
          <span className="mr-1 inline-block h-2 w-2 rounded-sm bg-ink-muted/40" />
          Cash {h.cash === null ? '—' : formatMoney(h.cash)}
          {pctText(h.cashPct)}
        </span>
        <span>
          <span className="mr-1 inline-block h-2 w-2 rounded-sm bg-accent" />
          Long {formatMoney(h.long)}
          {pctText(h.longPct)}
        </span>
        {short > 0 && (
          <span>
            <span className="mr-1 inline-block h-2 w-2 rounded-sm bg-warn" />
            Short {formatMoney(h.short)}
            {pctText(h.shortPct)}
          </span>
        )}
        <span className="text-ink-muted">of {formatMoney(h.equity)} equity</span>
      </p>
    </div>
  );
}
