import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CycleCounts } from './cycle-counts';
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
    expect(html).toContain('32% (19 of 60)');
    expect(html).toContain('746.06');
  });
});
