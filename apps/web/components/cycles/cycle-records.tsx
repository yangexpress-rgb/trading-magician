'use client';

import type { OrderRowDto, PerformanceTradeDto } from '@tm/contracts';
import { formatDateTime, nyDate, type DisplayPreferences } from '@tm/domain';
import { Alert, Badge, Button, Dialog, Table, Td, Th } from '@tm/ui';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatDay, formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import {
  CAMPAIGN_END,
  assetText,
  daysHeldText,
  entryPrice,
  entryQuantityText,
  entryText,
  exitPrice,
  exitQuantityText,
  exitText,
  optionReturnLines,
  reasonText,
  recordStatus,
  signedPriceText,
  singleInstrument,
  structureText,
  totalCost,
  totalProceeds,
} from '@/lib/cycle-records';
import { formatPrice, ORDER_STATE, PHASE_LABELS } from '@/lib/order-text';
import { SIDE_LABELS } from '@/lib/strategy-text';

/**
 * One live cycle record per row (cycle-records brief v0.2 §3.1): what was
 * traded, entry and exit with their fills, days held, net P/L, return and how
 * it ended (§3.2). Used by the strategy page's Trades, Execution › Cycles and
 * Performance › Trades, all from the same cycle-trades computation. Details
 * opens the whole record with the cycle's own orders.
 */
