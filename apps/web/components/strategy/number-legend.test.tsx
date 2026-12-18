import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NumberLegend } from './number-legend';

const assetClass = [
  { code: 'S', meaning: 'Stock' },
  { code: 'E', meaning: 'ETF' },
  { code: 'A', meaning: 'Multi-asset' },
];
const timeframe = [
  { code: 'D', meaning: 'Days' },
  { code: 'N', meaning: 'Minutes' },
];

describe('number legend (N790)', () => {
  it('explains a number from the list letter by letter', () => {
    const html = renderToStaticMarkup(
      <NumberLegend assetClass={assetClass} timeframe={timeframe} example="S00102-EN" />,
    );
    expect(html).toContain('What the number letters mean');
    expect(html).toContain('S00102-EN');
    expect(html).toContain('E is what it trades (ETF)');
    expect(html).toContain('N is how often it decides (Minutes)');
    expect(html).toContain('Multi-asset');
  });

  it('falls back to a sample number when the list has none', () => {
    const html = renderToStaticMarkup(
      <NumberLegend assetClass={assetClass} timeframe={timeframe} example={null} />,
    );
    expect(html).toContain('S00417-SD');
    expect(html).toContain('S is what it trades (Stock)');
  });
});
