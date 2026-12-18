import { shownDecimal } from '@tm/domain';
import {
  formatDateTime,
  netPriceText,
  nyDate,
  type CycleTimeline,
  type DisplayPreferences,
  type TimelineEvent,
  type TradeOrder,
} from '@tm/domain';
import { Badge, Card, Table, Td, Th, type Tone } from '@tm/ui';
import Link from 'next/link';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import { executionPath } from '@/lib/execution-tabs';
import { setHeadline, type HeldSet } from '@/lib/options-execution';
import { Ticker } from '@/components/ticker/ticker';

/**
 * Options execution clarity (brief v0.1, N649, ADR 0175): an options process
 * strategy's execution reads answer first. Layer 1 the trade summary, Layer 2
 * what is held set by set, Layer 3 each cycle's trade story in time order,
 * Layer 4 the orders the broker got. Status words follow the brief's §4:
 * orders Working / Filled / Canceled / Rejected, legs and positions Held,
 * cycles Running / Closed; "Open" is never a status here.
 */

const time = (iso: string, prefs: DisplayPreferences) =>
  formatDateTime(iso, prefs, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const dayTime = (iso: string, prefs: DisplayPreferences) =>
  formatDateTime(iso, prefs, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
const dayText = (day: string) =>
  new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${day}T12:00:00Z`));

export interface SummaryRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  status: 'running' | 'paused';
  sets: HeldSet[];
  /** "profit target 50% · time close 7 days before expiry". */
  closesOn: string[];
  nextDecision: string | null;
  cash: string;
  equity: string;
  pnl: string;
  /** Holdings without a price: equity leaves them out. */
  unmarked: number;
  /** Holdings priced from the broker's last report (N513). */
  brokerPriced: number;
  /** The latest decision's line, when nothing is held. */
  lastDecision: string | null;
}

/** "Now worth": the stored marks' sum, or why there is none. */
function worthText(s: HeldSet, prefs: DisplayPreferences): string {
  if (s.currentValue === null) return 'Current value: not priced (no price for its contracts)';
  const close = s.closeNet
    ? ` (closing it would take a $${s.closeNet.amount} ${s.closeNet.kind})`
    : '';
  const from = s.pricedAt
    ? `, at ${s.brokerPriced ? "the broker's prices from" : 'prices from'} ${dayTime(s.pricedAt, prefs)}`
    : '';
  return `Current value ${formatSignedMoney(s.currentValue)}${close}; open P/L ${formatSignedMoney(s.openPl ?? '0')}${from}`;
}

function maxLossText(s: HeldSet): string | null {
  // Yong's decision A: after the fill, where the set's width is stored.
  if (s.maxLossAfterFill) return `Max loss ${formatMoney(s.maxLossAfterFill)}`;
  if (!s.maxLossAtPricing) return null;
  const net = s.maxLossAtPricing.net;
  const on = net
    ? ` on a $${Math.abs(Number(net)).toFixed(2)} ${Number(net) <= 0 ? 'credit' : 'debit'}`
    : '';
  return `Max loss ${formatMoney(s.maxLossAtPricing.dollars)} (at pricing${on})`;
}

/** Layer 1: one plain block per run, always at the top (§3). */
export function TradeSummary({
  runs,
  prefs,
}: {
  runs: readonly SummaryRun[];
  prefs: DisplayPreferences;
}) {
  if (runs.length === 0) return null;
  return (
    <section aria-labelledby="trade-summary-heading" className="mb-6">
      <h2 id="trade-summary-heading" className="section-title">
        Trade summary
      </h2>
      <div className="mt-2 space-y-3">
        {runs.map((r) => (
          <Card key={r.runtimeId} className="space-y-2 text-sm">
            <p className="flex flex-wrap items-center gap-2">
              <AccountLabel name={r.accountName} mode={r.accountMode} oneLine />
              <Badge tone={r.status === 'paused' ? 'warn' : 'ok'}>
                {r.status === 'paused' ? 'Paused' : 'Running'}
              </Badge>
              <span className="text-ink-muted">
                Cash {formatMoney(r.cash)} · Equity {formatMoney(r.equity)} (
                <Signed value={r.pnl}>{formatSignedMoney(r.pnl)}</Signed> since Start)
                {r.brokerPriced > 0 ? ", options at the broker's last prices" : ''}
                {r.unmarked > 0 ? ', leaving out holdings with no price' : ''}
              </span>
            </p>
            {r.sets.length === 0 ? (
              <p className="text-content">
                Holds nothing now.{r.lastDecision ? ` ${r.lastDecision}` : ''}
              </p>
            ) : (
              r.sets.map((s) => (
                <p key={s.key} className="text-content text-prose">
                  <span className="font-semibold">{setHeadline(s)}</span>
                  {s.entry
                    ? ` — ${s.entry.kind === 'credit' ? 'sold' : 'bought'} for a $${s.entry.amount} ${s.entry.kind} (${formatSignedMoney(s.entry.dollars)})${s.entry.at ? ` on ${dayTime(s.entry.at, prefs)}` : ''}.`
                    : '.'}{' '}
                  {worthText(s, prefs)}. {maxLossText(s) ? `${maxLossText(s)}.` : ''}
                </p>
              ))
            )}
            {r.sets.length > 0 && r.closesOn.length > 0 && (
              <p>
                <span className="font-medium">Closes on:</span> {r.closesOn.join(' · ')}
                {r.sets.some((s) => s.expiry) ? ' · expiry' : ''}.
              </p>
            )}
            {r.nextDecision && (
              <p>
                <span className="font-medium">Next decision:</span> {dayTime(r.nextDecision, prefs)}
                .
              </p>
            )}
          </Card>
        ))}
      </div>
    </section>
  );
}

/** Layer 2: one primary row per set, its legs nested under it (§3). */
export function SetPositions({
  runs,
  prefs,
}: {
  runs: readonly {
    runtimeId: string;
    accountName: string;
    accountMode: 'paper' | 'live';
    sets: HeldSet[];
  }[];
  prefs: DisplayPreferences;
}) {
  return (
    <section aria-labelledby="set-positions-heading" className="mb-6">
      <h2 id="set-positions-heading" className="section-title">
        Positions
      </h2>
      {runs.length === 0 && (
        <p className="mt-2 text-sm text-ink-muted">No run, so nothing held by this strategy.</p>
      )}
      <div className="mt-2 space-y-3">
        {runs.map((r) => (
          <Card key={r.runtimeId} className="space-y-2">
            {runs.length > 1 && <AccountLabel name={r.accountName} mode={r.accountMode} />}
            <Table label="Positions held, set by set" sortable={false} phoneStack>
              <thead>
                <tr>
                  <Th>Set / leg</Th>
                  <Th>Status</Th>
                  <Th numeric>Quantity</Th>
                  <Th numeric>Entry</Th>
                  <Th numeric>Current value</Th>
                  <Th numeric>Open P/L</Th>
                  <Th numeric>Max profit / max loss</Th>
                </tr>
              </thead>
              <tbody>
                {r.sets.length === 0 && (
                  <tr>
                    <Td className="text-ink-muted">Holds nothing: all cash</Td>
                    <Td />
                    <Td numeric />
                    <Td numeric />
                    <Td numeric />
                    <Td numeric />
                    <Td numeric />
                  </tr>
                )}
                {r.sets.flatMap((s) => [
                  <tr key={s.key} className="font-medium">
                    <Td>
                      {s.structure}
                      <div className="text-xs font-normal text-ink-muted">
                        <Ticker symbol={s.underlying} /> {s.strikes}
                        {s.expiry ? ` · exp ${dayText(s.expiry)}` : ''}
                        {s.dte !== null ? ` · ${s.dte} DTE` : ''}
                      </div>
                    </Td>
                    <Td>
                      <Badge tone="info" icon={false}>
                        Held
                      </Badge>
                    </Td>
                    <Td numeric>
                      {s.legs.length > 1
                        ? `${s.quantity} set${s.quantity === '1' ? '' : 's'}`
                        : s.quantity}
                    </Td>
                    <Td numeric>
                      {s.entry ? (
                        <>
                          Entry {s.entry.kind} ${s.entry.amount}
                          <div className="text-xs font-normal text-ink-muted">
                            {formatSignedMoney(s.entry.dollars)}
                            {s.entry.at ? ` · ${dayTime(s.entry.at, prefs)}` : ''}
                          </div>
                        </>
                      ) : (
                        '—'
                      )}
                    </Td>
                    <Td numeric>
                      {s.currentValue !== null ? (
                        <>
                          <Signed value={s.currentValue}>
                            {formatSignedMoney(s.currentValue)}
                          </Signed>
                          {s.closeNet && (
                            <div className="text-xs font-normal text-ink-muted">
                              {s.closeNet.kind} ${s.closeNet.amount} to close
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="font-normal text-ink-muted">Not priced</span>
                      )}
                    </Td>
                    <Td numeric>
                      {s.openPl !== null ? (
                        <Signed value={s.openPl}>{formatSignedMoney(s.openPl)}</Signed>
                      ) : (
                        <span className="font-normal text-ink-muted">—</span>
                      )}
                    </Td>
                    <Td numeric>
                      {s.maxProfit ? `${formatMoney(s.maxProfit)}` : '—'} /{' '}
                      {s.maxLossAfterFill
                        ? formatMoney(s.maxLossAfterFill)
                        : s.maxLossAtPricing
                          ? formatMoney(s.maxLossAtPricing.dollars)
                          : '—'}
                      {!s.maxLossAfterFill && s.maxLossAtPricing && (
                        <div className="text-xs font-normal text-ink-muted">
                          max loss at pricing
                        </div>
                      )}
                    </Td>
                  </tr>,
                  ...s.legs.map((l) => (
                    <tr key={`${s.key}-${l.words}`} className="text-sm">
                      <Td className="pl-6">
                        <span className="text-ink-muted">↳ </span>
                        {l.side} {l.words}
                      </Td>
                      <Td>
                        <Badge tone="neutral" icon={false}>
                          Held
                        </Badge>
                      </Td>
                      <Td numeric>{l.quantity}</Td>
                      <Td numeric>
                        {l.entryPrice ? `Entry price $${Number(l.entryPrice).toFixed(2)}` : '—'}
                      </Td>
                      <Td numeric>
                        {l.price && l.priceAt ? (
                          <>
                            Last price ${Number(l.price).toFixed(2)}
                            {l.marketValue !== null && (
                              <>
                                {' · '}
                                <Signed value={l.marketValue}>
                                  {formatSignedMoney(l.marketValue)}
                                </Signed>
                              </>
                            )}
                            <div className="text-xs text-ink-muted">
                              {l.brokerPriced ? "Broker's report, " : ''}
                              {l.priceStale ? 'Stale, ' : ''}
                              {dayTime(l.priceAt, prefs)}
                            </div>
                          </>
                        ) : (
                          <span className="text-ink-muted">No current price</span>
                        )}
                      </Td>
                      <Td numeric>
                        {l.openPl !== null ? (
                          <Signed value={l.openPl}>{formatSignedMoney(l.openPl)}</Signed>
                        ) : null}
                      </Td>
                      <Td numeric />
                    </tr>
                  )),
                ])}
              </tbody>
            </Table>
            {r.sets.some((s) => s.unpriced && s.expiry) && (
              <p className="text-xs text-ink-muted">
                No price for these contracts yet, from the valuation or the broker&rsquo;s report,
                so the set&rsquo;s current value and open P/L are not shown rather than guessed.
              </p>
            )}
          </Card>
        ))}
      </div>
    </section>
  );
}

const ORDER_TONE: Record<TradeOrder['status'], Tone> = {
  Working: 'info',
  Filled: 'ok',
  Canceled: 'neutral',
  Rejected: 'danger',
};

function filledLine(o: TradeOrder): string {
  const legs = o.filled
    .map((f) => `${f.verb.toLowerCase()} ${f.quantity} ${f.words} @ $${f.price}`)
    .join(', ');
  const net = o.filledNet
    ? `; net ${o.filledNet.kind} $${o.filledNet.amount} (${formatSignedMoney(o.filledDollars ?? '0')})`
    : '';
  return `Filled: ${legs}${net}.`;
}

/** An order's life: placed, each step, how it ended (§3 Layer 3). */
function OrderLife({ order: o, prefs }: { order: TradeOrder; prefs: DisplayPreferences }) {
  return (
    <ul className="mt-1 space-y-0.5 border-l border-line pl-3">
      <li>
        <span className="tabular-nums text-ink-muted">{time(o.placedAt, prefs)}</span> — Placed
        {o.placedNet ? ` at ${netPriceText(o.placedNet)}` : ''}
        {o.legs.length > 1 ? ` as one ${o.legs.length}-leg order` : ''}.
      </li>
      {o.steps.map((s) => (
        <li key={s.at}>
          <span className="tabular-nums text-ink-muted">{time(s.at, prefs)}</span> —{' '}
          {s.net
            ? `Stepped to ${netPriceText(s.net)}`
            : `Re-priced the ${s.leg?.words ?? 'leg'} leg to $${shownDecimal(s.leg?.limit)}`}
          {s.step !== null && s.steps !== null ? ` (step ${s.step} of ${s.steps})` : ''}.
        </li>
      ))}
      {o.status === 'Filled' && o.endedAt && (
        <li className="font-medium">
          <span className="tabular-nums font-normal text-ink-muted">{time(o.endedAt, prefs)}</span>{' '}
          — {filledLine(o)}
        </li>
      )}
      {(o.status === 'Canceled' || o.status === 'Rejected') && o.endedAt && (
        <li>
          <span className="tabular-nums text-ink-muted">{time(o.endedAt, prefs)}</span> —{' '}
          {o.status === 'Canceled' ? 'Canceled' : 'Rejected by the broker'}
          {o.reason ? `: ${o.reason}` : ''}.{o.filled.length === 0 ? ' Nothing filled.' : ''}
        </li>
      )}
      {o.status === 'Working' && <li className="text-ink-muted">Working at the broker now.</li>}
    </ul>
  );
}

function EventItem({ e, prefs }: { e: TimelineEvent; prefs: DisplayPreferences }) {
  const at = <span className="tabular-nums text-ink-muted">{time(e.at, prefs)}</span>;
  switch (e.kind) {
    case 'deferred':
      return (
        <li>
          {at} — <span className="font-medium">Decision deferred:</span> {e.text}.
        </li>
      );
    case 'refused':
      return (
        <li>
          {at} — <span className="font-medium">Refused before placing:</span> {e.text}.
          {e.quote ? ` ${e.quote}` : ''} Nothing was sent to the broker.
        </li>
      );
    case 'waiting':
    case 'settled':
      return (
        <li>
          {at} — {e.text}
        </li>
      );
    case 'order':
      return (
        <li>
          {at} — <span className="font-medium">{e.heading}:</span> {e.priced}
          <OrderLife order={e.order} prefs={prefs} />
        </li>
      );
  }
}

export interface TimelineCycle {
  timeline: CycleTimeline;
  seq: number;
  openedAt: string;
  closedAt: string | null;
  net: string | null;
  /** False while its entry has not filled (no cycle record yet): its story still shows. */
  entered: boolean;
}

/** Layer 3: one story per cycle, latest day open, earlier days folded (§3). */
export function TradeTimelines({
  cycles,
  prefs,
}: {
  cycles: readonly TimelineCycle[];
  prefs: DisplayPreferences;
}) {
  return (
    <section aria-labelledby="trade-timeline-heading" className="mb-6">
      <h2 id="trade-timeline-heading" className="section-title">
        Trade timeline
      </h2>
      <p className="mt-1 text-sm text-ink-muted">
        What happened, in order: each decision, every attempt that was deferred or refused before
        anything reached the broker, and each order placed, re-priced and filled. Times are{' '}
        {prefs.timeZone}.
      </p>
      {cycles.length === 0 && <p className="mt-2 text-sm text-ink-muted">No cycles yet.</p>}
      <div className="mt-2 space-y-3">
        {cycles.map((c) => {
          const days = new Map<string, TimelineEvent[]>();
          for (const e of c.timeline.events) {
            const d = nyDate(new Date(e.at));
            days.set(d, [...(days.get(d) ?? []), e]);
          }
          const all = [...days.entries()];
          const latest = all.at(-1);
          const earlier = all.slice(0, -1);
          return (
            <Card key={c.timeline.cycleId} className="space-y-2 text-sm">
              <p className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">Cycle {c.seq}</span>
                <Badge tone={c.closedAt || !c.entered ? 'neutral' : 'info'} icon={false}>
                  {c.closedAt ? 'Closed' : c.entered ? 'Running' : 'Not entered'}
                </Badge>
                <span className="text-ink-muted">
                  {c.entered ? 'opened' : 'nothing filled; first decided'}{' '}
                  {dayTime(c.openedAt, prefs)}
                  {c.closedAt ? `, closed ${dayTime(c.closedAt, prefs)}` : ''}
                  {c.closedAt && c.net !== null ? (
                    <>
                      {' '}
                      · Realised P/L <Signed value={c.net}>{formatSignedMoney(c.net)}</Signed>
                    </>
                  ) : null}
                </span>
              </p>
              {c.timeline.events.length === 0 && (
                <p className="text-ink-muted">No decisions recorded in this cycle yet.</p>
              )}
              {earlier.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-ink-muted">
                    Earlier days: {dayText(earlier[0]?.[0] ?? '')}
                    {earlier.length > 1 ? ` – ${dayText(earlier.at(-1)?.[0] ?? '')}` : ''} (
                    {earlier.reduce((n, [, es]) => n + es.length, 0)} events)
                  </summary>
                  {earlier.map(([day, es]) => (
                    <DayEvents key={day} day={day} events={es} prefs={prefs} />
                  ))}
                </details>
              )}
              {latest && <DayEvents day={latest[0]} events={latest[1]} prefs={prefs} />}
            </Card>
          );
        })}
      </div>
    </section>
  );
}

function DayEvents({
  day,
  events,
  prefs,
}: {
  day: string;
  events: readonly TimelineEvent[];
  prefs: DisplayPreferences;
}) {
  return (
    <div className="mt-2">
      <h3 className="text-sm font-semibold">{dayText(day)}</h3>
      <ol aria-label={`Events on ${dayText(day)}`} className="mt-1 space-y-1 text-content">
        {events.map((e, i) => (
          <EventItem key={`${e.at}-${i}`} e={e} prefs={prefs} />
        ))}
      </ol>
    </div>
  );
}

/** Layer 4: only orders the broker got, a set as one order with its net's path (§3). */
export function BrokerOrders({
  orders,
  strategyId,
  prefs,
}: {
  orders: readonly TradeOrder[];
  strategyId: string;
  prefs: DisplayPreferences;
}) {
  return (
    <section aria-labelledby="broker-orders-heading" className="mb-6">
      <h2 id="broker-orders-heading" className="section-title">
        Orders
      </h2>
      <p className="mt-1 text-sm text-ink-muted">
        Only orders sent to the broker. A set is one order; its net price is what was worked.
        Deferred and refused attempts are in the trade timeline.{' '}
        <Link href={executionPath('orders', `?strategy=${strategyId}`)} className="underline">
          Each leg&rsquo;s record in Execution › Orders
        </Link>
      </p>
      {orders.length === 0 ? (
        <p className="mt-2 text-sm text-ink-muted">No orders sent yet.</p>
      ) : (
        <Card className="mt-2">
          <Table label="Orders sent to the broker" sortable={false} phoneStack>
            <thead>
              <tr>
                <Th>Placed</Th>
                <Th>Order</Th>
                <Th>Net price path</Th>
                <Th>Status</Th>
                <Th>Filled</Th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.key}>
                  <Td className="whitespace-nowrap">{dayTime(o.placedAt, prefs)}</Td>
                  <Td>
                    <span className="font-medium">
                      {o.phase === 'entry' ? 'Opening' : 'Closing'}: {o.title}
                    </span>
                    <ul className="text-xs text-ink-muted">
                      {o.legs.map((l) => (
                        <li key={l.words}>
                          {l.direction === 'sell' ? 'Sell' : 'Buy'} {l.quantity} {l.words}
                          {o.legs.length > 1 && l.limit
                            ? ` (leg limit $${Number(l.limit).toFixed(2)})`
                            : ''}
                        </li>
                      ))}
                    </ul>
                  </Td>
                  <Td className="tabular-nums">
                    {o.placedNet
                      ? [o.placedNet, ...o.steps.flatMap((s) => (s.net ? [s.net] : []))]
                          .map((n) => `$${n.amount}`)
                          .join(' → ') + ` ${o.placedNet.kind}`
                      : '—'}
                    {o.steps.some((s) => !s.net) && (
                      <div className="text-xs text-ink-muted">
                        {o.steps.filter((s) => !s.net).length === 1
                          ? 'then 1 leg re-priced on its own'
                          : `then ${o.steps.filter((s) => !s.net).length} legs re-priced on their own`}
                      </div>
                    )}
                  </Td>
                  <Td>
                    <Badge tone={ORDER_TONE[o.status]}>{o.status}</Badge>
                    {o.reason && <div className="text-xs text-ink-muted">{o.reason}</div>}
                  </Td>
                  <Td>
                    {o.status === 'Filled' && o.filledNet && o.endedAt ? (
                      <>
                        Net {o.filledNet.kind} ${o.filledNet.amount} (
                        {formatSignedMoney(o.filledDollars ?? '0')})
                        <div className="text-xs text-ink-muted">{dayTime(o.endedAt, prefs)}</div>
                      </>
                    ) : (
                      '—'
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </section>
  );
}
