import Decimal from 'decimal.js';
import { nyDate } from '../market/calendar';
import type { OptionOrderDetail } from './intent';
import type { OrderState } from './order-state';

/**
 * Options execution clarity (brief v0.1, N649, ADR 0175): one cycle's trade
 * story in order, and the broker record beside it, from records the app
 * already keeps. Presentation only: nothing here prices or values anything
 * new; every figure is a stored one (an order's limit, a re-price step's net,
 * a fill's price) or a sum of them.
 *
 * - An attempt is not an order (§2): a record the broker never got (refused or
 *   deferred before sending) is a decision event in the timeline, never an
 *   Orders row.
 * - The set is the trade (§2): the legs one pass placed together are one
 *   event and one order, headed by their net credit or debit.
 */

/** One order record as stored (order_intent + broker_order), the leg level. */
export interface TradeIntentRecord {
  id: string;
  cycleId: string;
  runtimeId: string;
  createdAt: string;
  submittedAt: string | null;
  filledAt: string | null;
  terminalAt: string | null;
  phase: 'entry' | 'exit' | 'flatten';
  legLabel: string;
  direction: 'buy' | 'sell';
  quantity: string;
  limitPrice: string | null;
  averagePrice: string | null;
  filledQuantity: string;
  state: OrderState;
  /** The broker's or the app's reason, as stored. */
  reason: string | null;
  /** The failed check's code and sentence, for a refused record. */
  riskCode: string | null;
  riskText: string | null;
  detail: OptionOrderDetail | null;
  /** The combo's client order id, shared by its legs; null for a single order. */
  groupId: string | null;
  source: string;
  closeReason: string | null;
  /** The contract (or stock) symbol and its multiplier. */
  symbol: string;
  multiplier: string;
}

/** A re-price step stored on an order's timeline (`option_reprice`). */
export interface TradeRepriceRecord {
  intentId: string;
  at: string;
  step: number | null;
  steps: number | null;
  /** The set's new net per share: positive a debit, negative a credit. */
  netLimit: string | null;
  /** A single leg's new limit. */
  limitPrice: string | null;
}

export interface TradeFillRecord {
  intentId: string;
  price: string;
  quantity: string;
  kind: string;
  filledAt: string;
}

export interface TradeRecords {
  intents: readonly TradeIntentRecord[];
  reprices: readonly TradeRepriceRecord[];
  fills: readonly TradeFillRecord[];
}

/** A net per share and what it is (§4: never a bare price for a credit). */
export interface NetPrice {
  /** Per share, two places, never negative. */
  amount: string;
  kind: 'credit' | 'debit';
}

/** "$0.71 credit". */
export function netPriceText(n: NetPrice): string {
  return `$${n.amount} ${n.kind}`;
}

/** How an order sent to the broker stands (§4 order words only). */
export type BrokerOrderStatus = 'Working' | 'Filled' | 'Canceled' | 'Rejected';

export function brokerOrderStatus(states: readonly OrderState[]): BrokerOrderStatus {
  if (states.some((s) => s === 'rejected' || s === 'failed')) return 'Rejected';
  if (states.length > 0 && states.every((s) => s === 'filled')) return 'Filled';
  if (states.some((s) => s === 'canceled' || s === 'expired')) return 'Canceled';
  // A combo with one leg filled and one not yet is still working.
  return 'Working';
}

export interface FilledLeg {
  /** "Sold", "Bought". */
  verb: 'Sold' | 'Bought';
  quantity: string;
  words: string;
  price: string;
}

export interface TradeStep {
  at: string;
  /** The set's net limit at this step; null for an older leg-by-leg re-price (no net stored). */
  net: NetPrice | null;
  /** For a leg-by-leg re-price: which leg and its new limit. */
  leg: { words: string; limit: string } | null;
  step: number | null;
  steps: number | null;
}

/** One order the broker got: a set is one order, its legs inside. */
export interface TradeOrder {
  key: string;
  cycleId: string;
  runtimeId: string;
  phase: 'entry' | 'exit' | 'flatten';
  /** "Put credit spread" for a set, the contract in words for one leg. */
  title: string;
  legs: { words: string; direction: 'buy' | 'sell'; quantity: string; limit: string | null }[];
  sets: string;
  createdAt: string;
  placedAt: string;
  /** The net (or a single leg's limit) it was placed at. */
  placedNet: NetPrice | null;
  steps: TradeStep[];
  status: BrokerOrderStatus;
  /** When it filled, was canceled or rejected; null while working. */
  endedAt: string | null;
  filled: FilledLeg[];
  /** The fills' net per share, and in dollars over every set (§4: entry credit / debit). */
  filledNet: NetPrice | null;
  filledDollars: string | null;
  reason: string | null;
}

