import type { SessionTraceRow } from '@tm/backtest';
import type { BacktestRunDto } from '@tm/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TraceView } from './session-trace';

const base = {
  open: 100,
  high: 101,
  low: 99,
  ret: 0.5,
  next: [1, 2, 3, 4],
  value: 0,
  equity: 100_000,
  pnl: 0,
};
const rows: SessionTraceRow[] = [
  {
    ...base,
    time: '2024-01-02T21:00:00.000Z',
    close: 100,
    quantity: 0,
    entry: {
      truth: true,
      outcome: 'fired',
      checks: [{ id: 'c1', truth: true, left: 100, right: 98, dist: 0.0204 }],
    },
  },
  {
    ...base,
    time: '2024-01-03T21:00:00.000Z',
    close: 102,
    quantity: 10,
    value: 1020,
    fills: [{ side: 'buy', phase: 'entry', quantity: 10, price: 100.5, cycle: 1 }],
    stops: [{ kind: 'atr_stop', level: 95, reads: 102, dist: 0.0686 }],
  },
  {
    ...base,
    time: '2024-01-04T21:00:00.000Z',
    close: 94,
    quantity: 0,
    fills: [{ side: 'sell', phase: 'exit', quantity: 10, price: 95, cycle: 1, reason: 'atr_stop' }],
  },
];

const run = {
  id: 'r1',
  inputs: { interval: '1d' },
  result: {
    symbols: { spy: 'SPY' },
    traceRows: 3,
    conditions: {
      entry: {
        condition: {
          kind: 'comparison',
          id: 'c1',
          operator: 'gt',
          left: { kind: 'constant', id: 'k1', value: '1' },
          right: { kind: 'constant', id: 'k2', value: '0' },
        },
      },
      exit: { condition: { kind: 'group', id: 'g', op: 'and', children: [] } },
    },
  },
} as unknown as BacktestRunDto;

describe('session-by-session view (N997)', () => {
  const html = renderToStaticMarkup(
    <TraceView
      run={run}
      runs={[{ status: 'completed', definitionHash: 'h' } as never]}
      rows={rows}
      symbol={() => 'SPY'}
    />,
  );

  it('shows the tries note with the back test count', () => {
    expect(html).toContain('1 back test over 1 rule version');
    expect(html).toContain('What if');
  });

  it('draws the chart with marks, a strip per Entry check and the stop strip', () => {
    expect(html).toContain('data-testid="trace-chart"');
    expect(html).toContain('fill-entry');
    expect(html).toContain('fill-exit');
    expect(html).toContain('Room to nearest stop');
    expect(html).toContain('Entry fired');
  });

  it('lists each trade with its best and worst close, and every session', () => {
    expect(html).toContain('+1.49%'); // 102 / 100.5
    expect(html).toContain('atr stop');
    expect(html).toContain('1–3 of 3');
  });
});
