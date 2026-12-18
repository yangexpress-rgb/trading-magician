import { startChecklist } from '@tm/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StartChecklist } from './lifecycle';

describe('the Start dialog checklist (N782, spec Dec 18 P1-3)', () => {
  it('shows the six items with what each needs', () => {
    const items = startChecklist({
      warnings: [{ code: 'no_backtest', message: 'This strategy has not been back tested' }],
      allocation: { ok: false, message: 'more than the account budget' },
      lossLimit: { required: false, problem: null },
      sellsOptions: false,
      test: false,
    });
    const html = renderToStaticMarkup(<StartChecklist items={items} />);
    expect(html).toContain('aria-label="Pre-start checklist"');
    expect(html.match(/<li/g)).toHaveLength(6);
    expect(html).toContain('This strategy has not been back tested');
    expect(html).toContain('more than the account budget');
    expect(html).toContain('Start refused');
    expect(html).toContain('Not applicable');
  });
});