export type TimelineEvent =
  | { kind: 'deferred'; at: string; text: string }
  | { kind: 'refused'; at: string; text: string; quote: string | null }
  | { kind: 'waiting'; at: string; text: string }
  | {
      kind: 'order';
      at: string;
      /** "Decision", "Retry", "Closing", "Roll", "Safety close". */
      heading: string;
      priced: string;
      order: TradeOrder;
    }
  | { kind: 'settled'; at: string; text: string };

export interface CycleTimeline {
  cycleId: string;
  events: TimelineEvent[];
}

const ZERO = new Decimal(0);
const two = (d: Decimal.Value) => new Decimal(d).abs().toFixed(2);

/** A stored net per share (positive a debit, negative a credit) as a NetPrice. */
export function netOf(perShare: Decimal.Value): NetPrice {
  const d = new Decimal(perShare);
  return { amount: two(d), kind: d.lte(0) ? 'credit' : 'debit' };
}

/** A single leg's limit as a NetPrice: a sale brings money in. */
function legNet(direction: 'buy' | 'sell', price: Decimal.Value): NetPrice {
  return { amount: two(price), kind: direction === 'sell' ? 'credit' : 'debit' };
}

const contractWords = (r: TradeIntentRecord) => r.detail?.words ?? r.symbol;

/** The legs one decision placed together: a combo's id, or the records of one pass. */
function passKey(r: TradeIntentRecord): string {
  return r.groupId ?? `${r.cycleId}:${r.createdAt}`;
}

function quoteText(q: { bid: string; ask: string; ageSec?: number | undefined }): string {
  const side = (v: string) => (v === '' ? 'none' : `$${two(v)}`);
  const age = q.ageSec === undefined ? '' : `, ${q.ageSec}s old`;
  return `Quote ${side(q.bid)} bid / ${side(q.ask)} ask${age}.`;
}

/** The quote of the leg a refusal names (its sentence names the contract), else the first. */
function refusalQuote(rows: readonly TradeIntentRecord[], text: string): string | null {
  const named =
    rows.find((r) => r.detail?.quote && r.detail.words && text.includes(r.detail.words)) ??
    rows.find((r) => r.detail?.quote && r.detail.combo?.unpriced?.includes(r.detail.words));
  const q = (named ?? rows.find((r) => r.detail?.quote))?.detail?.quote;
  return q ? quoteText(q) : null;
}

/** Sets in a pass: the combo's stored count, else 1. */
function setsOf(rows: readonly TradeIntentRecord[]): Decimal {
  const s = rows.find((r) => r.detail?.combo?.sets)?.detail?.combo?.sets;
  return new Decimal(s ?? 1);
}

/** The structure in a few words from the stored legs (the domain story names it on the cycle). */
function titleOf(rows: readonly TradeIntentRecord[], structure?: string): string {
  if (rows.length === 1 && rows[0]) return contractWords(rows[0]);
  return structure ?? `${rows.length}-leg options set`;
}

