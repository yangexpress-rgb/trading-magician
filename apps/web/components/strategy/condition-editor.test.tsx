import type { ConditionGroup, MetricExpr } from '@tm/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ConditionTreeEditor } from './condition-editor';
import { EditorContext, type EditorContextValue } from './editor-context';

/** The Standing choice (N440, ADR 0130) in Enter when, and where it isn't offered. */

const STOCK = '00000000-0000-4000-8000-000000000001';

const ctx: EditorContextValue = {
  instruments: [],
  accounts: [],
  timeZone: 'America/New_York',
  baseCurrency: 'USD',
  issueAt: () => undefined,
  editable: true,
  slotMode: 'none',
  universeClasses: [],
};

const rate: MetricExpr = {
  kind: 'metric',
  id: 'm1',
  metric: 'rates.ust_10y',
  params: {},
  instrumentId: STOCK,
};
const tree = (operator: 'gt' | 'own_high'): ConditionGroup => ({
  kind: 'group',
  id: 'root',
  op: 'and',
  negate: false,
  children: [
    {
      kind: 'comparison',
      id: 'c1',
      left: rate,
      operator,
      ...(operator === 'gt'
        ? { right: { kind: 'constant' as const, id: 'k', value: '0.04' } }
        : {}),
    },
  ],
});
const render = (root: ConditionGroup, path: string[]) =>
  renderToStaticMarkup(
    <EditorContext.Provider value={ctx}>
      <ConditionTreeEditor root={root} onChange={() => undefined} label="Enter when" path={path} />
    </EditorContext.Provider>,
  ).replace(/\s+/g, ' ');
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the Standing choice (N440)', () => {
  it('offers No standing and the two own-year standings on a metric in Enter when', () => {
    const t = text(render(tree('gt'), ['entry', 'condition']));
    expect(t).toContain('Standing');
    expect(t).toContain('No standing');
    expect(t).toContain('Top of its own past year (90th percentile)');
    expect(t).toContain('Bottom of its own past year (10th percentile)');
    // Quintiles of the universe come in Phase 2 (N441).
    expect(t).not.toContain('quintile of the universe');
  });

  it("replaces the comparison with the standing, in the scan's words", () => {
    const html = render(tree('own_high'), ['entry', 'condition']);
    expect(html).not.toContain('id="c1-operator"');
    expect(text(html)).toContain('is at or above the 90th percentile of its own past year');
    expect(text(html)).toContain('previous 252 known values');
  });

  it("isn't offered in Exit when", () => {
    expect(text(render(tree('gt'), ['exit', 'condition']))).not.toContain('No standing');
  });
});
