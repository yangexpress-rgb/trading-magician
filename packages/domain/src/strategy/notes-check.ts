import { pctNumber, shownPct, TWO_DECIMALS } from '../decimals';
import Decimal from 'decimal.js';
import type { ConditionNode, StrategyDefinition } from './schema';

/**
 * Notes against the rules (N787, spec Dec 18 P2-8). A strategy's free text is
 * its Notes; the generated summary is what it does. Notes drift: a copy keeps
 * its source's text, and an edit to the rules leaves the words behind. This
 * reads the dollar amounts, percentages and symbols the notes tie to a part of
 * the rules ("$500 per pick", "$5,000 initial capital", "8% trailing stop",
 * "SPY") and says where the rules say something else. Amounts the notes don't
 * tie to a part ("57% of cases") are left alone, so prose stays free.
 */

export const NOTES_MISMATCH_CODE = 'notes_mismatch';
export const NOTES_COPIED_CODE = 'notes_copied';

/** The line a copy's notes start with until someone edits them. */
export const COPIED_NOTES_PREFIX = 'Copied notes';
export const copiedNotes = (from: string, notes: string): string =>
  notes.trim() === ''
    ? ''
    : `${COPIED_NOTES_PREFIX} from ${from}: check them against this copy's rules.\n\n${notes}`;

export interface NotesProblem {
  code: typeof NOTES_MISMATCH_CODE | typeof NOTES_COPIED_CODE;
  message: string;
}

const AMOUNT = String.raw`\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(k|K)?`;
const PCT = String.raw`([+-]?\d+(?:\.\d+)?)\s?%`;

const money = (m: RegExpExecArray, at = 1): Decimal => {
  const whole = (m[at] ?? '0').replaceAll(',', '');
  const cents = m[at + 1] ? `.${m[at + 1]}` : '';
  const v = new Decimal(`${whole}${cents}`);
  return m[at + 2] ? v.times(1000) : v;
};
const dollars = (v: Decimal) =>
  `$${v.toDecimalPlaces(2).toNumber().toLocaleString('en-US', TWO_DECIMALS)}`;
const near = (a: Decimal, b: Decimal) =>
  a
    .minus(b)
    .abs()
    .lte(Decimal.max(b.abs().times(0.01), new Decimal('0.01')));

function constantsIn(node: ConditionNode | undefined, out: Decimal[]) {
  if (!node) return;
  if (node.kind === 'group') {
    for (const c of node.children) constantsIn(c, out);
    return;
  }
  if (node.kind !== 'comparison') return;
  for (const side of [node.right, node.upper])
    if (side && side.kind === 'constant' && Number.isFinite(Number(side.value)))
      out.push(new Decimal(side.value).abs());
}

/** Words the symbol check never reads as a ticker. */
const NOT_TICKERS = new Set([
  'A',
  'I',
  'AND',
  'OR',
  'NOT',
  'THE',
  'ETF',
  'ETFS',
  'RSI',
  'ATR',
  'ATM',
  'OTM',
  'ITM',
  'IV',
  'DTE',
  'USD',
  'SP',
  'S',
  'P',
  'SMA',
  'EMA',
  'MACD',
  'VWAP',
  'NYSE',
  'SEC',
  'CEO',
  'EPS',
  'PE',
  'AI',
  'ML',
  'US',
  'IEX',
  'SIP',
  'OK',
  'NO',
  'YES',
  'TBD',
]);