export function CycleRecords({
  trades,
  when,
  label = 'Trades',
  showStrategy = true,
  showRun = true,
  prefs,
  page,
  pageSize,
}: {
  trades: PerformanceTradeDto[];
  /** Shown a page at a time: every cycle is here, sorted as a whole, then paged by the table. */
  page?: number | undefined;
  pageSize?: number | undefined;
  when: (iso: string | null) => string;
  /** The viewer's zone and locale, for the Entry and Exit date and time columns. */
  prefs: DisplayPreferences;
  label?: string;
  /** Number and strategy name columns; off on a strategy's own page. */
  showStrategy?: boolean;
  /** The run and account each cycle belongs to. */
  showRun?: boolean;
}) {
  const [open, setOpen] = useState<PerformanceTradeDto | null>(null);
  return (
    <>
      <Table label={label} phoneStack page={page} pageSize={pageSize}>
        <thead>
          <tr>
            {showStrategy && <Th>Number</Th>}
            {showStrategy && <Th>Strategy</Th>}
            <Th numeric>Version</Th>
            <Th numeric>Cycle</Th>
            {showRun && <Th>Run started</Th>}
            {showRun && <Th>Account</Th>}
            <Th>Asset</Th>
            <Th numeric>Entry quantity</Th>
            <Th>Entry date</Th>
            <Th>Entry time</Th>
            <Th numeric>Entry price</Th>
            <Th numeric>Exit quantity</Th>
            <Th>Exit date</Th>
            <Th>Exit time</Th>
            <Th numeric>Exit price</Th>
            <Th numeric>Held</Th>
            <Th numeric>Fees</Th>
            <Th numeric>Net P/L</Th>
            <Th numeric>Return</Th>
            <Th>Reason</Th>
            <Th>
              <span className="sr-only">Details</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => {
            const inPrice = entryPrice(t);
            const outPrice = exitPrice(t);
            const reason = reasonText(t);
            return (
              <tr key={t.cycleId}>
                {showStrategy && (
                  <Td className="whitespace-nowrap font-mono text-xs">{t.strategyNumber ?? '—'}</Td>
                )}
                {showStrategy && (
                  <Td sortValue={t.strategyName} className="font-medium">
                    <div
                      className="max-w-[16rem] truncate whitespace-nowrap"
                      title={t.strategyName}
                    >
                      {t.strategyName}
                    </div>
                  </Td>
                )}
                <Td numeric sortValue={t.versionNo}>
                  {t.versionNo}
                </Td>
                <Td numeric sortValue={t.seq}>
                  {t.seq}
                </Td>
                {showRun && (
                  <Td sortValue={t.runStartedAt} className="whitespace-nowrap">
                    {formatDay(nyDate(new Date(t.runStartedAt)))}
                  </Td>
                )}
                {showRun && (
                  <Td sortValue={t.legs[0]?.accountName ?? ''}>
                    <div
                      className="max-w-[14rem] truncate whitespace-nowrap"
                      title={t.legs[0]?.accountName}
                    >
                      {t.legs[0] ? (
                        <AccountLabel name={t.legs[0].accountName} mode={t.mode} oneLine />
                      ) : (
                        '—'
                      )}
                    </div>
                  </Td>
                )}
                <Td className="text-content">
                  <div>{t.option?.underlying ?? assetText(t)}</div>
                  {t.option && (
                    <div className="whitespace-nowrap text-xs text-ink-muted">
                      {structureText(t.option)}
                    </div>
                  )}
                </Td>
                <Td numeric className="whitespace-nowrap text-content">
                  {entryQuantityText(t)}
                </Td>
                <Td sortValue={t.openedAt} className="whitespace-nowrap">
                  {dateText(t.openedAt, prefs)}
                </Td>
                <Td sortValue={t.openedAt} className="whitespace-nowrap">
                  {timeText(t.openedAt, prefs)}
                </Td>
                <Td numeric sortValue={inPrice ?? ''} className="whitespace-nowrap">
                  <PriceCell price={inPrice} />
                </Td>
                <Td numeric className="whitespace-nowrap text-content">
                  <ExitQuantityCell trade={t} />
                </Td>
                <Td sortValue={t.closedAt ?? ''} className="whitespace-nowrap">
                  {dateText(t.closedAt, prefs)}
                </Td>
                <Td sortValue={t.closedAt ?? ''} className="whitespace-nowrap">
                  {timeText(t.closedAt, prefs)}
                </Td>
                <Td numeric sortValue={outPrice ?? ''} className="whitespace-nowrap">
                  <PriceCell price={outPrice} />
                </Td>
                <Td numeric sortValue={t.daysHeld} className="whitespace-nowrap">
                  {daysHeldText(t.daysHeld)}
                </Td>
                <Td
                  numeric
                  sortValue={t.fees === null ? '' : Number(t.fees)}
                  className="whitespace-nowrap"
                >
                  {t.fees === null ? (
                    <span className="text-ink-muted">—</span>
                  ) : (
                    formatMoney(t.fees)
                  )}
                </Td>
                <Td
                  numeric
                  sortValue={t.net === null ? '' : Number(t.net)}
                  className="whitespace-nowrap"
                >
                  <NetCell trade={t} />
                </Td>
                <Td numeric sortValue={t.returnPct === null ? '' : Number(t.returnPct)}>
                  <ReturnCell trade={t} />
                </Td>
                <Td sortValue={reason}>
                  <div className="max-w-[14rem] truncate whitespace-nowrap" title={reason}>
                    {reason}
                  </div>
                </Td>
                <Td>
                  <button
                    type="button"
                    className="whitespace-nowrap text-sm underline"
                    onClick={() => setOpen(t)}
                  >
                    Details
                    <span className="sr-only">
                      {' '}
                      of {t.strategyName} cycle {t.seq}
                    </span>
                  </button>
                </Td>
              </tr>
            );
          })}
        </tbody>
      </Table>
      <CycleRecordDialog trade={open} when={when} onClose={() => setOpen(null)} />
    </>
  );
}

/** Exit quantity: what has closed so far, or Open while nothing has. */
function ExitQuantityCell({ trade: t }: { trade: PerformanceTradeDto }) {
  const qty = exitQuantityText(t);
  if (t.closedAt !== null) return <>{qty ?? '—'}</>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <Badge tone="info">Open</Badge>
      {qty}
    </span>
  );
}

/** Entry/Exit date and time in their own columns (Yong, 2026-12-05). */
function dateText(iso: string | null, prefs: DisplayPreferences): string {
  return iso
    ? formatDateTime(iso, prefs, { year: 'numeric', month: 'short', day: 'numeric' })
    : '—';
}

