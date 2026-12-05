import { createDefinition } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { strategySummary } from './strategy-summary';

const riskLine = (lines: string[]) => lines.find((l) => l.startsWith('Risk limits:'));

describe('the strategy summary agents read: risk limits', () => {
  it('names the whole-strategy trailing stop when one is set (S00039 review)', () => {
    const def = createDefinition();
    def.risk = { ...def.risk, trailingStopPct: '1' };
    expect(riskLine(strategySummary(def, () => undefined))).toContain(
      '1% trailing stop on the whole strategy (closes every position)',
    );
  });
  it('says nothing of a trailing stop when there is none (new strategies, N591)', () => {
    const def = createDefinition();
    expect(def.risk.trailingStopPct).toBeUndefined();
    expect(riskLine(strategySummary(def, () => undefined))).not.toContain('trailing stop');
  });
});
