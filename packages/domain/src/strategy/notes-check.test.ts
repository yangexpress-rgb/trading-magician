import { describe, expect, it } from 'vitest';
import { copiedNotes, notesProblems } from './notes-check';
import type { StrategyDefinition } from './schema';
import { STOCK_A, validDefinition } from './test-fixtures';

/** Notes against the rules (N787, spec Dec 18 P2-8). */

const SPY = '00000000-0000-4000-8000-0000000000c1';
const symbols = {
  of: (id: string) => (id === STOCK_A ? 'XLF' : id === SPY ? 'SPY' : undefined),
  known: (s: string) => ['XLF', 'SPY', 'QQQ'].includes(s),
};

/** S00112-shaped: S&P 500 picks, 10% of a $5,000 initial capital each. */
function s00112(): StrategyDefinition {
  const def = validDefinition();
  def.initialCapital = '5000';
  def.trade = {
    kind: 'group',
    universe: { type: 'builtin', id: 'sp500' },
  } as StrategyDefinition['trade'];
  def.entry.orders = def.entry.orders.map((o) => ({
    ...o,
    quantity: { type: 'pct_capital', value: '10', rounding: 'down' },
  }));
  def.risk = {
    ...def.risk,
    maxOrderNotional: '5000',
    maxStrategyExposure: '60000',
    dailyLossLimit: '1500',
  };
  return def;
}
const messages = (notes: string, def: StrategyDefinition) =>
  notesProblems(notes, def, symbols).map((p) => p.message);

describe('notes against the rules (N787)', () => {
  it('warns on an S00112-style mismatch: $5,000 per pick in the notes, $500 in the rules', () => {
    const m = messages('Buys $5,000 per pick from the S&P 500.', s00112());
    expect(m).toEqual([
      'The notes say $5,000 per pick; the rules put $500 (10.00% of the $5,000 initial capital) per pick',
    ]);
  });
  it('passes S00112’s own notes, which agree with its rules', () => {
    const notes =
      'Bottom-quintile returns spiked +8.00% within 15 days in 57.00% of holdout cases. Buys 10.00% of the $5,000 initial capital, so $500 per pick; $5,000 max order, $60,000 exposure cap, Alpaca paper.';
    expect(messages(notes, s00112())).toEqual([]);
  });
  it('checks the starting capital, limits and daily loss the notes give', () => {
    const m = messages('$10,000 initial capital, $2,000 daily loss limit.', s00112());
    expect(m).toEqual([
      'The notes give a starting capital of $10,000; the rules say $5,000',
      'The notes give a daily loss limit of $2,000; the rules say $1,500',
    ]);
  });
  it('checks exit percentages against the exit rules', () => {
    // validDefinition exits below 95; no 8% anywhere.
    expect(messages('Sells on an 8.00% trailing stop.', validDefinition())).toEqual([
      'The notes give 8.00% for an exit (“8.00% trailing stop”); no exit in the rules uses 8.00%',
    ]);
    const def = validDefinition();
    def.risk = { ...def.risk, trailingStopPct: '8' };
    expect(messages('Sells on an 8.00% trailing stop.', def)).toEqual([]);
  });
  it('names a symbol the notes mention that the rules neither trade nor read', () => {
    expect(messages('Trades XLF; compare with QQQ.', validDefinition())).toEqual([
      'The notes name QQQ; the rules neither trade nor read it',
    ]);
  });
  it('marks a copy’s notes until they are edited', () => {
    const notes = copiedNotes('S00112-SD', 'Buys $500 per pick.');
    expect(notes.startsWith('Copied notes from S00112-SD')).toBe(true);
    expect(notesProblems(notes, s00112(), symbols).map((p) => p.code)).toEqual(['notes_copied']);
    expect(copiedNotes('S00112-SD', '  ')).toBe('');
  });
});