function timeText(iso: string | null, prefs: DisplayPreferences): string {
  return iso
    ? formatDateTime(iso, prefs, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    : '—';
}

/** A price as cash flow: money in positive, money out negative. */
function PriceCell({ price }: { price: number | null }) {
  if (price === null) return <span className="text-ink-muted">—</span>;
  return <span className="tabular-nums">{signedPriceText(price)}</span>;
}

/** Return %, on the §4.2 bases for an options cycle (credit kept, max loss, debit paid). */
function ReturnCell({ trade: t }: { trade: PerformanceTradeDto }) {
  if (t.returnPct === null) return <span className="text-ink-muted">—</span>;
  const lines = optionReturnLines(t);
  return (
    <>
      <Signed value={t.returnPct}>{formatPct(t.returnPct, true)}</Signed>
      {lines && (
        <>
          <div className="whitespace-nowrap text-xs text-ink-muted">{lines.basis}</div>
          {lines.extra.map((x) => (
            <div key={x} className="whitespace-nowrap text-xs text-ink-muted">
              {x}
            </div>
          ))}
        </>
      )}
    </>
  );
}

function NetCell({ trade: t }: { trade: PerformanceTradeDto }) {
  if (t.net === null) return <span className="text-ink-muted">—</span>;
  return (
    <>
      <Signed value={t.net}>{formatSignedMoney(t.net)}</Signed>
      {t.closedAt === null && <div className="text-xs text-ink-muted">realized so far</div>}
    </>
  );
}

/** The whole record of one cycle, with how it ended and the cycle's own orders. */
export function CycleRecordDialog({
  trade,
  when,
  onClose,
}: {
  trade: PerformanceTradeDto | null;
  when: (iso: string | null) => string;
  onClose: () => void;
}) {
  const [orders, setOrders] = useState<OrderRowDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cycleId = trade?.cycleId;

  useEffect(() => {
    if (!cycleId) return;
    let live = true;
    setOrders(null);
    setError(null);
    apiClient.orders.list({ view: 'all', cycleId, limit: 200 }).then(
      (r) => live && setOrders(r.orders),
      () => live && setError("This cycle's orders could not be loaded. Try again in a moment."),
    );
    return () => {
      live = false;
    };
  }, [cycleId]);

  const t = trade;
  const proceeds = t ? totalProceeds(t) : null;
  return (
    <Dialog
      open={t !== null}
      onClose={onClose}
      title={
        t
          ? `${t.strategyNumber ? `${t.strategyNumber} ` : ''}${t.strategyName} · cycle ${t.seq}`
          : ''
      }
      description="One cycle, Entry to Exit, from its fills. Net P/L is after every fee, as in Performance."
      size="xl"
    >
      {t && (
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <Item term="Status">
              <Badge tone={t.closedAt ? 'neutral' : 'info'}>{recordStatus(t)}</Badge>
            </Item>
            <Item term="Run">
              Run from {formatDay(nyDate(new Date(t.runStartedAt)))}, version {t.versionNo}
              {t.legs[0] ? ` · ${t.legs[0].accountName}` : ''}
            </Item>
            <Item term="Asset">{assetText(t)}</Item>
            <Item term="Held">{daysHeldText(t.daysHeld)}</Item>
            <Item term="Entry">
              {t.legs.map((l) => (
                <div key={`e-${l.legLabel}-${l.instrumentId}-${l.side}`}>
                  {l.legLabel}: {entryText(l)} = {formatMoney(l.cost)}
                </div>
              ))}
              <div className="text-xs text-ink-muted">
                First fill {when(t.openedAt)} · total cost {formatMoney(totalCost(t))}
              </div>
            </Item>
            <Item term="Exit">
              {proceeds === null ? (
                <span className="text-ink-muted">Nothing closed yet</span>
              ) : (
                <>
                  {t.legs.map((l) => {
                    const line = exitText(l);
                    return line ? (
                      <div key={`x-${l.legLabel}-${l.instrumentId}-${l.side}`}>
                        {l.legLabel}: {line} = {formatMoney(l.proceeds ?? 0)}
                      </div>
                    ) : null;
                  })}
                  <div className="text-xs text-ink-muted">
                    {t.closedAt ? `Last fill ${when(t.closedAt)}` : 'Partly closed'} · total
                    proceeds {formatMoney(proceeds)}
                  </div>
                </>
              )}
            </Item>
            <Item term="Entry price">
              {signedPriceText(entryPrice(t))}
              <span className="text-xs text-ink-muted">
                {' '}
                {singleInstrument(t) ? 'per share' : 'net per set'}, as cash flow
              </span>
            </Item>
            <Item term="Exit price">{signedPriceText(exitPrice(t))}</Item>
            <Item term="Gross P/L">
              {t.gross === null ? (
                '—'
              ) : (
                <Signed value={t.gross}>{formatSignedMoney(t.gross)}</Signed>
              )}
            </Item>
            <Item term="Fees">{t.fees === null ? '—' : formatMoney(t.fees)}</Item>
            <Item term="Net P/L">
              <NetCell trade={t} />
            </Item>
            <Item term="Return">
              {t.returnPct === null ? (
                '—'
              ) : t.option ? (
                <ReturnCell trade={t} />
              ) : (
                <>
                  <Signed value={t.returnPct}>{formatPct(t.returnPct, true)}</Signed>
                  <span className="text-xs text-ink-muted">
                    {' '}
                    of {formatMoney(t.capital)} put to work
                  </span>
                </>
              )}
            </Item>
            <Item term="How it ended">
              {t.closedAt === null ? (
                <span className="text-ink-muted">Still open</span>
              ) : (
                <>
                  <div>{reasonText(t)}</div>
                  {t.ending?.detail && (
                    <div className="text-xs text-ink-muted">{t.ending.detail}</div>
                  )}
                </>
              )}
            </Item>
          </dl>

          {t.option && <OptionStorySection story={t.option} closed={t.closedAt !== null} />}
          {t.campaigns && t.campaigns.campaigns.length > 0 && (
            <CampaignsSection campaigns={t.campaigns} when={when} />
          )}

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Orders</h3>
            {error && <Alert>{error}</Alert>}
            {!orders && !error && <p className="text-sm">Loading orders…</p>}
            {orders && orders.length === 0 && (
              <p className="text-sm text-ink-muted">No orders are stored for this cycle.</p>
            )}
            {orders && orders.length > 0 && (
              <Table label={`Cycle ${t.seq} orders`} phoneStack sortable={false}>
                <thead>
                  <tr>
                    <Th>Phase</Th>
                    <Th>Order</Th>
                    <Th>Side</Th>
                    <Th numeric>Filled / qty</Th>
                    <Th numeric>Average fill</Th>
                    <Th>Status</Th>
                    <Th>Filled</Th>
                  </tr>
                </thead>
                <tbody>
                  {[...orders]
                    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
                    .map((o) => {
                      const s = ORDER_STATE[o.state];
                      return (
                        <tr key={o.id}>
                          <Td>{PHASE_LABELS[o.phase]}</Td>
                          <Td>
                            <div className="font-medium">{o.legLabel}</div>
                            <div className="text-xs text-ink-muted">{o.symbol}</div>
                          </Td>
                          <Td>{SIDE_LABELS[o.side as keyof typeof SIDE_LABELS] ?? o.side}</Td>
                          <Td numeric>
                            {o.filledQuantity} / {o.quantity}
                          </Td>
                          <Td numeric>{o.averagePrice ? formatPrice(o.averagePrice) : '—'}</Td>
                          <Td>
                            <Badge tone={s.tone}>{s.label}</Badge>
                            {o.reason && (
                              <span className="mt-0.5 block max-w-[18rem] text-xs text-ink-muted">
                                {o.reason}
                              </span>
                            )}
                          </Td>
                          <Td className="whitespace-nowrap">
                            {o.filledAt ? when(o.filledAt) : '—'}
                          </Td>
                        </tr>
                      );
                    })}
                </tbody>
              </Table>
            )}
            <p className="text-sm">
              <Link
                className="underline"
                href={`/execution/orders?runtime=${t.runtimeId}&cycle=${t.cycleId}`}
              >
                Open these orders in Execution
              </Link>
            </p>
          </div>
        </div>
      )}
      <div className="mt-4 flex justify-end">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  );
}

/** A process cycle's campaigns (brief v0.2 §4.4), as the strategy page's Sales section splits them. */
function CampaignsSection({
  campaigns: { campaigns, unsegmented },
  when,
}: {
  campaigns: NonNullable<PerformanceTradeDto['campaigns']>;
  when: (iso: string | null) => string;
}) {
  const several = campaigns.some((c) => c.unit > 1);
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Campaigns</h3>
      <Table label="Campaigns" phoneStack sortable={false}>
        <thead>
          <tr>
            <Th>Campaign</Th>
            <Th>Started</Th>
            <Th>Ended</Th>
            <Th numeric>Sales</Th>
            <Th numeric>Total</Th>
          </tr>
        </thead>
        <tbody>
          {campaigns.map((c) => (
            <tr key={`${c.unit}-${c.seq}`}>
              <Td>{several ? `Unit ${c.unit} · ${c.seq}` : c.seq}</Td>
              <Td className="whitespace-nowrap">{when(c.openedAt)}</Td>
              <Td>
                {c.closedAt ? (
                  <>
                    <span className="whitespace-nowrap">{when(c.closedAt)}</span>
                    {c.endedBy && (
                      <span className="block text-xs text-ink-muted">
                        {CAMPAIGN_END[c.endedBy]}
                      </span>
                    )}
                  </>
                ) : (
                  <Badge tone="info">Running</Badge>
                )}
              </Td>
              <Td numeric>{c.saleIds.length}</Td>
              <Td numeric>
                <Signed value={c.total}>{formatSignedMoney(c.total)}</Signed>
              </Td>
            </tr>
          ))}
          {unsegmented && (
            <tr>
              <Td>Unit not recorded</Td>
              <Td>—</Td>
              <Td>—</Td>
              <Td numeric>{unsegmented.saleIds.length}</Td>
              <Td numeric>
                <Signed value={unsegmented.total}>{formatSignedMoney(unsegmented.total)}</Signed>
              </Td>
            </tr>
          )}
        </tbody>
      </Table>
      <p className="text-xs text-ink-muted">
        Campaign totals are option credits kept less buy-backs, plus the share leg, bought contracts
        and share trades. The strategy page's Sales section lists each sale.
      </p>
    </div>
  );
}

