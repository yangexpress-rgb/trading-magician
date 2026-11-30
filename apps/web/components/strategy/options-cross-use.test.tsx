import {
  createDefinition,
  firstCrossUseLegId,
  newWheelDefinition,
  OPTIONS_CROSS_USE_MESSAGE,
  type PlannedOrder,
  type StrategyDefinition,
} from '@tm/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NewStrategyButton } from '@/app/(app)/(trading)/strategy-lab/new-strategy';
import { EditorContext, type EditorContextValue } from './editor-context';
import { OrdersEditor } from './orders-editor';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {}, replace: () => {} }) }));

/** Strategy creation brief v0.1 (N442, N443, ADR 0131): the dialog's doors and the editor warning. */

const STOCK = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';

const ctx: EditorContextValue = {
  instruments: [],
  accounts: [{ id: ACCOUNT, nickname: 'Paper', mode: 'paper', isDefault: true }],
  timeZone: 'America/New_York',
  baseCurrency: 'USD',
  issueAt: () => undefined,
  editable: true,
  slotMode: 'none',
  universeClasses: [],
  optionsTrading: true,
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const leg = (id: string, option?: PlannedOrder['option']): PlannedOrder => ({
  id,
  legLabel: `Leg ${id}`,
  instrumentId: STOCK,
  accountId: ACCOUNT,
  side: 'buy',
  quantity: { type: 'units', value: '1', rounding: 'up' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...(option ? { option } : {}),
});
const call: PlannedOrder['option'] = {
  right: 'call',
  strikeRule: { type: 'atm' },
  expiryRule: { targetDte: 30, minDte: 7 },
};
function rules(orders: PlannedOrder[]): StrategyDefinition {
  const def = createDefinition();
  return { ...def, entry: { ...def.entry, orders } };
}
const orders = (def: StrategyDefinition) =>
  text(
    renderToStaticMarkup(
      <EditorContext.Provider value={ctx}>
        <OrdersEditor
          definition={def}
          phase="entry"
          onChange={() => undefined}
          crossUseLegId={firstCrossUseLegId(def)}
        />
      </EditorContext.Provider>,
    ),
  );

describe('the New strategy dialog (N442)', () => {
  const source = { id: 's1', name: 'Old', description: '', archived: false };
  const wheel = {
    underlyings: [{ id: STOCK, symbol: 'SPY', latestClose: '730' }],
    accounts: [{ id: ACCOUNT, nickname: 'Options paper' }],
    preferredAccountId: ACCOUNT,
  };
  const html = renderToStaticMarkup(
    <NewStrategyButton sources={[source]} initialCopyFrom="s1" wheel={wheel} />,
  );
  const t = text(html);

  it('L1: labels each door with what it is for, in order, and no "(Wheel preset)"', () => {
    expect(t).toMatch(
      /A blank strategy For stock &amp; ETF trading A blank state machine For stock &amp; ETF trading An options process For options trading A copy of an existing strategy/,
    );
    expect(t).not.toContain('Wheel preset');
    // The descriptor describes the radio; it isn't part of its name.
    expect(html).toContain('aria-describedby="new-strategy-wheel-for"');
    expect(html).not.toContain('new-strategy-copy-for');
  });
});

describe('the cross-use warning in the editor (N443)', () => {
  it('L3: shows on a rules strategy with an options leg, and goes when the leg is shares again', () => {
    expect(orders(rules([leg('a'), leg('b', call)]))).toContain(OPTIONS_CROSS_USE_MESSAGE);
    expect(orders(rules([leg('a'), leg('b')]))).not.toContain(OPTIONS_CROSS_USE_MESSAGE);
  });

  it('L5: a stock-only strategy shows none', () => {
    expect(orders(rules([leg('a')]))).not.toContain('This strategy trades options');
  });

  it('L6: an options process has no cross-use leg to warn on', () => {
    const def = newWheelDefinition({ underlyingId: STOCK, accountId: ACCOUNT, price: 730 });
    expect(firstCrossUseLegId(def)).toBeUndefined();
  });
});
