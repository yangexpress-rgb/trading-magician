import { pctNumber, shownPct } from '../decimals';
import Decimal from 'decimal.js';
import { regularSession } from '../market/calendar';
import { SAFETY_CLOSE_LABELS } from '../execution/safety-close';
import type { ProcessExit } from './schema';

/**
 * The missing exits (brief v0.1, 2026-12-13; N714, N715, ADR 0198): two block
 * exits that read each sold leg on its own, beside the four that read the
 * position as a whole (`blockExitDue`), which they never change.
 *
 * - Delta touch (A): a sold leg's absolute delta reaches the threshold. The
 *   delta comes from the same source the Entry's delta rule uses: the
 *   broker's Greeks on paper where it has them, else the app's own delta
 *   implied from the contract's own price (D1, Yong 2026-12-13). A leg with
 *   no usable price, or whose implied volatility can't be solved, has no
 *   delta: its check is skipped and said so, never guessed.
 * - Expiry-day pin-risk close (B): on the expiry date, from the set time, a
 *   sold leg in the money, or within the buffer of its strike, closes; the
 *   others ride to expiry. On a sold set it replaces the built-in 15:00
 *   whole-set close (D2 (b)); the day-before 2% rule still applies.
 */

export type DeltaExit = Extract<ProcessExit, { kind: 'optionDelta' }>;
export type PinExit = Extract<ProcessExit, { kind: 'optionPin' }>;

export const deltaExitOf = (exits: readonly ProcessExit[] | undefined): DeltaExit | undefined =>
  exits?.find((e): e is DeltaExit => e.kind === 'optionDelta');

export const pinExitOf = (exits: readonly ProcessExit[] | undefined): PinExit | undefined =>
  exits?.find((e): e is PinExit => e.kind === 'optionPin');

/** The exits `blockExitDue` reads (the four existing ones, roll aside): the new ones are judged here. */
export const positionExits = (exits: readonly ProcessExit[] | undefined): ProcessExit[] =>
  (exits ?? []).filter(
    (e) => e.kind !== 'optionRoll' && e.kind !== 'optionDelta' && e.kind !== 'optionPin',
  );

/** Where a delta came from: the broker's Greeks, or the app's own from the contract's price. */
export type DeltaSource = 'broker' | 'app';

export interface LegDeltaReading {
  /** The leg's key: its contract symbol. */
  symbol: string;
  /** "SPY 640 put". */
  words: string;
  /** The signed delta read, or undefined when there was none. */
  delta?: number | undefined;
  source?: DeltaSource | undefined;
  /** Why there is no delta, in words: "no quote", "no trade that day". */
  missing?: string | undefined;
}

export interface DeltaTouch {
  /** The sold legs whose |delta| reached the threshold. */
  touched: LegDeltaReading[];
  /** The sold legs with no delta: skipped, never guessed (A2). */
  skipped: LegDeltaReading[];
  /** Every sold leg read, in order. */
  read: LegDeltaReading[];
}

/**
 * A2: whether the delta-touch exit fires on the sold legs read. A leg fires
 * when |delta| ≥ the threshold; a leg with no delta is skipped and listed.
 * Undefined when the exit isn't armed.
 */
export function deltaTouch(
  exit: DeltaExit | undefined,
  legs: readonly LegDeltaReading[],
): DeltaTouch | undefined {
  if (!exit) return undefined;
  const at = new Decimal(exit.delta);
  const touched: LegDeltaReading[] = [];
  const skipped: LegDeltaReading[] = [];
  for (const l of legs) {
    if (l.delta === undefined || !Number.isFinite(l.delta)) skipped.push(l);
    else if (new Decimal(Math.abs(l.delta)).gte(at)) touched.push(l);
  }
  return { touched, skipped, read: [...legs] };
}

/** "−0.52 (broker)". */
export function deltaWords(l: LegDeltaReading): string {
  if (l.delta === undefined) return `no delta${l.missing ? ` (${l.missing})` : ''}`;
  const d = l.delta.toFixed(2).replace('-', '−');
  return `${d}${l.source ? ` (${l.source})` : ''}`;
}

/** The exit-check line: "Block 1 delta exit at 0.50: SPY 640 put −0.31 (broker) · SPY 700 call 0.22 (app)". */
export function deltaCheckLine(blockLabel: string, exit: DeltaExit, t: DeltaTouch): string {
  const legs = t.read.map((l) => `${l.words} ${deltaWords(l)}`).join(' · ');
  return `${blockLabel} delta exit at ${exit.delta}: ${legs || 'no sold leg held'}`;
}

/** "Not judged for SPY 640 put: no delta (no quote)": one line per skipped leg (A2). */
export function deltaSkipLines(t: DeltaTouch): string[] {
  return t.skipped.map((l) => `Delta exit not judged for ${l.words}: ${deltaWords(l)}`);
}