const NOT_RECORDED = <span className="text-ink-muted">Not recorded</span>;

/** The options trade story (brief v0.2 §§4.1, 4.3): what was traded and what it was worth when. */
function OptionStorySection({
  story: o,
  closed,
}: {
  story: NonNullable<PerformanceTradeDto['option']>;
  closed: boolean;
}) {
  const at = (p: { price: string; at: string } | null) =>
    p ? `${formatMoney(p.price)} at order time` : null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Options</h3>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <Item term="Structure">
          {o.underlying ? `${o.underlying} ${o.structure}` : o.structure}
        </Item>
        <Item term="DTE at entry">
          {o.dteAtEntry === null ? NOT_RECORDED : `${o.dteAtEntry} calendar days`}
        </Item>
        <Item term={o.kind === 'credit' ? 'Credit at entry' : 'Debit at entry'}>
          {formatMoney(Math.abs(Number(o.entryNet)))}
          <span className="text-xs text-ink-muted"> from the fills</span>
        </Item>
        <Item term="Exit cash flow">
          {o.exitNet === null ? (
            <span className="text-ink-muted">Nothing closed yet</span>
          ) : (
            <Signed value={o.exitNet}>{formatSignedMoney(o.exitNet)}</Signed>
          )}
        </Item>
        <Item term="Max loss">
          {o.maxLoss === null ? (
            NOT_RECORDED
          ) : (
            <>
              {formatMoney(o.maxLoss)}
              <span className="text-xs text-ink-muted">
                {' '}
                {o.maxLossBasis === 'debit_paid' ? 'the debit paid' : 'at order time'}
              </span>
            </>
          )}
        </Item>
        {o.cashSetAside !== null && (
          <Item term="Cash set aside">{formatMoney(o.cashSetAside)}</Item>
        )}
        <Item term="Underlying at entry">{at(o.underlyingAtEntry) ?? NOT_RECORDED}</Item>
        <Item term="Underlying at exit">
          {closed ? (
            (at(o.underlyingAtExit) ?? NOT_RECORDED)
          ) : (
            <span className="text-ink-muted">Still open</span>
          )}
        </Item>
        {o.underlyingMovePct !== null && (
          <Item term="Underlying move">
            <Signed value={o.underlyingMovePct}>{formatPct(o.underlyingMovePct, true)}</Signed>
          </Item>
        )}
        <Item term="IV percentile at entry">
          {o.ivPercentileAtEntry ? (
            <>
              {formatPct(Number(o.ivPercentileAtEntry.value).toFixed(0))}
              <span className="text-xs text-ink-muted">
                {' '}
                at order time (signal of {formatDay(o.ivPercentileAtEntry.asOf)})
              </span>
            </>
          ) : (
            NOT_RECORDED
          )}
        </Item>
      </dl>
    </div>
  );
}

function Item({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-ink-muted">{term}</dt>
      <dd className="text-content">{children}</dd>
    </div>
  );
}
