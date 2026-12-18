import { shownDecimal, TWO_DECIMALS } from '@tm/domain';
import type {
  BacktestFill,
  EquityPoint,
  ProcessEntryReading,
  ProcessExitCheck,
  ProcessExpiryClose,
  ProcessRunReport,
} from '@tm/backtest';
import {
  filledParts,
  formatSignedMoney,
  PER_TRADE_LABELS,
  type MetricTile,
} from '@/lib/backtest-text';

/**
 * Options process back tests read by cycle (brief v0.1 P1, N702, ADR 0192).
 * Presentation only: every figure comes from the run's stored result.
 *
 * - A cycle is one sale of a block: the fills that share `fill.cycle`. Sales
 *   and timeline rows join to it by contract symbol.
 * - A cycle's net is the change in the run's running cash, read off the stored
 *   timeline from just before its first fill to just after its last. Those
 *   figures are rounded once from the unrounded book, so the cycle nets add up
 *   to the run to the cent. Credit and paid-to-close add each fill's own
 *   rounded cash and can differ from the nets by a few cents.
 * - The reserve is the one the book held against the set at entry: the
 *   timeline's `reserved` after the set's last opening fill.
 * - Days are calendar days.
 */

export type CloseKind =
  | 'expiry_close'
  | 'proximity'
  | 'target'
  | 'stop'
  | 'delta'
  | 'pin'
  | 'dte'
  | 'early'
  | 'rolled'
  | 'worthless'
  | 'assigned'
  | 'called_away'
  | 'expiry_sold'
  | 'open';

/** §4.4, one set of words for the ledger, the Sales table and (P2) the story. */
export const CLOSE_LABELS: Record<CloseKind, string> = {
  expiry_close: 'Closed at expiry — bought back at final value',
  proximity: 'Closed at expiry-day open — short strike within 2%',
  target: 'Closed early — profit target',
  stop: 'Closed early — stop',
  delta: 'Closed early — delta exit',
  pin: 'Closed at expiry — in the money at the close',
  dte: 'Closed early — days-to-expiry rule',
  early: 'Closed early',
  rolled: 'Rolled',
  worthless: 'Expired worthless',
  assigned: 'Assigned',
  called_away: 'Called away',
  expiry_sold: 'Closed at expiry — sold at final value',
  open: 'Open',
};

type Sale = ProcessRunReport['sales'][number];
type TimelineRow = NonNullable<ProcessRunReport['timeline']>[number];

/** Which path closed a contract, from its stored outcome and words. */
export function closeKind(sale: Pick<Sale, 'outcome' | 'closeWhy' | 'side'>): CloseKind {
  const why = sale.closeWhy ?? '';
  switch (sale.outcome) {
    case null:
      return 'open';
    case 'rolled':
      return 'rolled';
    case 'assigned':
      return why === 'Called away' ? 'called_away' : 'assigned';
    case 'closedEarly':
      if (why.startsWith('Profit target')) return 'target';
      if (why.startsWith('Stop')) return 'stop';
      if (why.startsWith('Delta exit')) return 'delta';
      if (/\d+ days? before expiry/.test(why)) return 'dte';
      return 'early';
    case 'expired':
      if (why.includes('within 2%')) return 'proximity';
      if (why.startsWith('Expiry-day close')) return 'pin';
      if (why === 'Expired worthless') return 'worthless';
      if (sale.side === 'bought') return 'expiry_sold';
      return 'expiry_close';
  }
}

export interface LegClose {
  /** The contract's price before slippage, per share: its closing trade. */
  base: number;
  /** Slippage as a percent of `base`, rounded; 0 when none. */
  slippagePct: number;
}

/** What an exit fill's price was made of (fill.slippage is dollars for the whole fill). */
export function legClose(
  fill: Pick<BacktestFill, 'price' | 'slippage' | 'quantity' | 'side'>,
  multiplier = 100,
): LegClose {
  const price = Number(fill.price);
  const slip = Number(fill.slippage) / (multiplier * Math.max(1, Number(fill.quantity)));
  const buying = fill.side === 'buy' || fill.side === 'buy_to_cover';
  const base = round(buying ? price - slip : price + slip, 4);
  if (slip === 0) return { base: price, slippagePct: 0 };
  return { base, slippagePct: base > 0 ? Math.round((Math.abs(price - base) / base) * 100) : 0 };
}

