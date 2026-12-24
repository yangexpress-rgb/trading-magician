'use client';

import { ApiError, type OrderDetailDto } from '@tm/contracts';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Alert, Badge, Button, Drawer, ModeBadge } from '@tm/ui';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { decisionRows, DecisionValues } from '@/components/orders/order-decision';
import { TriggerReason } from '@/components/orders/trigger-reason';
import {
  describeEvent,
  EVENT_SOURCE_LABELS,
  formatPrice,
  ORDER_STATE,
  PHASE_LABELS,
  riskFigure,
  riskLabel,
  SOURCE_LABELS,
} from '@/lib/order-text';
import {
  describeCondition,
  describeLeg,
  ORDER_TYPE_LABELS,
  SIDE_LABELS,
  TIF_LABELS,
  TRIGGER_LABELS,
  isImmediateTrigger,
} from '@/lib/strategy-text';

const WORKING = new Set(['ready', 'submitted', 'acknowledged', 'partially_filled']);

function label<T extends Record<string, string>>(map: T, key: string): string {
  return (map as Record<string, string>)[key] ?? key;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6" aria-label={title}>
      <h3 className="text-base font-semibold">{title}</h3>
      <div className="mt-2 text-sm">{children}</div>
    </section>
  );
}

/** Label–value rows: muted label, value as content (brief v2.2 D3, N128). */
function Pairs({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 phone:grid-cols-[auto_minmax(0,1fr)]">
      {rows.map(([term, value]) => (
        <div key={term} className="contents">
          <dt className="text-ink-muted">{term}</dt>
          <dd className="text-content phone:[overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * One order's full story (§8.3): what was asked for, the rule and trigger it
 * came from, the risk check, every broker event and fill. A working order can
 * be canceled here, after a confirmation, as the person's own action (§14.3).
 */
export function OrderDrawer({
  orderId,
  version,
  prefs,
  symbols,
  onClose,
  onChanged,
}: {
  orderId: string | null;
  /** Changes whenever the list refreshes, so the open order re-reads too. */
  version: number;
  prefs: DisplayPreferences;
  symbols: Map<string, string>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<OrderDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!orderId) {
      setDetail(null);
      setConfirming(false);
      return;
    }
    let cancelled = false;
    apiClient.orders.get(orderId).then(
      (d) => {
        if (!cancelled) {
          setDetail(d);
          setError(null);
        }
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof ApiError ? e.message : 'Could not load this order.');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [orderId, version]);

  const when = (iso: string | null) =>
    iso
      ? formatDateTime(iso, prefs, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        })
      : '—';
  const symbol = (id: string) => symbols.get(id);

  async function cancel() {
    if (!detail) return;
    setBusy(true);
    try {
      setDetail(await apiClient.orders.cancel(detail.id));
      setConfirming(false);
      setError(null);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not cancel this order.');
    } finally {
      setBusy(false);
    }
  }

  const d = detail?.id === orderId ? detail : null;
  const state = d ? ORDER_STATE[d.state] : null;
  const canCancel = d && WORKING.has(d.state) && !d.cancelRequested;
  const rule = d?.sourceRule;

  return (
    <Drawer
      open={orderId !== null}
      onClose={onClose}
      title={d ? `${d.legLabel} · ${d.symbol}` : 'Order'}
      description={
        d && state ? (
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={state.tone}>{state.label}</Badge>
            <ModeBadge mode={d.mode} />
            <span>
              {PHASE_LABELS[d.phase]} · cycle {d.cycleSeq} · placed by{' '}
              {SOURCE_LABELS[d.source].toLowerCase()}
            </span>
          </span>
        ) : undefined
      }
    >
      {error && <Alert>{error}</Alert>}
      {!d && !error && <p className="text-sm">Loading the order…</p>}
      {d && (
        <>
          {d.cancelRequested && WORKING.has(d.state) && (
            <Alert tone="info">Cancel requested. Waiting for the broker to confirm.</Alert>
          )}
          {canCancel && !confirming && (
            <Button variant="danger" size="sm" onClick={() => setConfirming(true)}>
              Cancel order
            </Button>
          )}
          {canCancel && confirming && (
            <div
              role="group"
              aria-label="Confirm cancel"
              className="rounded-md border border-danger/40 bg-danger-soft p-3"
            >
              <p className="text-sm font-medium">
                Cancel this order? The strategy keeps running; this cancel is recorded as yours.
              </p>
              <div className="mt-2 flex gap-2">
                <Button variant="danger" size="sm" onClick={() => void cancel()} disabled={busy}>
                  {busy ? 'Canceling…' : 'Yes, cancel order'}
                </Button>
                <Button size="sm" onClick={() => setConfirming(false)} disabled={busy}>
                  Keep order
                </Button>
              </div>
            </div>
          )}

          {d.option && (
            <Alert tone="info">
              <span className="font-medium">Options contract: </span>
              {d.option.words}
              {d.option.quote && (
                <span className="block text-xs">
                  {d.state === 'rejected' ? 'Refused on' : 'Priced from'} a quote of{' '}
                  {quoteWords(d.option.quote)}
                </span>
              )}
              {d.option.swap && <span className="block text-xs">{d.option.swap.why}</span>}
              {d.option.expiryStep && (
                <span className="block text-xs">{d.option.expiryStep.why}</span>
              )}
              {d.option.net && <NetLine net={d.option.net} />}
              {d.option.decided && (
                <span className="block text-xs">
                  Decided while the market was closed, when the pick was {d.option.decided.words};
                  picked again at the open
                </span>
              )}
              {d.option.greeks && (
                <span className="block text-xs">
                  Strike picked by delta {d.option.greeks.delta}, from{' '}
                  {d.option.greeks.source === 'broker'
                    ? "the broker's Greeks"
                    : "the app's own Greeks (the broker gave none)"}
                </span>
              )}
              {d.option.combo && (
                <ComboLine combo={d.option.combo} refused={d.state === 'rejected'} />
              )}
              {d.option.sold && (
                <span className="block text-xs">
                  {d.option.sold.kind === 'covered_call'
                    ? "A covered call: sold against the cycle's own shares"
                    : 'A cash-secured put: most it can lose ' +
                      money(d.option.sold.maxLoss) +
                      ', cash set aside ' +
                      money(d.option.sold.buyingPower)}
                </span>
              )}
              {d.option.roll !== undefined && (
                <span className="block text-xs">Opened by roll {d.option.roll}</span>
              )}
            </Alert>
          )}
          {d.source === 'system' && (
            <Alert tone="info">
              <span className="font-medium">Why the app closed this position: </span>
              {d.closeReason ??
                'Not recorded. Safety closes placed before reasons were kept (Nov 22, 2026) have none.'}
            </Alert>
          )}
          <Section title="Order">
            <Pairs
              rows={[
                [
                  'Strategy',
                  <Link
                    key="s"
                    className="underline"
                    href={
                      d.versionNo
                        ? `/strategy-lab/${d.strategyId}/versions/${d.versionNo}`
                        : `/strategy-lab/${d.strategyId}`
                    }
                  >
                    {d.strategyNumber && (
                      <>
                        <span className="whitespace-nowrap font-mono text-xs">
                          {d.strategyNumber}
                        </span>{' '}
                      </>
                    )}
                    {d.strategyName}
                    {d.versionNo ? ` (version ${d.versionNo})` : ''}
                  </Link>,
                ],
                ['Account', d.accountName],
                ['Side', label(SIDE_LABELS, d.side)],
                ['Quantity', `${d.filledQuantity} of ${d.quantity} filled`],
                [
                  'Type',
                  `${label(ORDER_TYPE_LABELS, d.orderType)}${d.limitPrice ? `, limit ${formatPrice(d.limitPrice)}` : ''}${d.stopPrice ? `, stop ${formatPrice(d.stopPrice)}` : ''} · ${label(TIF_LABELS, d.timeInForce)}`,
                ],
                ['Average fill price', formatPrice(d.averagePrice)],
                ...referenceRows(d, when),
                ['Eligible', when(d.eligibleAt)],
                ['Submitted', when(d.submittedAt)],
                ['Filled', when(d.filledAt)],
                ...(d.reason ? ([['Reason', d.reason]] as [string, string][]) : []),
                ['Broker order', d.brokerOrderId ?? brokerOrderWords(d)],
                ['Idempotency key', <code key="k">{d.idempotencyKey}</code>],
              ]}
            />
          </Section>

          <Section title="Source rule">
            {d.source !== 'strategy' ? (
              <p>
                {d.source === 'user'
                  ? 'Placed by you to close a position after the strategy stopped.'
                  : 'Placed automatically to close what a failed multi-leg order left open.'}
              </p>
            ) : d.decision ? (
              <>
                <Pairs rows={decisionRows(d.decision, d.legLabel, d.attempt)} />
                <DecisionValues decision={d.decision} symbol={symbol} />
              </>
            ) : (
              <Pairs
                rows={[
                  [
                    'Leg',
                    rule?.plannedOrder ? describeLeg(rule.plannedOrder, symbol, 'USD') : d.legLabel,
                  ],
                  [
                    `${PHASE_LABELS[d.phase]} conditions`,
                    rule?.condition ? describeCondition(rule.condition, symbol) : '—',
                  ],
                  [
                    'Trigger',
                    rule?.trigger
                      ? isImmediateTrigger(rule.trigger)
                        ? 'Immediately'
                        : TRIGGER_LABELS[rule.trigger.mode]
                      : d.phase === 'exit'
                        ? // N742: an exit has no trigger mode; Exit when is read at each Exit check.
                          'Exit check: Exit when is read at each new close on the Check Exit schedule'
                        : '—',
                  ],
                ]}
              />
            )}
          </Section>

          {d.triggerEvent && (
            <Section
              title={
                d.phase === 'entry' ? 'Why Entry placed this order' : 'Why Exit placed this order'
              }
            >
              <TriggerReason
                event={d.triggerEvent}
                phase={d.phase === 'entry' ? 'entry' : 'exit'}
                when={when}
              />
            </Section>
          )}

          <Section title="Risk check">
            <ul className="space-y-1 text-content">
              {d.risk.checks.map((c) => (
                <li key={c.code}>
                  <span className="font-medium">{c.passed ? 'Passed' : 'Failed'}</span>{' '}
                  {riskLabel(c.code)}
                  {c.value !== undefined && c.limit !== undefined
                    ? ` (${riskFigure(c.code, c.value)} against a limit of ${riskFigure(c.code, c.limit)})`
                    : ''}
                </li>
              ))}
              {d.risk.checks.length === 0 && <li>No checks applied</li>}
            </ul>
          </Section>

          {d.fills.length > 0 && (
            <Section title="Fills">
              <ul className="space-y-1">
                {d.fills.map((f) => (
                  <li key={f.id} className="text-content">
                    {f.quantity} at {formatPrice(f.price)} · {when(f.filledAt)}
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title="Timeline">
            <ol className="space-y-2 border-l border-line pl-3">
              {d.timeline.map((e) => (
                <li key={e.seq}>
                  <p className="text-prose">{describeEvent(e)}</p>
                  <p className="text-xs text-ink-muted">
                    {when(e.providerAt ?? e.receivedAt)} ·{' '}
                    {EVENT_SOURCE_LABELS[e.source] ?? e.source}
                    {e.toState ? ` · ${ORDER_STATE[e.toState].label}` : ''}
                  </p>
                </li>
              ))}
            </ol>
          </Section>
        </>
      )}
    </Drawer>
  );
}

const money = (v: string) => '$' + v;

/** "Dec 16" for a New York date. */
const sessionWords = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

/**
 * N743 (ADR 0207): an order decided while the session was closed shows the
 * close it was decided on as its reference, and the feed's last trade at that
 * moment on its own labelled line. Older orders show their reference as stored.
 */
function referenceRows(
  d: Pick<OrderDetailDto, 'referencePrice' | 'referenceDetail'>,
  when: (iso: string | null) => string,
): [string, string][] {
  const r = d.referenceDetail;
  if (!r) return [['Reference price', formatPrice(d.referencePrice)]];
  const rows: [string, string][] = [
    [
      'Reference price',
      `${formatPrice(d.referencePrice)} · ${sessionWords(r.session)} close, the price the decision was made on`,
    ],
  ];
  if (r.lastTrade)
    rows.push([
      'Last trade at decision',
      `${formatPrice(r.lastTrade.price)} at ${when(r.lastTrade.at)} (feed's latest print; not the reference)`,
    ]);
  return rows;
}

/** An options combo leg's place in its combo (ADR 0123, Phase O2). */
type QuoteShown = { bid: string; ask: string; at: string; ageSec?: number | undefined };

/** N512: a quote as evidence: bid, ask, its spread as a % of the mid, and its age. */
function quoteWords(q: QuoteShown): string {
  const bid = Number(q.bid);
  const ask = Number(q.ask);
  const mid = (bid + ask) / 2;
  const spread =
    q.bid !== '' && q.ask !== '' && mid > 0
      ? `, spread ${(((ask - bid) / mid) * 100).toFixed(2)}% of the mid`
      : '';
  const age = q.ageSec !== undefined ? `, ${q.ageSec}s old` : '';
  return `${q.bid || 'no'} bid, ${q.ask || 'no'} ask${spread}${age}`;
}

/** N507: a credit set's net at the mids against its floor; N569: on the basis it used. */
function NetLine({
  net,
}: {
  net: {
    mid: string;
    floor: string;
    width: string;
    pct?: number | undefined;
    minCredit?: string | undefined;
  };
}) {
  const credit = -Number(net.mid);
  const shown = credit >= 0 ? `a $${credit.toFixed(2)} credit` : `a $${(-credit).toFixed(2)} debit`;
  // N805: the block's own minimum credit set this floor, not the width.
  if (net.minCredit !== undefined)
    return (
      <span className="block text-xs">
        Net at the mids {shown} a share; the block&rsquo;s minimum credit is $
        {Number(net.minCredit).toFixed(2)} a set (${Number(net.floor).toFixed(2)} a share)
      </span>
    );
  // Records from before N569 have no pct: they were all on the 20% basis.
  const pct = net.pct ?? 20;
  const of = pct === 20 ? 'the' : "the widest spread's";
  return (
    <span className="block text-xs">
      Net at the mids {shown}; floor a ${Number(net.floor).toFixed(2)} credit (the larger of $0.10
      and {pct}% of {of} ${Number(net.width).toFixed(2)} width)
    </span>
  );
}

function ComboLine({
  combo,
  refused = false,
}: {
  refused?: boolean;
  combo: {
    legs: string[];
    netLimit?: string | undefined;
    unpriced?: string | undefined;
    maxLoss?: string | undefined;
    buyingPower?: string | undefined;
    path?: string | undefined;
    quotes?: ({ words: string } & QuoteShown)[] | undefined;
  };
}) {
  const net = Number(combo.netLimit);
  // Q2: a set refused with a leg unpriced has no net; it names the leg instead.
  const priced = combo.netLimit !== undefined && !combo.unpriced;
  return (
    <span className="block text-xs">
      {combo.path === 'legs_short_first'
        ? 'Closed leg by leg, short legs bought back first, after the combo close did not go'
        : 'Part of a combo: ' +
          combo.legs.join(', ') +
          (priced
            ? ', at a net ' + (net < 0 ? 'credit' : 'debit') + ' of ' + Math.abs(net)
            : ', not priced: ' +
              (combo.unpriced ?? 'a leg') +
              ' failed the quote check, so no net was worked out')}
      {/* N570: a refused set was never placed: its figures are what it would have been. */}
      {priced &&
        combo.maxLoss &&
        (refused ? ' · most it could have lost ' : ' · most it can lose ') + money(combo.maxLoss)}
      {priced &&
        combo.buyingPower &&
        (refused ? ' · buying power it would have needed ' : ' · buying power set aside ') +
          money(combo.buyingPower)}
      {combo.quotes?.map((q) => (
        <span key={q.words} className="block">
          {q.words}: {quoteWords(q)}
        </span>
      ))}
    </span>
  );
}

/**
 * N685: why there is no broker order. A send the broker refused never made
 * one, and saying "not sent yet" of it would be wrong.
 */
export function brokerOrderWords(d: {
  state: string;
  timeline: readonly { kind: string; detail: Record<string, unknown> }[];
}): string {
  // N686: booked from the account's open batch. The net order at Alpaca is no
  // single run's, so this order has no broker order id of its own.
  const batch = d.timeline.find((e) => e.kind === 'open_batch_fill');
  if (batch) {
    const net = batch.detail.net as { brokerOrderId?: string | null } | null | undefined;
    return net?.brokerOrderId
      ? `None: filled internally at the open (the account's net order is ${net.brokerOrderId})`
      : 'None: filled internally at the open (the orders cancelled out, no broker order)';
  }
  if (d.timeline.some((e) => e.kind === 'open_batch_netted'))
    return "None: netted in the account's open batch";
  if (d.timeline.some((e) => e.kind === 'open_batch_held'))
    return "Not sent yet: held for the account's open batch at 9:27 AM ET";
  if (d.state === 'ready' && d.timeline.some((e) => e.kind === 'held_for_open'))
    return 'Not sent yet: held for the next open (options close only in market hours)';
  const failed = d.timeline.find((e) => e.kind === 'submit_failed');
  if (failed?.detail.by === 'broker') return 'None: the broker refused it when it was sent';
  if (failed?.detail.by === 'app') return 'None: the app refused it before sending';
  if (d.state === 'failed') return 'None: it was refused at send';
  if (['canceled', 'rejected', 'expired'].includes(d.state)) return 'None: never sent';
  return 'Not sent yet';
}
