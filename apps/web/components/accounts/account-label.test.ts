import { describe, expect, it } from 'vitest';
import { accountButtonText, accountTail, buttonAccounts, firstWords } from './account-label';

describe('accountButtonText (N487)', () => {
  it('puts the mode first and drops the words paper or live', () => {
    expect(accountButtonText('Alpaca paper ••••4BD4', 'paper')).toBe('PAPER-Alpaca ****4BD4');
    expect(accountButtonText('Alpaca live ••••77AA', 'live')).toBe('LIVE-Alpaca ****77AA');
  });
  it('keeps a renamed account’s own name', () => {
    expect(accountButtonText('Swing book', 'paper')).toBe('PAPER-Swing book');
    expect(accountButtonText('Paper', 'paper')).toBe('PAPER-Paper');
  });
});

describe('buttonAccounts (N487)', () => {
  const accounts = [
    { id: 'a', on: true },
    { id: 'b', on: false },
  ];
  it('lists only accounts turned on', () => {
    expect(buttonAccounts(accounts, undefined).map((a) => a.id)).toEqual(['a']);
  });
  it('keeps the chosen account even when it is off', () => {
    expect(buttonAccounts(accounts, 'b').map((a) => a.id)).toEqual(['a', 'b']);
  });
});

describe('accountTail and firstWords (N491)', () => {
  it('shows the last 4 of the masked number', () => {
    expect(accountTail('Alpaca paper ••••4BD4')).toBe('...4BD4');
    expect(accountTail('Paper account')).toBe('Paper...');
  });
  it('keeps the first words', () => {
    expect(firstWords('Rebalance to Defend: buy SQQQ', 3)).toBe('Rebalance to Defend:...');
    expect(firstWords('Buy A', 3)).toBe('Buy A');
  });
});