/** One line on how a leg closed, in the §4.4 words. */
export function legCloseWords(
  kind: CloseKind,
  sale: Pick<Sale, 'closeWhy' | 'closePrice'>,
  fill: Pick<BacktestFill, 'price' | 'slippage' | 'quantity' | 'side'> | undefined,
): string | null {
  if (kind === 'expiry_close' || kind === 'expiry_sold') {
    if (!fill) return null;
    if (Number(fill.price) === 0) return 'No trade on expiry day: worth $0.00, expired worthless';
    const c = legClose(fill);
    if (c.slippagePct === 0) return `Closing trade ${money4(Number(fill.price))}`;
    const sign = kind === 'expiry_close' ? '+' : '−';
    return `Closing trade ${money4(c.base)} ${sign} ${shownDecimal(c.slippagePct)}% = ${money4(Number(fill.price))}`;
  }
  if (kind === 'proximity') {
    // Leg-specific: the opening trade this leg closed at, with its slippage.
    if (!fill) return null;
    const c = legClose(fill);
    const buying = fill.side === 'buy' || fill.side === 'buy_to_cover';
    const verb = buying ? 'Bought back' : 'Sold';
    if (c.slippagePct === 0)
      return `${verb} at the expiry-day open: opening trade ${money4(Number(fill.price))}`;
    return `${verb} at the expiry-day open: opening trade ${money4(c.base)} ${buying ? '+' : '−'} ${shownDecimal(c.slippagePct)}% = ${money4(Number(fill.price))}`;
  }
  if (kind === 'open') return null;
  return sale.closeWhy && sale.closeWhy !== CLOSE_LABELS[kind] ? sale.closeWhy : null;
}

export interface CycleLeg {
  symbol: string;
  words: string;
  side: 'sold' | 'bought';
  contracts: number;
  right: 'call' | 'put' | null;
  strike: number | null;
  expiry: string | null;
  openedOn: string;
  openPrice: string;
  closedOn: string | null;
  closePrice: string | null;
  result: string | null;
  kind: CloseKind;
  closeWords: string | null;
  /** Slippage on this leg's fills, dollars. */
  slippage: number;
}

export interface ProcessCycle {
  cycle: number;
  status: 'closed' | 'open';
  block: string | null;
  legs: CycleLeg[];
  /** The session before the entry fill: decided at its close, filled at the next open. */
  decidedOn: string | null;
  /**
   * N737: what the Entry conditions read at the decision that started this cycle,
   * when the run waits for them (N734): the engine's "Entry check: …" lines and
   * "Entry conditions qualified, …". Empty otherwise.
   */
  entryChecks: string[];
  filledOn: string;
  closedOn: string | null;
  /** Calendar days from the entry fill to the close (or to the run's last day, open). */
  heldDays: number;
  /** Calendar days from the entry fill to the expiry, when every leg shares one. */
  daysToExpiry: number | null;
  expiry: string | null;
  /** Net cash in at entry (+ credit, − debit), dollars. */
  credit: number;
  /** Net cash out to close (+ paid, − received), dollars; null while open. */
  paidToClose: number | null;
  /** Per share and set: credit (+) or debit (−) at entry, closing debit (+) or credit (−). */
  entryPerShare: number;
  exitPerShare: number | null;
  /** Closed: realized net. Open: null (see openPnl). */
  net: number | null;
  /** Open only: credit plus what closing would cost at the last close; null if unknown. */
  openPnl: number | null;
  /** Open only: what the cycle's contracts are worth now, signed as held (− owed). */
  markValue: number | null;
  reserve: number | null;
  /** net (or openPnl) ÷ reserve × 100. */
  returnPct: number | null;
  kind: CloseKind;
  slippage: number;
  equityBefore: number | null;
  equityAfter: number | null;
}

