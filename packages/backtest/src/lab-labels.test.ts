import {
  holdingCondition,
  labLabelAt,
  nyDate,
  type Comparison,
  type ConditionNode,
  type LabWin,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { meanReversionRsi2, SPY, spyBars } from './fixtures/spy-strategies';
import { inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * Pattern Lab labels trade the way the app's back test trades (P1b, N746):
 * for every cycle the engine runs with the label's exits as Exit when
 * conditions, the label of the session Entry was decided on names the same
 * exit session and the same fill prices, to 1e-9.
 */

const INSTRUMENTS = new Map<string, InstrumentRef>([
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
]);
const bars = spyBars(640);
const days = bars.map((b) => nyDate(new Date(Date.parse(b.end) - 1)));
const series = {
  open: bars.map((b) => b.open.toNumber()),
  close: bars.map((b) => b.close.toNumber()),
};

const held = (id: string, field: string, op: 'gte' | 'lt', value: string) =>
  holdingCondition(id, SPY, field, op as 'gte', value) as unknown as Comparison;

function withExits(win: LabWin): StrategyDefinition {
  const def = meanReversionRsi2();
  const children: ConditionNode[] =
    win.kind === 'triple_barrier'
      ? [
          held('t', 'gain_pct', 'gte', String(win.targetPct)),
          { ...held('s', 'gain_pct', 'gte', String(-win.stopPct)), operator: 'lte' },
          held('d', 'days_held', 'gte', String(win.sessions)),
        ]
      : [held('d', 'days_held', 'gte', String(win.kind === 'spike' ? win.bars : win.sessions))];
  def.exit.condition = { kind: 'group', id: 'exit', op: 'or', negate: false, children };
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  return def;
}

function reconcile(win: LabWin) {
  const result = simulate({
    definition: withExits(win),
    instruments: INSTRUMENTS,
    inputs: inputs('2023-02-01', '2025-06-30', { slippageBps: '5' }),
    data: loaded({ [SPY]: bars }),
  });
  const dayOf = (iso: string) => nyDate(new Date(iso));
  const buys = result.fills.filter((f) => f.side === 'buy');
  const sells = result.fills.filter((f) => f.side !== 'buy');
  let compared = 0;
  for (const [i, buy] of buys.entries()) {
    const sell = sells[i];
    if (!sell) continue; // still open at the end
    const entryIndex = days.indexOf(dayOf(buy.time));
    const label = labLabelAt(series, entryIndex - 1, win, 5);
    expect(label, `cycle ${i + 1}`).not.toBeNull();
    expect(days[label!.entryIndex]).toBe(dayOf(buy.time));
    expect(days[label!.exitIndex], `cycle ${i + 1} exit`).toBe(dayOf(sell.time));
    // The engine prints fills to 4 places (half up); compare at that precision.
    expect(Math.abs(label!.entryPrice - Number(buy.price))).toBeLessThanOrEqual(0.00005 + 1e-9);
    expect(Math.abs(label!.exitPrice - Number(sell.price))).toBeLessThanOrEqual(0.00005 + 1e-9);
    // Unrounded, the fills are the bar opens with 5 bps each way.
    const entry = bars[label!.entryIndex]!.open.times(1.0005).toNumber();
    const exit = bars[label!.exitIndex]!.open.times(0.9995).toNumber();
    expect(Math.abs(label!.entryPrice - entry)).toBeLessThan(1e-9);
    expect(Math.abs(label!.exitPrice - exit)).toBeLessThan(1e-9);
    expect(Math.abs(label!.ret - (exit / entry - 1))).toBeLessThan(1e-9);
    compared++;
  }
  return compared;
}

describe('Pattern Lab labels reconcile with the back test (N746)', () => {
  it('triple barrier +6% / −4% / 10 sessions', () => {
    expect(
      reconcile({ kind: 'triple_barrier', targetPct: 6, stopPct: 4, sessions: 10 }),
    ).toBeGreaterThan(5);
  });

  it('a tight barrier that hits target and stop often', () => {
    expect(
      reconcile({ kind: 'triple_barrier', targetPct: 1.5, stopPct: 1, sessions: 10 }),
    ).toBeGreaterThan(10);
  });

  it('forward return over 5 sessions', () => {
    expect(reconcile({ kind: 'forward_return', sessions: 5 })).toBeGreaterThan(5);
  });
});
