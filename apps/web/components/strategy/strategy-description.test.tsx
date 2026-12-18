import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StrategyDescription } from './strategy-description';

/** N787 (spec Dec 18 P2-8): the rules in words first, the free text as Notes. */
describe('StrategyDescription', () => {
  it('leads with what the rules do and labels the free text Notes', () => {
    const html = renderToStaticMarkup(
      <StrategyDescription summary={['What to trade: XLF.']} notes="My own words" />,
    );
    expect(html.indexOf('What it does')).toBeLessThan(html.indexOf('Notes'));
    expect(html).toContain('What to trade: XLF.');
    expect(html).toContain('My own words');
    expect(html).not.toContain('notes-copied');
  });
  it('says when the notes were copied from another strategy', () => {
    const html = renderToStaticMarkup(
      <StrategyDescription
        summary={[]}
        notes={'Copied notes from S00112-SD: check them.\n\nOld'}
      />,
    );
    expect(html).toContain('data-testid="notes-copied"');
  });
});