export interface SkipStretch {
  from: string;
  to: string;
  days: { on: string; why: string }[];
  /** The first day's reason, as the engine wrote it. */
  why: string;
}

export interface ProcessLedger {
  cycles: ProcessCycle[];
  skips: SkipStretch[];
  summary: {
    cycles: number;
    closed: number;
    open: number;
    won: number;
    lost: number;
    closedNet: number;
    openPnl: number | null;
    runNet: number;
    winRatePct: number | null;
    profitFactor: number | null;
    creditCollected: number;
    creditOpen: number;
    paidToClose: number;
    /** creditCollected − paidToClose − closedNet: per-fill rounding, a few cents at most. */
    roundingGap: number;
    best: ProcessCycle | null;
    worst: ProcessCycle | null;
  };
}

const round = (n: number, places = 2) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};
const cents = (v: string | number) => Math.round(Number(v) * 100);
const fromCents = (c: number) => c / 100;
const money4 = (n: number) =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const nyDay = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
const calendarDays = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

/** An OCC symbol's parts: SPY261125P00740000. */
export function occParts(
  symbol: string,
): { underlying: string; expiry: string; right: 'call' | 'put'; strike: number } | null {
  const m = /^([A-Z.]+?)(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(symbol);
  if (!m) return null;
  return {
    underlying: m[1] as string,
    expiry: `20${m[2]}-${m[3]}-${m[4]}`,
    right: m[5] === 'C' ? 'call' : 'put',
    strike: Number(m[6]) / 1000,
  };
}

/** N734's lines: "Entry check: …" and the check's outcome. */
const isEntryQualified = (w: string) => w.startsWith('Entry conditions qualified');
const isEntryLine = (w: string) => w.startsWith('Entry check: ') || isEntryQualified(w);

/** Removes the amounts from an undone decision's words, so a run of the same reason groups. */
const reasonShape = (why: string) => why.replace(/\$[\d,]+(\.\d+)?/g, '$').replace(/\d+/g, 'n');

export function buildProcessLedger(input: {
  report: ProcessRunReport;
  fills: readonly BacktestFill[];
  equity: readonly EquityPoint[];
  initialCapital: string | number;
  finalEquity: string | number;
}): ProcessLedger {
  const { report, fills, equity } = input;
  const timeline: readonly TimelineRow[] = report.timeline ?? [];
  const days = [...new Set(equity.map((p) => nyDay(p.time)))];
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const initialCents = cents(input.initialCapital);
  const lastDay = days.at(-1) ?? null;

  const byCycle = new Map<number, BacktestFill[]>();
  for (const f of fills) {
    if (!f.symbol || !occParts(f.symbol)) continue; // option fills only; share trades stay in their table
    const list = byCycle.get(f.cycle) ?? [];
    list.push(f);
    byCycle.set(f.cycle, list);
  }

  const cycles: ProcessCycle[] = [];
  for (const [n, list] of [...byCycle].sort((a, b) => a[0] - b[0])) {
    const entries = list.filter((f) => f.phase === 'entry');
    if (entries.length === 0) continue;
    const symbols = new Set(list.map((f) => f.symbol));
    const filledOn = nyDay(entries[0]?.time ?? '');
    const sales = report.sales.filter((s) => symbols.has(s.symbol) && s.openedOn === filledOn);
    const rows = timeline.filter((t) => symbols.has(t.change.symbol) && t.on >= filledOn);
    // A cycle's timeline rows: its opens, then its closes (stop at its last close).
    const own: TimelineRow[] = [];
    const openSeen = new Set<string>();
    for (const t of rows) {
      if (t.kind === 'open') {
        if (openSeen.has(t.change.symbol)) break;
        openSeen.add(t.change.symbol);
      }
      own.push(t);
    }
    const open = sales.some((s) => s.closedOn === null);
    const first = own[0];
    const before = first ? timeline[timeline.indexOf(first) - 1] : undefined;
    const cashBefore = before ? cents(before.after.cash) : initialCents;
    const lastOwn = own.at(-1);
    const opens = own.filter((t) => t.kind === 'open');
    const closes = own.filter((t) => t.kind !== 'open');
    const creditCents = opens.reduce((s, t) => s + cents(t.change.cashEffect), 0);
    const paidCents = closes.reduce((s, t) => s - cents(t.change.cashEffect), 0);
    const lastOpen = opens.at(-1);
    const reserve = lastOpen ? Number(lastOpen.after.reserved) : null;
    const contracts = Math.max(1, ...sales.map((s) => s.contracts));
    const legs: CycleLeg[] = sales.map((s) => {
      const occ = occParts(s.symbol);
      const kind = closeKind(s);
      const exit = list.find((f) => f.symbol === s.symbol && f.phase === 'exit');
      return {
        symbol: s.symbol,
        words: s.words,
        side: s.side,
        contracts: s.contracts,
        right: occ?.right ?? null,
        strike: occ?.strike ?? null,
        expiry: occ?.expiry ?? null,
        openedOn: s.openedOn,
        openPrice: s.openPrice,
        closedOn: s.closedOn,
        closePrice: s.closePrice,
        result: s.result,
        kind,
        closeWords: legCloseWords(kind, s, exit),
        slippage: round(
          list.filter((f) => f.symbol === s.symbol).reduce((a, f) => a + Number(f.slippage), 0),
        ),
      };
    });
    const kinds = legs.map((l) => l.kind).filter((k) => k !== 'worthless');
    const kind: CloseKind = open ? 'open' : (kinds[0] ?? legs[0]?.kind ?? 'expiry_close');
    const expiries = [...new Set(legs.map((l) => l.expiry))];
    const expiry = expiries.length === 1 ? (expiries[0] ?? null) : null;
    const closedOn = open
      ? null
      : (sales
          .map((s) => s.closedOn)
          .filter((d): d is string => d !== null)
          .sort()
          .at(-1) ?? null);
    const index = dayIndex.get(filledOn);
    const decidedOn = index !== undefined && index > 0 ? (days[index - 1] ?? null) : null;
    const netCents = !open && lastOwn ? cents(lastOwn.after.cash) - cashBefore : null;
    const perShare = (c: number) => round(c / 100 / contracts, 4);
    cycles.push({
      cycle: n,
      status: open ? 'open' : 'closed',
      block: sales[0]?.block ?? null,
      legs,
      decidedOn,
      entryChecks: [],
      filledOn,
      closedOn,
      heldDays: calendarDays(filledOn, closedOn ?? lastDay ?? filledOn),
      daysToExpiry: expiry ? calendarDays(filledOn, expiry) : null,
      expiry,
      credit: fromCents(creditCents),
      paidToClose: open ? null : fromCents(paidCents),
      entryPerShare: perShare(creditCents),
      exitPerShare: open ? null : perShare(paidCents),
      net: netCents === null ? null : fromCents(netCents),
      openPnl: null,
      markValue: null,
      reserve,
      returnPct: null,
      kind,
      slippage: round(list.reduce((a, f) => a + Number(f.slippage), 0)),
      equityBefore: before ? Number(before.after.equity) : Number(input.initialCapital),
      equityAfter: open || !lastOwn ? null : Number(lastOwn.after.equity),
    });
  }

  // The open cycle's value: what the book holds at the end beyond its cash.
  const end = equity.at(-1);
  const openCycles = cycles.filter((c) => c.status === 'open');
  // With shares held too (an assigned Wheel), the contracts' part isn't stored
  // apart, so the open cycle's value is left unknown rather than guessed.
  if (end && openCycles.length === 1 && report.sharesHeld === 0) {
    const c = openCycles[0] as ProcessCycle;
    const markCents = cents(end.equity) - cents(end.cash);
    c.markValue = fromCents(markCents);
    c.openPnl = fromCents(cents(c.credit) + markCents);
  }
  for (const c of cycles) {
    const figure = c.net ?? c.openPnl;
    c.returnPct =
      figure !== null && c.reserve !== null && c.reserve > 0
        ? round((figure / c.reserve) * 100)
        : null;
  }

  // N737: a decision whose Entry conditions qualified and that started a cycle is
  // that cycle's entry, not a skipped day: its lines go on the cycle.
  const startedOn = new Map(
    cycles.filter((c) => c.decidedOn !== null).map((c) => [c.decidedOn as string, c]),
  );
  const undone: ProcessRunReport['decisions'] = [];
  for (const d of report.decisions) {
    const started = startedOn.get(d.on);
    if (started && d.why.some(isEntryQualified)) {
      const rest = d.why.filter((w) => !isEntryLine(w));
      started.entryChecks = d.why.filter(isEntryLine);
      if (rest.length > 0) undone.push({ ...d, why: rest });
    } else undone.push(d);
  }

  // Undone decisions, in stretches of consecutive sessions with the same reason.
  const skips: SkipStretch[] = [];
  for (const d of undone) {
    const why = d.why.join('. ');
    const prev = skips.at(-1);
    const last = prev?.days.at(-1);
    const consecutive =
      last !== undefined &&
      dayIndex.get(d.on) !== undefined &&
      dayIndex.get(d.on) === (dayIndex.get(last.on) ?? -2) + 1;
    if (prev && last && consecutive && reasonShape(last.why) === reasonShape(why)) {
      prev.days.push({ on: d.on, why });
      prev.to = d.on;
    } else skips.push({ from: d.on, to: d.on, days: [{ on: d.on, why }], why });
  }

  const closed = cycles.filter((c) => c.status === 'closed');
  const nets = closed.map((c) => cents(c.net ?? 0));
  const gain = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const loss = -nets.filter((x) => x < 0).reduce((a, x) => a + x, 0);
  const closedNet = nets.reduce((a, x) => a + x, 0);
  const creditCollected = closed.reduce((a, c) => a + cents(c.credit), 0);
  const paidToClose = closed.reduce((a, c) => a + cents(c.paidToClose ?? 0), 0);
  const openPnl =
    openCycles.length === 0
      ? 0
      : openCycles.every((c) => c.openPnl !== null)
        ? openCycles.reduce((a, c) => a + cents(c.openPnl ?? 0), 0)
        : null;
  const byNet = [...closed].sort((a, b) => (a.net ?? 0) - (b.net ?? 0));
  return {
    cycles,
    skips,
    summary: {
      cycles: cycles.length,
      closed: closed.length,
      open: openCycles.length,
      won: nets.filter((x) => x > 0).length,
      lost: nets.filter((x) => x < 0).length,
      closedNet: fromCents(closedNet),
      openPnl: openPnl === null ? null : fromCents(openPnl),
      runNet: fromCents(cents(input.finalEquity) - initialCents),
      // The stock runs' definitions (tradeStats): wins ÷ closed cycles; gains ÷ losses.
      winRatePct:
        nets.length > 0 ? round((nets.filter((x) => x > 0).length / nets.length) * 100) : null,
      profitFactor: loss > 0 ? round(gain / loss) : null,
      creditCollected: fromCents(creditCollected),
      creditOpen: fromCents(openCycles.reduce((a, c) => a + cents(c.credit), 0)),
      paidToClose: fromCents(paidToClose),
      roundingGap: fromCents(creditCollected - paidToClose - closedNet),
      best: byNet.at(-1) ?? null,
      worst: byNet[0] ?? null,
    },
  };
}

/** The ledger's rows in date order: cycles by entry, skipped stretches by their first day. */
export type LedgerRow =
  { type: 'cycle'; cycle: ProcessCycle } | { type: 'skip'; skip: SkipStretch };

export function ledgerRows(ledger: ProcessLedger): LedgerRow[] {
  const rows: (LedgerRow & { at: string })[] = [
    ...ledger.cycles.map((c) => ({
      type: 'cycle' as const,
      cycle: c,
      at: c.decidedOn ?? c.filledOn,
    })),
    ...ledger.skips.map((s) => ({ type: 'skip' as const, skip: s, at: s.from })),
  ];
  return rows
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.type === 'skip' ? -1 : 1))
    .map((r): LedgerRow =>
      r.type === 'cycle' ? { type: 'cycle', cycle: r.cycle } : { type: 'skip', skip: r.skip },
    );
}