/** The close's reason: "Closed early: Block 1 (…)'s delta exit fired: delta −0.52 (broker) on the SPY 640 put, at 0.50, so the app closes every leg of the set …". */
export function deltaExitReason(
  blockName: string,
  exit: DeltaExit,
  touched: readonly LegDeltaReading[],
  what: 'set' | 'leg' | 'contract',
): string {
  const legs = touched.map((l) => `delta ${deltaWords(l)} on the ${l.words}`).join('; ');
  const closes =
    what === 'set'
      ? 'every leg of the set'
      : what === 'leg'
        ? touched.length > 1
          ? 'the touched legs only'
          : 'the touched leg only'
        : 'the contract';
  return `Closed early: ${blockName}'s delta exit fired: ${legs}, at ${exit.delta}, so the app closes ${closes}${what === 'leg' ? '; the other legs stay open' : " and the block's Closed early transition follows"}.`;
}

// ---------------------------------------------------------------------------
// B: the expiry-day pin-risk close
// ---------------------------------------------------------------------------

/**
 * Whether the pin-risk close's time has come: the expiry date in New York
 * time, at or after `time`. On an early-close day the time moves back by the
 * same distance to the close, as the built-in 15:00 close does (§8.3).
 */
export function pinTimeReached(exit: PinExit, expiry: string, now: Date, today: string): boolean {
  if (today !== expiry) return false;
  const session = regularSession(expiry);
  if (!session) return false;
  const [h, m] = exit.time.split(':').map(Number) as [number, number];
  const at = Date.parse(session.close) - ((16 - h) * 60 - m) * 60_000;
  return now.getTime() >= at;
}

/**
 * B: whether a leg is in the money on the underlying's price, or within
 * `bufferPct` % of its strike (0 = strictly in the money).
 */
export function pinLegDue(
  leg: { right: 'call' | 'put'; strike: Decimal.Value },
  underlyingPrice: Decimal.Value,
  bufferPct: Decimal.Value,
): boolean {
  const s = new Decimal(underlyingPrice);
  const k = new Decimal(leg.strike);
  if (!s.gt(0) || !k.gt(0)) return false;
  const itm = leg.right === 'put' ? s.lt(k) : s.gt(k);
  if (itm) return true;
  const buf = new Decimal(bufferPct);
  if (!buf.gt(0)) return false;
  return s.minus(k).abs().div(k).times(100).lte(buf);
}

/** "in the money" or "0.3% from its strike". */
export function pinLegWords(
  leg: { right: 'call' | 'put'; strike: Decimal.Value },
  underlyingPrice: Decimal.Value,
): string {
  const s = new Decimal(underlyingPrice);
  const k = new Decimal(leg.strike);
  const itm = leg.right === 'put' ? s.lt(k) : s.gt(k);
  if (itm) return 'in the money';
  return `${pctNumber(s.minus(k).abs().div(k).times(100).toNumber())}% from its strike`;
}

/**
 * The pin-risk close's reason. It starts with the expiry-day close's label, so
 * the leg's close counts as Expired, like the built-in close it replaces.
 */
export function pinExitReason(
  blockName: string,
  exit: PinExit,
  legWords: string,
  how: string,
  underlyingPrice: Decimal.Value,
  sold = true,
): string {
  const buffer =
    Number(exit.bufferPct) > 0 ? ` or within ${shownPct(exit.bufferPct)}% of its strike` : '';
  const at = new Decimal(underlyingPrice).toFixed(2);
  if (!sold)
    return `${SAFETY_CLOSE_LABELS.closed_before_expiry}: ${blockName}'s expiry-day close: the bought ${legWords} expires today in the money at ${at}, so it is sold from ${exit.time} ET rather than exercised; out-of-the-money legs ride to expiry.`;
  return `${SAFETY_CLOSE_LABELS.closed_before_expiry}: ${blockName}'s expiry-day close: the sold ${legWords} expires today and is ${how} at ${at} from ${exit.time} ET (it closes when in the money${buffer}); out-of-the-money legs ride to expiry.`;
}

/** The exit in words, as the editor sets it. */
export function legExitWords(exit: DeltaExit | PinExit, set: boolean): string {
  if (exit.kind === 'optionDelta')
    return `Close ${set && exit.scope !== 'leg' ? 'the legs' : set ? 'the touched leg' : 'it'} when a sold leg's delta reaches ${exit.delta}`;
  const buffer =
    Number(exit.bufferPct) > 0 ? ` or within ${shownPct(exit.bufferPct)}% of its strike` : '';
  return `On expiry day from ${exit.time} ET, close a sold leg in the money${buffer}`;
}
