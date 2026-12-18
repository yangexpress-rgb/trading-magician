import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CycleCounts } from './cycle-counts';
import { RunMoney } from './run-money';
import { StrategyNumberRef } from './strategy-ref';

/** Phone cards follow today's desktop changes (N674, N677). */

describe('phone cards match the desktop lists', () => {
  it('links the S number to the execution page and the name to Strategy Lab (N674)', () => {
    const html = renderToStaticMarkup(
      <StrategyNumberRef strategyId="s1" strategyName="Bounce" strategyNumber="S00039-SD" />,
    );
    expect(html).toContain('href="/execution/strategy/s1"');
    expect(html).toContain('href="/strategy-lab/s1"');
    const unnumbered = renderToStaticMarkup(
      <StrategyNumberRef strategyId="s1" strategyName="Bounce" strategyNumber={null} />,
    );
    expect(unnumbered).not.toContain('/execution/strategy/');
  });

  it('counts completed, rejected, win rate and realized P/L over every run (N677)', () => {
    // S00039-SD on Dec 9: this run 1 completed; all runs 19 of 60 (-$746.06).
    const html = renderToStaticMarkup(
      <CycleCounts
        cycles={{ completed: 1, active: 10, rejected: 270, entering: 86 }}
        allRuns={{ runs: 2, completed: 60, rejected: 300, wins: 19, realizedPnl: '-746.06' }}
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('60 completed');
    expect(html).toContain('300 rejected');
    expect(html).toContain('10 active');
    expect(html).toContain('86 entering');
    expect(html).toContain('32.00% (19 of 60)');
    expect(html).toContain('746.06');
    expect(html).toContain('Realized P/L (all runs)');
  });

  it("names each figure's scope: Gain % this run, Realized P/L all runs (N751)", () => {
    // S00045-ED on Dec 17: one cycle closed +$1,811.35 under the previous run; the
    // current run started with a fresh $10,000 and has never entered (0%).
    const money = renderToStaticMarkup(
      <RunMoney
        run={
          {
            startingCapital: '10000.00',
            holdingsValue: '0.00',
            cash: '10000.00',
            equity: '10000.00',
            gainPct: '0',
          } as Parameters<typeof RunMoney>[0]['run']
        }
      />,
    );
    expect(money).toContain('Gain % (this run)');
    const counts = renderToStaticMarkup(
      <CycleCounts
        cycles={{ completed: 0, active: 0, rejected: 0, entering: 0 }}
        allRuns={{ runs: 2, completed: 1, rejected: 0, wins: 1, realizedPnl: '1811.35' }}
      />,
    );
    expect(counts).toContain('Realized P/L (all runs)');
    expect(counts).toContain('1,811.35');
  });
});
