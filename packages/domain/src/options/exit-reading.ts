import { shownPct } from '../decimals';
import Decimal from 'decimal.js';
import { optionQuoteProblem, quoteMid, type OptionQuote } from './quotes';

/**
 * N668 (ADR 0184, Yong's pick B on Dec 9 2026): what an options exit check
 * reads. Each leg needs a current two-sided quote (no older than the 60-second
 * limit, any spread); while one has none, nothing is judged. The profit target
 * reads the cost to close at the touch (a short bought back at the ask, a long
 * sold at the bid), so a wide spread counts against it instead of the mid
 * hiding it; the credit-multiple stop keeps the mid, so a wide quote can't
 * fire it early.
 */
export interface ExitLegQuote {
  /** −1 for a sold leg (held short), +1 for a bought one. */
  sign: 1 | -1;
  /** Per share, at the open. */
  openPrice: Decimal.Value;
  quote: OptionQuote | undefined;
  /** "EEM 58 put". */
  words: string;
}

export interface ExitReading {
  /** Per leg, the mid now; undefined for every leg when a quote failed the gate. */
  mids: (Decimal | undefined)[];
  /** Per leg, the price a close gets now: the ask for a short, the bid for a long. */
  touches: (Decimal | undefined)[];
  /** The first leg's gate failure in words ("EEM 55 put: its quote was 67 seconds old (the limit is 60)"). */
  gate: string | undefined;
  /** One line per leg: "EEM 58 put (short): bid 1.80 · ask 2.08 · mid 1.94 · spread 14.4% · 3 s old". */
  lines: string[];
}

const money = (d: Decimal.Value) => new Decimal(d).toFixed(2);

export function readExitQuotes(legs: readonly ExitLegQuote[], now: Date): ExitReading {
  const lines: string[] = [];
  let gate: string | undefined;
  const mids: (Decimal | undefined)[] = [];
  const touches: (Decimal | undefined)[] = [];
  for (const l of legs) {
    const q = l.quote;
    const side = l.sign < 0 ? 'short' : 'long';
    const problem = optionQuoteProblem({
      quote: q,
      now,
      marketOpen: true,
      maxSpreadPct: 100_000,
      contract: l.words,
    });
    const mid = q ? quoteMid(q) : undefined;
    if (!q || !mid) {
      lines.push(`${l.words} (${side}): no two-sided quote`);
    } else {
      const age = Math.max(0, Math.round((now.getTime() - Date.parse(q.at)) / 1000));
      const spread = mid.gt(0)
        ? new Decimal(q.ask).minus(q.bid).div(mid).times(100).toFixed(2)
        : '—';
      lines.push(
        `${l.words} (${side}): bid ${money(q.bid)} · ask ${money(q.ask)} · mid ${mid.toFixed(2)} · spread ${shownPct(spread)}% · ${age} s old`,
      );
    }
    if (problem) gate ??= `${l.words}: ${problem.why}`;
    mids.push(mid);
    touches.push(q ? new Decimal(l.sign < 0 ? q.ask : q.bid) : undefined);
  }
  if (gate)
    return { mids: legs.map(() => undefined), touches: legs.map(() => undefined), gate, lines };
  return { mids, touches, gate, lines };
}
