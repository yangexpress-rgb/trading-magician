import { twoDecimalsPlain, PCT_DECIMALS, shownPct } from '@tm/domain';
import type { ProcessExitCheck } from '@tm/backtest';
import type { ProcessExit } from '@tm/domain';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import {
  CLOSE_LABELS,
  cycleReadings,
  occParts,
  type CycleLeg,
  type ProcessCycle,
  type SkipStretch,
} from '@/lib/process-cycles';

/**
 * One cycle's story (options back test results brief v0.1 §4.3, P2, N704):
 * Entered, Held, Disposed, Money, in that order, from the stored result and
 * the values the engine recorded (E1, N703). A value the run did not record
 * reads "—"; nothing here invents a reading. Prices at 2 decimals (§4.5).
 */

export const NOT_RECORDED = '—';

export interface StoryLeg {
  contract: string;
  side: 'Sold' | 'Bought';
  strike: string;
  /** "−0.189", or "—". */
  delta: string;
  /** "14 at the decision, 13 at the fill"; "— at the decision" on runs without readings. */
  dte: string;
  fill: string;
}

export interface CycleStory {
  entered: {
    decided: string;
    filled: string;
    rule: string;
    underlying: string;
    legs: StoryLeg[];
    credit: string;
    reserveAtDecision: string;
    reserveHeld: string;
    ivGate: string | null;
    /** N737: what the Entry conditions read at the decision (N734 runs that wait). */
    entryChecks: string[];
  };
  held: string[];
  disposed: { label: string; lines: string[] };
  money: {
    legs: { contract: string; entry: string; exit: string; result: string }[];
    slippage: string;
    net: string;
    equity: string;
  };
}