function orderOf(
  rows: readonly TradeIntentRecord[],
  reprices: readonly TradeRepriceRecord[],
  fills: readonly TradeFillRecord[],
  structure?: string,
): TradeOrder {
  const first = rows[0] as TradeIntentRecord;
  const sets = setsOf(rows);
  const combo = rows.find((r) => r.detail?.combo?.netLimit)?.detail?.combo;
  const placedNet: NetPrice | null = combo?.netLimit
    ? netOf(combo.netLimit)
    : rows.length === 1 && first.limitPrice
      ? legNet(first.direction, first.limitPrice)
      : null;
  const ids = new Set(rows.map((r) => r.id));
  // One line per step: the legs of a set share it, the earliest record is its time.
  const bySteps = new Map<string, TradeStep>();
  for (const p of [...reprices]
    .filter((p) => ids.has(p.intentId))
    .sort((a, b) => a.at.localeCompare(b.at))) {
    const value = p.netLimit ?? p.limitPrice;
    if (value === null) continue;
    const key = p.step !== null ? `s${p.step}` : `${p.intentId}:${p.at}`;
    if (bySteps.has(key)) continue;
    if (p.netLimit !== null) {
      bySteps.set(key, {
        at: p.at,
        net: netOf(p.netLimit),
        leg: null,
        step: p.step,
        steps: p.steps,
      });
    } else if (rows.length === 1) {
      const net = legNet(first.direction, value);
      bySteps.set(key, { at: p.at, net, leg: null, step: p.step, steps: p.steps });
    } else {
      // A set re-priced one leg at a time (before net steps were stored): its
      // leg limit is not the set's net, so it is shown as a leg re-price.
      const row = rows.find((r) => r.id === p.intentId) ?? first;
      const leg = { words: contractWords(row), limit: two(new Decimal(value)) };
      bySteps.set(key, { at: p.at, net: null, leg, step: p.step, steps: p.steps });
    }
  }
  const own = fills.filter((f) => ids.has(f.intentId) && f.kind === 'trade');
  const filled: FilledLeg[] = rows.flatMap((r) => {
    const fs = own.filter((f) => f.intentId === r.id);
    if (fs.length === 0) return [];
    const qty = fs.reduce((s, f) => s.plus(f.quantity), ZERO);
    const value = fs.reduce((s, f) => s.plus(new Decimal(f.price).times(f.quantity)), ZERO);
    return [
      {
        verb: r.direction === 'sell' ? 'Sold' : 'Bought',
        quantity: qty.toString(),
        words: contractWords(r),
        price: two(value.div(qty)),
      },
    ];
  });
  // Net per share of one set from the fills: sales in, purchases out.
  let flow = ZERO;
  let dollars = ZERO;
  for (const r of rows) {
    for (const f of own.filter((x) => x.intentId === r.id)) {
      const cash = new Decimal(f.price).times(f.quantity).times(r.multiplier);
      const signed = r.direction === 'sell' ? cash : cash.negated();
      dollars = dollars.plus(signed);
      flow = flow.plus(signed);
    }
  }
  const allFilled = rows.every((r) => r.state === 'filled');
  const perShare =
    own.length > 0 && allFilled ? flow.div(sets).div(new Decimal(first.multiplier || 100)) : null;
  const status = brokerOrderStatus(rows.map((r) => r.state));
  const ended =
    status === 'Working'
      ? null
      : (rows
          .map((r) => r.filledAt ?? r.terminalAt)
          .filter((x): x is string => x !== null)
          .sort()
          .at(-1) ?? null);
  const placedAt = rows
    .map((r) => r.submittedAt)
    .filter((x): x is string => x !== null)
    .sort()[0] as string;
  return {
    key: passKey(first),
    cycleId: first.cycleId,
    runtimeId: first.runtimeId,
    phase: first.phase,
    title: titleOf(rows, structure),
    legs: rows.map((r) => ({
      words: contractWords(r),
      direction: r.direction,
      quantity: r.quantity,
      limit: r.limitPrice,
    })),
    sets: sets.toString(),
    createdAt: first.createdAt,
    placedAt,
    placedNet: placedNet,
    steps: [...bySteps.values()],
    status,
    endedAt: ended,
    filled,
    filledNet: perShare
      ? { amount: two(perShare), kind: perShare.gte(0) ? 'credit' : 'debit' }
      : null,
    filledDollars: perShare ? dollars.toFixed(2) : null,
    reason:
      status === 'Canceled' || status === 'Rejected'
        ? (rows.find((r) => r.reason)?.reason ?? null)
        : null,
  };
}

/** "Set priced at the mids: net credit $1.04; floor $0.60." and the picker's moves. */
function pricedText(rows: readonly TradeIntentRecord[], net: NetPrice | null): string {
  const parts: string[] = [];
  for (const r of rows) {
    if (r.detail?.swap)
      parts.push(
        `The picker moved to the ${r.detail.swap.chosenStrike} strike: ${r.detail.swap.why}.`,
      );
    if (r.detail?.expiryStep) parts.push(`${r.detail.expiryStep.why}.`);
  }
  const rule = rows.find((r) => r.detail?.net)?.detail?.net;
  if (rows.length > 1 && net) {
    parts.push(
      `Set priced at the mids: net ${net.kind} $${net.amount}${rule ? `; floor $${two(rule.floor)}` : ''}.`,
    );
  } else if (net) {
    parts.push(`Priced at $${net.amount} ${net.kind}.`);
  }
  const why =
    rows.find((r) => r.closeReason)?.closeReason ??
    rows.find((r) => r.detail?.lifecycle)?.detail?.lifecycle;
  if (why) parts.push(why.endsWith('.') ? why : `${why}.`);
  return parts.join(' ').replace(/\.\./g, '.');
}

function headingOf(rows: readonly TradeIntentRecord[], retry: boolean): string {
  const first = rows[0] as TradeIntentRecord;
  if (first.source === 'system') return 'Safety close';
  if (first.source === 'user') return 'Closed by you';
  if (rows.some((r) => typeof r.detail?.roll === 'number')) return 'Roll';
  if (first.phase !== 'entry') return 'Closing';
  return retry ? 'Retry' : 'Decision';
}

/**
 * Each cycle's story in time order (§3 Layer 3): deferrals and refusals with
 * their reason and numbers, then each order the broker got with its price
 * steps and how it ended. `structures` names a set by its cycle's story.
 */
