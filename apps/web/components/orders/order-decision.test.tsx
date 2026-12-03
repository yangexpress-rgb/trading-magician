import type { OrderDecisionDto } from '@tm/contracts';
import { QQQ, workedExample } from '@tm/domain/machine-fixtures';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CheckLines, StartWhyLines, WhyLines } from '@/components/strategy/machine-report';
import { decisionRows, DecisionValues } from './order-decision';

/** Order Details: the decision behind a state-machine order (N523, ADR 0147). */

const machine = workedExample();
const row6 = machine.machine.rows.find((r) => r.id === 'r6');
const cond = row6?.condition;
if (!cond) throw new Error('row 6 of the worked example has a condition');
const [c1, c2] = cond.children;
if (!c1 || !c2) throw new Error('row 6 has two checks');
const why = [
  { id: cond.id, truth: true },
  { id: c1.id, truth: true, left: '0.23', right: '0.2' },
  { id: c2.id, truth: true, left: '-0.01', right: '-0.05' },
];
const symbol = (id: string) => (id === QQQ ? 'QQQ' : undefined);
const text = (rows: [string, React.ReactNode][]) =>
  Object.fromEntries(rows.map(([k, v]) => [k, String(v)]));

const decision = (t: Partial<NonNullable<OrderDecisionDto['transition']>>): OrderDecisionDto => ({
  machine,
  transition: {
    seq: 1,
    kind: 'start',
    decidedOn: '2026-11-30',
    fromStateId: null,
    toStateId: 'HI',
    rowId: null,
    why: [],
    entered: null,
    outcome: 'done',
    rounds: 2,
    completedOn: '2026-12-02',
    ...t,
  },
});

describe('the decision behind a state-machine order', () => {
  it('a Start rebalance from before N523 says its row and values were not recorded', () => {
    const rows = text(decisionRows(decision({}), 'Rebalance to High: buy QQQ', 2));
    expect(rows).toEqual({
      Leg: 'Rebalance to High: buy QQQ',
      Decided: 'At the Nov 30, 2026 close, when Start was confirmed',
      State: 'Start in High (deviation escape)',
      Rule: 'Not recorded: the replay chose High (deviation escape) before Start kept its row and values.',
      Round: '2 of 2: the earlier round did not finish the rebalance',
      Outcome: 'Done (Dec 2, 2026)',
    });
    expect(renderToStaticMarkup(<DecisionValues decision={decision({})} symbol={symbol} />)).toBe(
      '',
    );
  });

  it('a Start rebalance shows the row that entered its state and the values it read', () => {
    const d = decision({
      entered: { on: '2026-11-05', fromStateId: 'NORMAL', rowId: 'r6', why },
    });
    const rows = text(decisionRows(d, 'Rebalance to High: buy QQQ', 1));
    expect(rows.Rule).toBe('Row 6: Normal → High (deviation escape) at the Nov 5, 2026 close.');
    expect(rows.Round).toBe('1 of 2');
    const html = renderToStaticMarkup(<DecisionValues decision={d} symbol={symbol} />);
    expect(html).toContain('(0.23 vs 0.2)');
    expect(html).toContain('(-0.01 vs -0.05)');
    // Check 4: the same lines the strategy page prints for that Start transition.
    const lines = renderToStaticMarkup(
      <CheckLines machine={machine} rowId="r6" why={why} symbol={symbol} />,
    );
    expect(html).toContain(lines);
    expect(
      renderToStaticMarkup(
        <StartWhyLines
          machine={machine}
          toStateId="HI"
          entered={d.transition?.entered ?? null}
          symbol={symbol}
        />,
      ),
    ).toContain(lines);
  });

  it('a switch shows the move, the row and its values, as the strategy page does', () => {
    const d = decision({ kind: 'switch', fromStateId: 'NORMAL', rowId: 'r6', why });
    const rows = text(decisionRows(d, 'Rebalance to High: buy QQQ', 1));
    expect(rows.Decided).toBe('At the Nov 30, 2026 close');
    expect(rows.State).toBe('Normal → High (deviation escape)');
    expect(rows.Rule).toBe('Row 6');
    const html = renderToStaticMarkup(<DecisionValues decision={d} symbol={symbol} />);
    const page = renderToStaticMarkup(
      <WhyLines machine={machine} rowId="r6" why={why} symbol={symbol} />,
    );
    expect(page).toContain(
      renderToStaticMarkup(<CheckLines machine={machine} rowId="r6" why={why} symbol={symbol} />),
    );
    expect(html).toContain(
      renderToStaticMarkup(<CheckLines machine={machine} rowId="r6" why={why} symbol={symbol} />),
    );
  });

  it('says so when no transition carries the order', () => {
    const rows = text(decisionRows({ machine, transition: null }, 'Rebalance', 1));
    expect(rows).toEqual({
      Leg: 'Rebalance',
      Decision: 'Not recorded: no transition carries this order.',
    });
  });
});