/** "Wed, Nov 11, 2026". */
export function storyDay(day: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${day}T00:00:00Z`));
}

const money = (v: number | string) => formatMoney(Number(v));
const price = (v: string | number) =>
  `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedPct = (n: number) =>
  `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
const pct1 = (n: number) => `${n.toLocaleString('en-US', PCT_DECIMALS)}%`;
const legName = (l: Pick<CycleLeg, 'right' | 'strike'>) =>
  l.right && l.strike !== null ? `${l.strike} ${l.right}` : 'leg';
const deltaWords = (d: number) => `${d > 0 ? '+' : d < 0 ? '−' : ''}${Math.abs(d).toFixed(2)}`;

/** A short strike's signed distance from a close: + out of the money, − in it (as E1 records). */
function shortDistance(l: CycleLeg, close: number): number | null {
  if (l.strike === null || !l.right || !(close > 0)) return null;
  return ((l.right === 'put' ? close - l.strike : l.strike - close) / close) * 100;
}

/** The share of the credit kept (sold) or the gain on the debit (bought), in %. */
function captured(c: ProcessExitCheck): number | null {
  if (c.priceNow === null) return null;
  const open = Number(c.openPrice);
  if (!(open > 0)) return null;
  const now = Number(c.priceNow);
  return ((c.side === 'sell' ? open - now : now - open) / open) * 100;
}

function checkReading(c: ProcessExitCheck): string {
  const what = c.side === 'sell' ? 'credit' : 'debit';
  return c.priceNow === null
    ? `a leg had no close on ${storyDay(c.on)}`
    : `set worth ${price(c.priceNow)} a share against a ${price(c.openPrice)} ${what} on the ${storyDay(c.on)} close`;
}

/** Each rule's line: its firing reading, or its closest approach when it never fired (§4.3 beat 2). */
function exitLines(exits: readonly ProcessExit[], checks: readonly ProcessExitCheck[]): string[] {
  const out: string[] = [];
  for (const e of exits) {
    if (e.kind === 'optionTarget') {
      const name = `Profit target ${shownPct(e.pct)}% of the ${checks[0]?.side === 'buy' ? 'debit' : 'credit'}`;
      const fired = checks.find((c) => c.fired === 'optionTarget');
      if (fired) {
        out.push(`${name}: fired at ${pct1(captured(fired) ?? 0)} kept — ${checkReading(fired)}.`);
        continue;
      }
      let best: { c: ProcessExitCheck; v: number } | null = null;
      for (const c of checks) {
        const v = captured(c);
        if (v !== null && (!best || v > best.v)) best = { c, v };
      }
      out.push(
        best
          ? `${name}: did not fire; closest was ${pct1(best.v)} on ${storyDay(best.c.on)}.`
          : `${name}: ${NOT_RECORDED}`,
      );
    } else if (e.kind === 'optionStop') {
      const name = `Stop at ${e.multiple} × the credit`;
      const ratio = (c: ProcessExitCheck) =>
        c.priceNow === null || !(Number(c.openPrice) > 0)
          ? null
          : Number(c.priceNow) / Number(c.openPrice);
      const fired = checks.find((c) => c.fired === 'optionStop');
      if (fired) {
        out.push(
          `${name}: fired at ${(ratio(fired) ?? 0).toFixed(2)} × — buy-back ${price(fired.priceNow ?? 0)} a share against a ${price(fired.openPrice)} credit on the ${storyDay(fired.on)} close.`,
        );
        continue;
      }
      let worst: { c: ProcessExitCheck; v: number } | null = null;
      for (const c of checks) {
        const v = ratio(c);
        if (v !== null && (!worst || v > worst.v)) worst = { c, v };
      }
      out.push(
        worst
          ? `${name}: did not fire; closest was ${worst.v.toFixed(2)} × on ${storyDay(worst.c.on)}.`
          : `${name}: ${NOT_RECORDED}`,
      );
    } else if (e.kind === 'optionDelta') {
      // N714: the delta exit's line: its firing reading, or the largest |delta| read.
      const name = `Delta exit at ${e.delta}`;
      const fired = checks.find((c) => c.fired === 'optionDelta');
      if (fired) {
        out.push(`${name}: fired — ${deltaReading(fired)}.`);
        continue;
      }
      let top: { c: ProcessExitCheck; v: number } | null = null;
      for (const c of checks)
        for (const d of c.deltas ?? []) {
          const v = d.delta === null ? null : Math.abs(Number(d.delta));
          if (v !== null && (!top || v > top.v)) top = { c, v };
        }
      const skipped = checks.filter((c) => (c.deltas ?? []).some((d) => d.delta === null)).length;
      out.push(
        `${name}: did not fire; ${top ? `largest was ${top.v.toFixed(2)} on ${storyDay(top.c.on)}` : NOT_RECORDED}${skipped > 0 ? `; ${skipped} ${skipped === 1 ? 'check' : 'checks'} had a leg with no delta and judged nothing for it` : ''}.`,
      );
    } else if (e.kind === 'optionPin') {
      out.push(
        `Expiry-day close from ${e.time} ET of sold legs in the money${Number(e.bufferPct) > 0 ? ` or within ${shownPct(e.bufferPct)}% of the strike` : ''}: judged on the expiry day's close in a back test.`,
      );
    } else if (e.kind === 'optionDte') {
      const name = `Close ${e.days} days before expiry`;
      const fired = checks.find((c) => c.fired === 'optionDte');
      if (fired)
        out.push(`${name}: fired on the ${storyDay(fired.on)} close, ${fired.dte} days left.`);
      else {
        const least = checks.reduce<number | null>(
          (m, c) => (m === null || c.dte < m ? c.dte : m),
          null,
        );
        out.push(
          least === null
            ? `${name}: ${NOT_RECORDED}`
            : `${name}: did not fire; fewest days left at a check was ${least}.`,
        );
      }
    }
  }
  return out;
}

/** "deltas on the Mar 13 close: −0.53 (app) on ZZZ…P…, 0.04 (app) on ZZZ…C…" (N714). */
function deltaReading(c: ProcessExitCheck): string {
  const legs = (c.deltas ?? []).map((d) =>
    d.delta === null
      ? `no delta on ${d.symbol}${d.missing ? ` (${d.missing})` : ''}`
      : `${Number(d.delta).toFixed(2).replace('-', '−')} (${d.source ?? 'app'}) on ${d.symbol}`,
  );
  return `deltas on the ${storyDay(c.on)} close: ${legs.join(', ') || NOT_RECORDED}`;
}

