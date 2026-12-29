import { createDefinition, newWheelDefinition } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { QQQ, TQQQ, workedExample } from '@tm/domain/machine-fixtures';
import { machineSummary, strategySummary } from './strategy-summary';

const riskLine = (lines: string[]) => lines.find((l) => l.startsWith('Risk limits:'));

describe('the strategy summary agents read: risk limits', () => {
  it('names the whole-strategy trailing stop when one is set (S00039 review)', () => {
    const def = createDefinition();
    def.risk = { ...def.risk, trailingStopPct: '1' };
    expect(riskLine(strategySummary(def, () => undefined))).toContain(
      '1.00% trailing stop on the whole strategy (closes every position)',
    );
  });
  it('says nothing of a trailing stop when there is none (new strategies, N591)', () => {
    const def = createDefinition();
    expect(def.risk.trailingStopPct).toBeUndefined();
    expect(riskLine(strategySummary(def, () => undefined))).not.toContain('trailing stop');
  });
});

describe('the strategy summary agents read: options processes (N786)', () => {
  const wheel = newWheelDefinition({
    underlyingId: '00000000-0000-4000-8000-00000000000a',
    accountId: '00000000-0000-4000-8000-0000000000a1',
    price: 100,
  });
  const lines = strategySummary(wheel, (id) =>
    id === '00000000-0000-4000-8000-00000000000a' ? 'SPYM' : undefined,
  );
  it('reads the blocks one at a time with their outcomes, not as concurrent Entry legs', () => {
    expect(lines.some((l) => l.startsWith('Entry leg'))).toBe(false);
    expect(lines).toContainEqual(expect.stringContaining('Options process, 1 unit'));
    const block1 = lines.find((l) => l.startsWith('Block 1'));
    expect(block1).toContain('When the put is assigned: go to Block 2 (Sell call)');
    expect(block1).toContain('When the put expires worthless: repeat this block');
    expect(lines.find((l) => l.startsWith('Block 2'))).toContain(
      'When the call is called away: go to Block 1 (Sell put)',
    );
  });
  it('names each option leg’s right, strike rule and expiry rule', () => {
    const block1 = lines.find((l) => l.startsWith('Block 1'));
    expect(block1).toContain(
      'put options, strike nearest 0.5 delta, expiry nearest 30 days out (at least 28, skipping an expiry with no open interest yet)',
    );
    expect(lines.find((l) => l.startsWith('Block 2'))).toContain('strike 2.00% out of the money');
  });
});

describe('the strategy summary agents read: P2-8 (N787)', () => {
  it('reads a state machine as its states and rows', () => {
    const lines = machineSummary(workedExample(), (id) =>
      id === QQQ ? 'QQQ' : id === TQQQ ? 'TQQQ' : undefined,
    );
    expect(lines[0]).toMatch(/^State machine reading QQQ/);
    expect(lines.some((l) => /^State ".+": /.test(l))).toBe(true);
    const row1 = lines.find((l) => l.startsWith('Row 1'));
    expect(row1).toMatch(/: when .+, (go to ".+"|stay in the current state)\.$/);
    expect(lines.filter((l) => /^Row \d+/.test(l))).toHaveLength(
      workedExample().machine.rows.length,
    );
  });
  it('says a trailing stop flagged as set with no percentage is off on purpose', () => {
    const def = createDefinition();
    def.risk = { ...def.risk, trailingStopSet: true };
    expect(riskLine(strategySummary(def, () => undefined))).toContain(
      'no whole-strategy trailing stop (turned off on purpose)',
    );
  });
});

describe('the strategy summary agents read: Check Entry and Check Exit (N943)', () => {
  it('states both checks, with a time window in words and what carries over', () => {
    const def = createDefinition();
    def.entry.schedule = {
      which: 'every',
      bar: '5m',
      days: 'daily',
      window: { from: '15:50', to: '16:00' },
    };
    const lines = strategySummary(def, () => undefined);
    expect(lines).toContain(
      'Check Entry: Every 5-minute bar, every trading day, only between 3:50 PM and 4:00 PM ET every session.',
    );
    expect(lines).toContain('Check Exit: every bar the run steps on.');
    expect(lines.some((l) => l.startsWith('Fire-when counts'))).toBe(true);
  });
  it('states the checks without a window, and no carry line', () => {
    const def = createDefinition();
    const lines = strategySummary(def, () => undefined);
    expect(lines.some((l) => l.startsWith('Check Entry: '))).toBe(true);
    expect(lines.some((l) => l.startsWith('Fire-when counts'))).toBe(false);
  });
});