export function cycleTimelines(
  records: TradeRecords,
  structures: ReadonlyMap<string, string> = new Map(),
): CycleTimeline[] {
  const byCycle = new Map<string, TradeIntentRecord[]>();
  for (const r of records.intents) {
    const list = byCycle.get(r.cycleId) ?? [];
    list.push(r);
    byCycle.set(r.cycleId, list);
  }
  const out: CycleTimeline[] = [];
  for (const [cycleId, intents] of byCycle) {
    const passes = new Map<string, TradeIntentRecord[]>();
    for (const r of [...intents].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const k = passKey(r);
      const list = passes.get(k) ?? [];
      list.push(r);
      passes.set(k, list);
    }
    const events: TimelineEvent[] = [];
    // Days with a deferral or refusal earlier in the cycle: the next order that day is a retry.
    const triedOn = new Set<string>();
    for (const rows of passes.values()) {
      const first = rows[0] as TradeIntentRecord;
      const sent = rows.some((r) => r.submittedAt !== null);
      const day = nyDate(new Date(first.createdAt));
      if (!sent && rows.every((r) => r.state === 'rejected')) {
        triedOn.add(day);
        const text = rows.find((r) => r.riskText)?.riskText ?? first.reason ?? 'No reason recorded';
        if (rows.some((r) => r.riskCode === 'option_deferred')) {
          events.push({ kind: 'deferred', at: first.createdAt, text });
        } else {
          events.push({
            kind: 'refused',
            at: first.createdAt,
            text,
            quote: refusalQuote(rows, text),
          });
        }
        continue;
      }
      if (!sent) {
        if (rows.every((r) => r.state === 'canceled' || r.state === 'expired')) {
          events.push({
            kind: 'settled',
            at: first.terminalAt ?? first.createdAt,
            text: `Canceled before it was sent${first.reason ? `: ${first.reason}` : ''}. Nothing was sent to the broker.`,
          });
        } else if (rows.every((r) => r.state === 'failed')) {
          // N827: a send that failed says when and why; never a bare waiting line.
          const who = first.source === 'user' ? 'Your close order' : 'The order';
          events.push({
            kind: 'settled',
            at: first.terminalAt ?? first.createdAt,
            text: `${who} failed: ${first.reason?.trim() || 'no reason was recorded'}. No order is working at the broker and nothing filled.`,
          });
        } else {
          events.push({
            kind: 'waiting',
            at: first.createdAt,
            text: 'Priced and waiting to be sent to the broker.',
          });
        }
        continue;
      }
      const sentRows = rows.filter((r) => r.submittedAt !== null);
      const order = orderOf(
        sentRows,
        records.reprices,
        records.fills,
        sentRows.length > 1 ? structures.get(cycleId) : undefined,
      );
      events.push({
        kind: 'order',
        at: first.createdAt,
        heading: headingOf(sentRows, triedOn.has(day)),
        priced: pricedText(sentRows, order.placedNet),
        order,
      });
    }
    // Contracts that left without a trade: expiry, assignment, exercise.
    const ids = new Map(intents.map((r) => [r.id, r]));
    for (const f of records.fills) {
      const r = ids.get(f.intentId);
      if (!r || f.kind === 'trade') continue;
      const what =
        f.kind === 'expiry'
          ? 'expired worthless'
          : f.kind === 'assignment'
            ? 'was assigned'
            : 'was exercised';
      events.push({ kind: 'settled', at: f.filledAt, text: `The ${contractWords(r)} ${what}.` });
    }
    events.sort((a, b) => a.at.localeCompare(b.at));
    out.push({ cycleId, events });
  }
  return out;
}

/**
 * The broker record (§3 Layer 4): only orders actually sent, a set as one
 * order with its legs and its net's step path, newest first.
 */
export function sentOrders(
  records: TradeRecords,
  structures: ReadonlyMap<string, string> = new Map(),
): TradeOrder[] {
  const passes = new Map<string, TradeIntentRecord[]>();
  for (const r of records.intents) {
    if (r.submittedAt === null) continue;
    const k = passKey(r);
    const list = passes.get(k) ?? [];
    list.push(r);
    passes.set(k, list);
  }
  return [...passes.values()]
    .map((rows) =>
      orderOf(
        rows,
        records.reprices,
        records.fills,
        rows.length > 1 ? structures.get((rows[0] as TradeIntentRecord).cycleId) : undefined,
      ),
    )
    .sort((a, b) => b.placedAt.localeCompare(a.placedAt));
}

/**
 * The set a held contract came from (§3 Layer 2): the latest filled opening
 * order that bought or sold it, so held legs are grouped by the order that
 * opened them. Returns the order key per contract symbol.
 */
export function openingOrderBySymbol(records: TradeRecords): Map<string, string> {
  const out = new Map<string, { key: string; at: string }>();
  for (const r of records.intents) {
    if (r.phase !== 'entry' || r.state !== 'filled' || !r.filledAt) continue;
    const seen = out.get(r.symbol);
    if (!seen || seen.at < r.filledAt) out.set(r.symbol, { key: passKey(r), at: r.filledAt });
  }
  return new Map([...out].map(([s, v]) => [s, v.key]));
}