/** The short strike that came nearest, signed as E1 records it. */
function closestApproach(
  legs: readonly CycleLeg[],
  checks: readonly ProcessExitCheck[],
  underlying: string,
): string | null {
  const shorts = legs.filter((l) => l.side === 'sold' && l.strike !== null);
  if (shorts.length === 0) return null;
  let best: { c: ProcessExitCheck; v: number } | null = null;
  for (const c of checks) {
    if (c.shortDistancePct === null) continue;
    const v = Number(c.shortDistancePct);
    if (!best || v < best.v) best = { c, v };
  }
  if (!best) return null;
  const close = Number(best.c.underlyingClose);
  const leg =
    shorts.find((l) => {
      const d = shortDistance(l, close);
      return d !== null && Math.abs(d - (best?.v ?? 0)) < 0.006;
    }) ?? shorts[0];
  const side = best.v < 0 ? 'in the money' : 'out of the money';
  return `Closest approach of a short strike: ${signedPct(best.v)} (${leg ? legName(leg) : 'short leg'} ${side}, ${underlying} ${price(close)} on ${storyDay(best.c.on)}).`;
}

/** The short leg nearest the close (either side), with its signed distance. */
function nearestShort(legs: readonly CycleLeg[], close: number) {
  return legs
    .filter((l) => l.side === 'sold')
    .map((l) => ({ l, d: shortDistance(l, close) }))
    .filter((x): x is { l: CycleLeg; d: number } => x.d !== null)
    .sort((a, b) => Math.abs(a.d) - Math.abs(b.d))[0];
}

/** N705: the expiry-day close against each strike, or "—" on runs that did not record it. */
function expiryLine(
  legs: readonly CycleLeg[],
  rec: { on: string; underlyingClose: string } | null,
  underlying: string,
): string {
  if (!rec) return `${underlying} at the expiry-day close: ${NOT_RECORDED} (not recorded).`;
  const close = Number(rec.underlyingClose);
  const each = legs
    .filter((l) => l.strike !== null && l.right)
    .map((l) => {
      const itm = l.right === 'put' ? (l.strike as number) - close : close - (l.strike as number);
      return itm > 0
        ? `${legName(l)} ${price(itm)} in the money`
        : itm === 0
          ? `${legName(l)} at the money`
          : `${legName(l)} out of the money by ${price(-itm)}`;
    });
  return `${underlying} ${price(close)} at the ${storyDay(rec.on)} close (expiry day)${each.length ? `: ${each.join('; ')}` : ''}.`;
}

function closingRange(checks: readonly ProcessExitCheck[], underlying: string): string | null {
  if (checks.length === 0) return null;
  let lo = checks[0] as ProcessExitCheck;
  let hi = lo;
  for (const c of checks) {
    if (Number(c.underlyingClose) < Number(lo.underlyingClose)) lo = c;
    if (Number(c.underlyingClose) > Number(hi.underlyingClose)) hi = c;
  }
  return `${underlying} closing range while held: low ${price(lo.underlyingClose)} (${storyDay(lo.on)}), high ${price(hi.underlyingClose)} (${storyDay(hi.on)}).`;
}