export type LedgerFilter = 'all' | 'won' | 'lost' | 'open';
export type LedgerSort = 'cycle' | 'net' | 'return' | 'held';

export function filterSortCycles(
  cycles: readonly ProcessCycle[],
  filter: LedgerFilter,
  sort: LedgerSort,
): ProcessCycle[] {
  const shown = cycles.filter((c) =>
    filter === 'all'
      ? true
      : filter === 'open'
        ? c.status === 'open'
        : c.status === 'closed' && (filter === 'won' ? (c.net ?? 0) > 0 : (c.net ?? 0) < 0),
  );
  const figure = (c: ProcessCycle) => c.net ?? c.openPnl ?? 0;
  const sorted = [...shown].sort((a, b) =>
    sort === 'net'
      ? figure(a) - figure(b)
      : sort === 'return'
        ? (a.returnPct ?? Infinity) - (b.returnPct ?? Infinity)
        : sort === 'held'
          ? b.heldDays - a.heldDays
          : a.cycle - b.cycle,
  );
  // The still-open cycle stays on top (§4.2).
  return [
    ...sorted.filter((c) => c.status === 'open'),
    ...sorted.filter((c) => c.status !== 'open'),
  ];
}

/** "SPY 740P / 775C · exp Nov 25, 2026". */
export function structureWords(c: ProcessCycle): string {
  const first = c.legs[0];
  const underlying = first ? (occParts(first.symbol)?.underlying ?? '') : '';
  const mixed = c.legs.some((l) => l.side === 'bought') && c.legs.some((l) => l.side === 'sold');
  const legs = c.legs
    .map(
      (l) =>
        `${mixed ? (l.side === 'sold' ? '−' : '+') : ''}${l.strike ?? '?'}${l.right === 'call' ? 'C' : 'P'}`,
    )
    .join(' / ');
  const exp = c.expiry
    ? ` · exp ${new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${c.expiry}T00:00:00Z`))}`
    : '';
  const bought = c.legs.every((l) => l.side === 'bought');
  return `${underlying} ${legs}${bought && c.legs.length > 0 ? ' (bought)' : ''}${exp}`.trim();
}

/** "Cash $8,847.43 below the set's reserve": the engine's words, without the block name. */
export function skipWords(s: SkipStretch): string {
  return s.why.replace(/^Block \d+ \([^)]*\): /, '').replace(/^./, (ch) => ch.toUpperCase());
}

/** The cycles and legs CSV (§4.2), one row per leg, with cycle numbers. */
export function processCyclesCsv(ledger: ProcessLedger): string {
  const head = [
    'cycle',
    'status',
    'decided_on',
    'filled_on',
    'closed_on',
    'held_days',
    'cycle_credit',
    'cycle_paid_to_close',
    'cycle_net',
    'cycle_open_pnl',
    'reserve',
    'return_on_reserve_pct',
    'exit_reason',
    'leg_contract',
    'leg_side',
    'leg_contracts',
    'leg_open_price',
    'leg_close_price',
    'leg_result',
    'leg_how_it_closed',
    'leg_slippage',
  ];
  const q = (v: string | number | null | undefined) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [head.join(',')];
  for (const c of ledger.cycles)
    for (const l of c.legs)
      lines.push(
        [
          c.cycle,
          c.status,
          c.decidedOn,
          c.filledOn,
          c.closedOn,
          c.heldDays,
          c.credit.toFixed(2),
          c.paidToClose?.toFixed(2),
          c.net?.toFixed(2),
          c.openPnl?.toFixed(2),
          c.reserve?.toFixed(2),
          c.returnPct?.toFixed(2),
          CLOSE_LABELS[c.kind],
          l.symbol,
          l.side,
          l.contracts,
          l.openPrice,
          l.closePrice,
          l.result,
          l.closeWords ?? CLOSE_LABELS[l.kind],
          l.slippage.toFixed(2),
        ]
          .map(q)
          .join(','),
      );
  for (const s of ledger.skips)
    for (const d of s.days) {
      const row: string[] = head.map(() => '');
      row[0] = 'skipped';
      row[2] = d.on;
      row[12] = q(`Entry skipped: ${d.why}`);
      lines.push(row.join(','));
    }
  return `${lines.join('\n')}\n`;
}

/**
 * §4.1: the run summary's Cycles, Win rate and Profit factor from the cycle
 * nets (same definitions as stock runs), plus what an options run collected
 * and paid. Other tiles are left as they are.
 */
export function processMetricTiles(
  tiles: readonly MetricTile[],
  ledger: ProcessLedger,
): MetricTile[] {
  const s = ledger.summary;
  const money = (n: number) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
  // N783: a process run reads per cycle in its own ledger, not per trade.
  const out = tiles
    .filter((t) => !PER_TRADE_LABELS.has(t.label))
    .map((t): MetricTile => {
      if (t.label === 'Win rate')
        return {
          label: t.label,
          value:
            s.winRatePct === null ? '—' : `${s.winRatePct.toLocaleString('en-US', TWO_DECIMALS)}%`,
          detail: `${s.won} of ${s.closed} closed ${s.closed === 1 ? 'cycle' : 'cycles'} made money`,
        };
      if (t.label === 'Profit factor')
        return {
          label: t.label,
          value: s.profitFactor === null ? '—' : s.profitFactor.toFixed(2),
          detail: s.profitFactor === null ? 'No losing cycles' : 'Gains ÷ losses, closed cycles',
        };
      if (t.label === 'Cycles')
        return {
          label: t.label,
          value: String(s.cycles),
          detail: `Filled: ${filledParts(s.closed, s.open)}`,
        };
      return t;
    });
  return [
    ...out,
    {
      label: 'Credit collected',
      value: money(s.creditCollected),
      detail:
        s.creditOpen !== 0
          ? `Closed cycles; ${money(s.creditOpen)} more on the open cycle`
          : 'Closed cycles',
    },
    { label: 'Paid to close', value: money(s.paidToClose), detail: 'Closed cycles' },
  ];
}

/**
 * §4.4: the Assumptions as the engine books a sold set. A run with a sold set
 * (its warning says so) never assigns one, so the assignment bullets are
 * replaced for it; runs without one keep their own words.
 */
export function processAssumptions(
  assumptions: readonly string[],
  warnings: readonly { code: string }[],
  sales: readonly Pick<Sale, 'outcome' | 'closeWhy'>[],
): string[] {
  if (!warnings.some((w) => w.code === 'process_sold_set_never_assigned')) return [...assumptions];
  // A run that also sold single contracts keeps their assignment bullets.
  const singles = sales.some((x) => x.outcome === 'assigned' || x.closeWhy === 'Expired worthless');
  const out: string[] = [];
  for (const a of assumptions) {
    if (a.startsWith('On expiry day a sold contract in the money')) {
      if (singles)
        out.push(
          a.replace(/^On expiry day a sold contract/, 'On expiry day a single sold contract'),
        );
      out.push(
        'On expiry day a sold set is never assigned or settled: the engine buys each leg back at its contract’s closing trade plus the options slippage (5%), or at its value on the underlying’s close when the contract did not trade that day',
        'A short leg within 2% of the underlying’s close, either side, the session before expiry closes every leg of its set at the expiry-day open',
      );
      continue;
    }
    if (
      !singles &&
      a.startsWith(
        'Early assignment is not simulated, so a sold contract is assigned only at expiry',
      )
    )
      continue;
    out.push(a);
  }
  return out;
}

/** The ledger summary: closed net · open P/L · run net (run net = closed net + open P/L). */
export function ledgerSummaryLine(ledger: ProcessLedger): string {
  const s = ledger.summary;
  return [
    `${s.cycles} ${s.cycles === 1 ? 'cycle' : 'cycles'}: ${s.closed} closed${s.open > 0 ? `, ${s.open} open` : ''}`,
    `${s.won} won, ${s.lost} lost`,
    `closed net ${formatSignedMoney(s.closedNet)}`,
    ...(s.open > 0 ? [`open P/L ${s.openPnl === null ? '—' : formatSignedMoney(s.openPnl)}`] : []),
    `run net ${formatSignedMoney(s.runNet)}`,
  ].join(' · ');
}

/**
 * E1 (N703): what the engine read for one cycle: its decision, its daily exit
 * checks and its closest approach (the smallest signed short-strike distance read
 * while held: negative when a short strike was in the money). Null on runs made before E1, which show "—" for these values.
 */
export function cycleReadings(
  report: Pick<ProcessRunReport, 'readings'>,
  cycle: number,
): {
  entry: ProcessEntryReading | null;
  checks: ProcessExitCheck[];
  /** N705: the underlying's close on expiry day; null when not recorded. */
  expiryClose: ProcessExpiryClose | null;
  closestApproachPct: number | null;
} | null {
  const r = report.readings;
  if (!r) return null;
  const checks = r.checks.filter((c) => c.cycle === cycle);
  const distances = checks
    .map((c) => (c.shortDistancePct === null ? NaN : Number(c.shortDistancePct)))
    .filter((d) => Number.isFinite(d));
  return {
    entry: r.entries.find((e) => e.cycle === cycle) ?? null,
    expiryClose: r.expiries?.find((e) => e.cycle === cycle) ?? null,
    checks,
    closestApproachPct: distances.length > 0 ? Math.min(...distances) : null,
  };
}

/**
 * The Positions table's rows with each close in the cycle's §4.4 words (P2, N704):
 * "Closed at expiry — bought back at final value: bought back 1 SPY 740 put … at
 * $27.006", in place of the engine's own reason. Other rows are as stored.
 */
export function positionsInCycleWords(
  rows: readonly NonNullable<ProcessRunReport['timeline']>[number][],
  ledger: ProcessLedger,
): NonNullable<ProcessRunReport['timeline']>[number][] {
  const closed = new Map<string, ProcessCycle>();
  for (const c of ledger.cycles)
    for (const l of c.legs) if (l.closedOn) closed.set(`${l.symbol}|${l.closedOn}`, c);
  return rows.map((r) => {
    if (r.kind !== 'close' && r.kind !== 'expired') return r;
    const c = closed.get(`${r.change.symbol}|${r.on}`);
    if (!c || c.kind === 'open') return r;
    const at = r.text.lastIndexOf(': ');
    return { ...r, text: `${CLOSE_LABELS[c.kind]}: ${at >= 0 ? r.text.slice(at + 2) : r.text}` };
  });
}

/**
 * N737: get_backtest's options process section, from the same ledger the Back
 * test panel shows: cycles (one sale of a block each) with the Entry check lines
 * of the decision that started them, and the skipped days with their readings.
 */
export function processRunCycles(
  input: Parameters<typeof buildProcessLedger>[0] & { offset: number; limit: number },
) {
  const ledger = buildProcessLedger(input);
  return {
    total: ledger.cycles.length,
    counts: { closed: ledger.summary.closed, openAtEnd: ledger.summary.open },
    offset: input.offset,
    items: ledger.cycles.slice(input.offset, input.offset + input.limit).map((c) => ({
      cycle: c.cycle,
      status: c.status,
      structure: structureWords(c),
      decidedOn: c.decidedOn,
      filledOn: c.filledOn,
      closedOn: c.closedOn,
      heldDays: c.heldDays,
      credit: c.credit,
      paidToClose: c.paidToClose,
      net: c.net,
      openPnl: c.openPnl,
      returnPct: c.returnPct,
      exitReason: CLOSE_LABELS[c.kind],
      entryWhy: c.entryChecks,
      legs: c.legs.map((l) => ({ contract: l.words, side: l.side, closeWords: l.closeWords })),
    })),
    skipped: ledger.skips.map((k) => ({
      from: k.from,
      to: k.to,
      sessions: k.days.length,
      why: skipWords(k),
      days: k.days,
    })),
  };
}