export function notesProblems(
  notes: string,
  def: StrategyDefinition,
  symbols: {
    /** The symbol of an instrument id. */
    of: (instrumentId: string) => string | undefined;
    /** Whether a word is a known instrument's symbol. */
    known: (symbol: string) => boolean;
  },
): NotesProblem[] {
  const out: NotesProblem[] = [];
  if (notes.trim() === '') return out;
  if (notes.trimStart().startsWith(COPIED_NOTES_PREFIX))
    out.push({
      code: NOTES_COPIED_CODE,
      message:
        'These notes were copied from the strategy this one was copied from; check them against this copy’s rules and edit them',
    });
  const capital = new Decimal(def.initialCapital ?? '10000');
  const mismatch = (message: string) => out.push({ code: NOTES_MISMATCH_CODE, message });
  const each = (re: RegExp, fn: (m: RegExpExecArray) => void) => {
    for (const m of notes.matchAll(re)) fn(m as unknown as RegExpExecArray);
  };

  // What each entry order puts in, in dollars, where the rules fix it.
  const perOrder: { value: Decimal; words: string }[] = [];
  for (const o of def.entry.orders) {
    const q = o.quantity;
    if (q.type === 'notional')
      perOrder.push({ value: new Decimal(q.value), words: dollars(new Decimal(q.value)) });
    if (q.type === 'pct_capital' || q.type === 'pct_equity') {
      const v = capital.times(q.value).div(100);
      perOrder.push({
        value: v,
        words: `${dollars(v)} (${shownPct(q.value)}% of the ${dollars(capital)} ${q.type === 'pct_capital' ? 'initial capital' : 'equity at the start'})`,
      });
    }
  }
  const perWhat = def.trade.kind === 'group' ? 'per pick' : 'per order';
  each(
    new RegExp(
      `${AMOUNT}\\s*(?:per|a|each|for each)\\s+(pick|position|order|trade|stock|name|leg|entry)\\b`,
      'gi',
    ),
    (m) => {
      const v = money(m);
      if (perOrder.length > 0 && !perOrder.some((p) => near(v, p.value)))
        mismatch(
          `The notes say ${dollars(v)} per ${m[4]?.toLowerCase()}; the rules put ${perOrder.map((p) => p.words).join(' or ')} ${perWhat}`,
        );
    },
  );

  const fixed = (re: RegExp, value: string | undefined, part: string, amountAt = 1) =>
    each(re, (m) => {
      const v = money(m, amountAt);
      if (value === undefined)
        mismatch(`The notes give a ${part} of ${dollars(v)}; the rules set none`);
      else if (!near(v, new Decimal(value)))
        mismatch(
          `The notes give a ${part} of ${dollars(v)}; the rules say ${dollars(new Decimal(value))}`,
        );
    });
  fixed(
    new RegExp(`${AMOUNT}\\s+(?:of\\s+)?(?:initial|starting)\\s+capital`, 'gi'),
    capital.toString(),
    'starting capital',
  );
  fixed(
    new RegExp(`${AMOUNT}\\s+max(?:imum)?\\.?\\s+order`, 'gi'),
    def.risk.maxOrderNotional,
    'maximum order',
  );
  fixed(
    new RegExp(`${AMOUNT}\\s+(?:max(?:imum)?\\.?\\s+)?(?:strategy\\s+)?exposure`, 'gi'),
    def.risk.maxStrategyExposure,
    'maximum exposure',
  );
  fixed(
    new RegExp(`${AMOUNT}\\s+daily\\s+loss`, 'gi'),
    def.risk.dailyLossLimit,
    'daily loss limit',
  );
  fixed(
    new RegExp(`daily\\s+loss(?:\\s+limit)?(?:\\s+of)?\\s+${AMOUNT}`, 'gi'),
    def.risk.dailyLossLimit,
    'daily loss limit',
  );

  // Percentages the notes tie to an exit or a stop.
  const exitPcts: Decimal[] = [];
  constantsIn(def.exit.condition, exitPcts);
  for (const g of def.groups ?? []) constantsIn(g.exit.condition, exitPcts);
  for (const rule of def.exit.rules ?? [])
    for (const v of Object.values(rule))
      if (typeof v === 'string' && Number.isFinite(Number(v))) exitPcts.push(new Decimal(v).abs());
  if (def.risk.trailingStopPct) exitPcts.push(new Decimal(def.risk.trailingStopPct));
  each(
    new RegExp(
      `${PCT}\\s+(?:trailing\\s+stop|stop[- ]loss|stop|(?:profit\\s+)?target|take[- ]profit|below\\s+(?:its|the)\\s+(?:best|peak|high))`,
      'gi',
    ),
    (m) => {
      const v = new Decimal(m[1] ?? '0').abs();
      if (!exitPcts.some((p) => near(v, p)))
        mismatch(
          `The notes give ${pctNumber(v.toNumber())}% for an exit (“${m[0].trim()}”); no exit in the rules uses ${pctNumber(v.toNumber())}%`,
        );
    },
  );

  // Symbols the notes name that the rules never trade (a fixed list only).
  if (def.trade.kind !== 'group' || def.trade.universe.type === 'list') {
    const traded = new Set<string>();
    for (const o of [...def.entry.orders, ...def.exit.orders]) {
      const s = symbols.of(o.instrumentId);
      if (s) traded.add(s.toUpperCase());
    }
    if (def.trade.kind === 'group' && def.trade.universe.type === 'list')
      for (const id of def.trade.universe.instrumentIds) {
        const s = symbols.of(id);
        if (s) traded.add(s.toUpperCase());
      }
    const named = new Set<string>();
    for (const m of notes.matchAll(/\b[A-Z]{1,5}\b/g)) {
      const w = m[0];
      if (NOT_TICKERS.has(w) || traded.has(w) || named.has(w) || !symbols.known(w)) continue;
      named.add(w);
    }
    // Symbols read in conditions (a market filter on SPY, VIX) are part of the rules too.
    const read = JSON.stringify(def);
    for (const w of named) {
      const readHere = [...read.matchAll(/"instrumentId":"([0-9a-f-]{36})"/g)].some(
        (x) => symbols.of(x[1] ?? '')?.toUpperCase() === w,
      );
      if (!readHere) mismatch(`The notes name ${w}; the rules neither trade nor read it`);
    }
  }
  return out;
}
