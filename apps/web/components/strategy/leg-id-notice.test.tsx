import { newWheelDefinition, type StrategyDefinition } from '@tm/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LegIdNotice } from './leg-id-notice';

const STOCK = '00000000-0000-4000-8000-0000000000a1';
const ACCOUNT = '00000000-0000-4000-8000-0000000000b1';
const wheel = () =>
  newWheelDefinition({ underlyingId: STOCK, accountId: ACCOUNT, price: 100, units: 1 });

/** S00083's shape: the Wheel's put leg turned into a bought call. */
function straddle(): StrategyDefinition {
  const def = wheel();
  const [put, ...rest] = def.entry.orders;
  if (!put?.option) throw new Error('fixture');
  return {
    ...def,
    entry: {
      ...def.entry,
      orders: [
        { ...put, legLabel: 'Buy call', side: 'buy', option: { ...put.option, right: 'call' } },
        ...rest,
      ],
    },
  };
}

describe('leg id notice (N790)', () => {
  it('offers a new id for a leg whose id reads as another leg', () => {
    const html = renderToStaticMarkup(
      <LegIdNotice definition={straddle()} onChange={() => {}} editable />,
    );
    expect(html).toContain('The leg “Buy call”');
    expect(html).toContain('wheel-put');
    expect(html).toContain('Give it a new id');
  });

  it('says to stop the strategy first while it runs', () => {
    const html = renderToStaticMarkup(
      <LegIdNotice definition={straddle()} onChange={() => {}} editable={false} />,
    );
    expect(html).toContain('Stop the strategy to give it a new id.');
    expect(html).not.toContain('Give it a new id<');
  });

  it('shows nothing when every leg id fits', () => {
    expect(
      renderToStaticMarkup(<LegIdNotice definition={wheel()} onChange={() => {}} editable />),
    ).toBe('');
  });
});