export function cycleStory(input: {
  cycle: ProcessCycle;
  /** The cycle before it, for the entry rule's words. */
  previous: ProcessCycle | null;
  skips: readonly SkipStretch[];
  report: Parameters<typeof cycleReadings>[0];
  /**
   * The block's exits from the run's own version (optionRoll aside); null while
   * that version isn't loaded or the block can't be found.
   */
  exits: readonly ProcessExit[] | null;
  ivGate: boolean;
}): CycleStory {
  const { cycle: c, previous } = input;
  const readings = cycleReadings(input.report, c.cycle);
  const entry = readings?.entry ?? null;
  const checks = readings?.checks ?? null;
  const underlying =
    c.legs.map((l) => occParts(l.symbol)?.underlying).find(Boolean) ?? 'The underlying';

  // 1 · Entered
  let rule: string;
  if (!previous) rule = "The run's first scheduled entry check opened it.";
  else {
    const since = previous.closedOn ?? previous.filledOn;
    const skipped = input.skips
      .filter((s) => s.from > since && s.to < c.filledOn)
      .reduce((n, s) => n + s.days.length, 0);
    rule = `Cycle ${previous.cycle} ${previous.closedOn ? `closed ${storyDay(previous.closedOn)}` : 'was still open'}; ${
      skipped > 0
        ? `the entry was skipped on ${skipped} session${skipped === 1 ? '' : 's'}, then the next scheduled check opened this one.`
        : 'the next scheduled entry check opened this one.'
    }`;
  }
  const legs: StoryLeg[] = c.legs.map((l) => {
    const read = entry?.legs.find((x) => x.symbol === l.symbol);
    const atFill = l.expiry
      ? Math.round(
          (Date.parse(`${l.expiry}T12:00:00Z`) - Date.parse(`${l.openedOn}T12:00:00Z`)) /
            86_400_000,
        )
      : null;
    return {
      contract: l.words,
      side: l.side === 'sold' ? 'Sold' : 'Bought',
      strike: l.strike === null ? NOT_RECORDED : price(l.strike),
      delta: read?.delta == null ? NOT_RECORDED : deltaWords(read.delta),
      dte: read
        ? `${read.dte} at the decision${atFill !== null ? `, ${atFill} at the fill` : ''}`
        : atFill !== null
          ? `${NOT_RECORDED} at the decision, ${atFill} at the fill`
          : NOT_RECORDED,
      fill: price(l.openPrice),
    };
  });
  const reserveEach = entry?.reserveEach ? Number(entry.reserveEach) * (entry.count || 1) : null;

  // 2 · Held
  const held: string[] = [];
  if (!checks)
    held.push(`Exit checks: ${NOT_RECORDED} (not recorded on runs made before Dec 11, 2026).`);
  else if (checks.length === 0) held.push('No session was held at a close.');
  else {
    const exits = input.exits;
    if (exits && exits.length > 0) held.push(...exitLines(exits, checks));
    else if (exits) {
      held.push('No exits set — held to expiry.');
      const range = closingRange(checks, underlying);
      if (range) held.push(range);
    } else held.push(`Exit rules: ${NOT_RECORDED} (the run's version is not loaded).`);
    const near = closestApproach(c.legs, checks, underlying);
    if (near) held.push(near);
  }

  // 3 · Disposed
  const lines: string[] = [];
  if (c.status === 'open') lines.push('Still open at the end of the run.');
  else {
    if (c.kind === 'proximity') {
      const f = checks?.find((x) => x.fired === 'proximity');
      if (f) {
        const close = Number(f.underlyingClose);
        const near = nearestShort(c.legs, close);
        lines.push(
          `${underlying} ${price(close)} on the ${storyDay(f.on)} close, the session before expiry: the short ${near ? legName(near.l) : 'strike'} was ${near ? signedPct(near.d) : NOT_RECORDED} from it (within 2%), so every leg closed at the expiry-day open.`,
        );
      } else lines.push(`The session-before-expiry reading: ${NOT_RECORDED}.`);
    } else if (c.kind === 'target' || c.kind === 'stop' || c.kind === 'dte') {
      const want =
        c.kind === 'target' ? 'optionTarget' : c.kind === 'stop' ? 'optionStop' : 'optionDte';
      const f = checks?.find((x) => x.fired === want);
      lines.push(
        f
          ? `${c.kind === 'dte' ? `${f.dte} days left` : checkReading(f)}; filled at the next open.`
          : `The reading that fired: ${NOT_RECORDED}.`,
      );
    } else if (c.kind === 'delta') {
      // N714: the delta exit's reading, as the check that fired recorded it.
      const f = checks?.find((x) => x.fired === 'optionDelta');
      lines.push(
        f
          ? `${deltaReading(f)}; filled at the next open.`
          : `The reading that fired: ${NOT_RECORDED}.`,
      );
    } else if (c.kind === 'pin') {
      // N715: the expiry-day close of sold legs in the money, on the expiry day's close.
      lines.push(expiryLine(c.legs, readings?.expiryClose ?? null, underlying));
    } else if (c.kind === 'expiry_close' || c.kind === 'expiry_sold') {
      // The 2% rule can fire and still not fill: a leg with no trade at the expiry-day
      // open holds the whole set, which then closes at the expiry-day close.
      const f = checks?.find((x) => x.fired === 'proximity');
      if (f) {
        const n = nearestShort(c.legs, Number(f.underlyingClose));
        lines.push(
          `The 2% rule fired on the ${storyDay(f.on)} close, the session before expiry: ${underlying} ${price(f.underlyingClose)}, the short ${n ? `${legName(n.l)} ${signedPct(n.d)}` : `strike ${NOT_RECORDED}`} from it. A leg had no trade to fill at the expiry-day open, so the set was bought back at the expiry-day close instead.`,
        );
      }
      lines.push(expiryLine(c.legs, readings?.expiryClose ?? null, underlying));
    }
    for (const l of c.legs)
      lines.push(
        `${l.words}: ${l.closeWords ?? (l.closePrice !== null ? `closed at ${price(l.closePrice)}` : NOT_RECORDED)}`,
      );
  }

  // 4 · Money
  const net = c.status === 'open' ? c.openPnl : c.net;
  return {
    entered: {
      decided: c.decidedOn ? `${storyDay(c.decidedOn)} at the close` : NOT_RECORDED,
      filled: `${storyDay(c.filledOn)} at the open`,
      rule,
      underlying: entry
        ? `${underlying} ${price(entry.underlyingClose)} at the decision close`
        : NOT_RECORDED,
      legs,
      credit: c.credit >= 0 ? `${money(c.credit)} credit` : `${money(Math.abs(c.credit))} debit`,
      reserveAtDecision:
        reserveEach === null
          ? NOT_RECORDED
          : `${money(reserveEach)}, sized on the decision day's closes`,
      reserveHeld:
        c.reserve === null
          ? NOT_RECORDED
          : `${money(c.reserve)}, on the fill prices (the return basis)`,
      // N720: the reading the gate passed on, in the sit-out lines' words.
      ivGate: entry?.ivGate
        ? `${entry.ivGate.rolled ? "The roll's replacement: " : ''}${underlying}'s IV percentile ${twoDecimalsPlain(entry.ivGate.percentile)} on ${entry.ivGate.asOf}, inside ${entry.ivGate.range}.`
        : input.ivGate
          ? 'IV percentile range: inside it at this decision (not recorded on runs made before Dec 13, 2026).'
          : null,
      entryChecks: c.entryChecks,
    },
    held,
    disposed: { label: CLOSE_LABELS[c.kind], lines },
    money: {
      legs: c.legs.map((l) => ({
        contract: l.words,
        entry: `${l.side === 'sold' ? 'Sold' : 'Bought'} at ${price(l.openPrice)}`,
        exit:
          l.closePrice === null
            ? 'Still held'
            : `${l.side === 'sold' ? 'bought back' : 'sold'} at ${price(l.closePrice)}`,
        result: l.result === null ? NOT_RECORDED : formatSignedMoney(l.result),
      })),
      slippage: money(c.slippage),
      net:
        net === null
          ? NOT_RECORDED
          : `${formatSignedMoney(net)}${c.status === 'open' ? ' open' : ''}`,
      equity:
        c.equityBefore === null
          ? NOT_RECORDED
          : `${money(c.equityBefore)} → ${c.equityAfter === null ? 'still open' : money(c.equityAfter)}`,
    },
  };
}
