import { newWheelDefinition, WHEEL_CALL_LEG_ID, type StrategyDefinition } from '@tm/domain';
import { writeFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EditorContext, type EditorContextValue } from './editor-context';
import { ProcessEditor } from './process-editor';

/** The process editor (N419, ADR 0127) on the Wheel preset and on a changed process. */

const UNDERLYING = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';

const ctx: EditorContextValue = {
  instruments: [],
  accounts: [{ id: ACCOUNT, nickname: 'Options paper', mode: 'paper', isDefault: true }],
  timeZone: 'America/New_York',
  baseCurrency: 'USD',
  issueAt: () => undefined,
  editable: true,
  slotMode: 'none',
  universeClasses: [],
  optionUnderlyings: [
    { id: UNDERLYING, symbol: 'SPY', latestAsOf: '2026-11-27', latestClose: '730' },
  ],
  optionsTrading: true,
};

const render = (def: StrategyDefinition) =>
  renderToStaticMarkup(
    <EditorContext.Provider value={ctx}>
      <ProcessEditor definition={def} onChange={() => undefined} />
    </EditorContext.Provider>,
  );
const wheel = () =>
  newWheelDefinition({ underlyingId: UNDERLYING, accountId: ACCOUNT, price: 730 });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the process editor (N419)', () => {
  it('opens the Wheel preset as two blocks with their transitions in words', () => {
    const html = render(wheel());
    if (process.env.PROCESS_EDITOR_HTML) writeFileSync(process.env.PROCESS_EDITOR_HTML, html);
    const t = text(html);
    expect(t).toContain('The Wheel');
    expect(t).toContain('Block 1: Sell put');
    expect(t).toContain('Block 2: Sell call');
    expect(t).toContain('When the put is assigned');
    expect(t).toContain('When the call is called away');
    expect(t).toContain('Never sell a call below what the shares cost');
    expect(t).toContain('Add a block');
    expect(t).not.toContain('Trading days before expiry');
  });

  it('a changed process is titled as one, and says on its card what can’t happen yet', () => {
    const def = wheel();
    const process = def.process ?? { units: 1, blocks: [] };
    const ended: StrategyDefinition = {
      ...def,
      process: {
        ...process,
        blocks: process.blocks.map((b) =>
          b.id === WHEEL_CALL_LEG_ID ? { ...b, on: { ...b.on, assigned: { kind: 'end' } } } : b,
        ),
      },
    };
    const html = render(ended);
    const t = text(html);
    expect(t).toContain('Options process');
    expect(t).toContain('Only a process in the Wheel’s shape can start for now');
    expect(html).toContain('<option value="end" selected="">End the process</option>');
  });
});
