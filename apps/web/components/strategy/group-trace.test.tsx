import type { GroupTraceRow } from '@tm/backtest';
import type { BacktestRunDto } from '@tm/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GroupTraceView } from './group-trace';
import { featuresLine, groupRowNote } from '@/lib/session-trace';

const name = (symbol: string, next: number[]) => ({
  symbol,
  instrumentId: `id-${symbol}`,
  next,
  lab: `lab-${symbol}`,
  f: [0.5, null],
});
const rows: GroupTraceRow[] = [
  {
    time: '2024-01-02T21:00:00.000Z',
    equity: 100_000,
    pnl: 0,
    value: 0,
    held: [],
    checked: 500,
    passed: 3,
    passedOther: 1,
    entered: [name('AAA', [1, 2, 3, 4])],
    notFunded: [name('BBB', [-1, -2, -3, -4])],
    near: {
      count: 7,
      close: 1,
      byCheck: {
        dip: { count: 2, mean: [0.5, 0.5, 0.5, 0.5] },
        rsi: { count: 5, mean: [0.9, 1.1, 1.3, 1.5] },
      },
      names: [{ ...name('CCC', [0.5, 0.5, 0.5, 0.5]), check: 'dip', dist: -0.01 }],
    },
    means: {
      checked: [0.1, 0.2, 0.3, 0.4],
      passed: [0.2, 0.2, 0.2, 0.2],
      entered: [1, 2, 3, 4],
      notFunded: [-1, -2, -3, -4],
      near: [0.5, 0.5, 0.5, 0.5],
    },
  },
  {
    time: '2024-01-03T21:00:00.000Z',
    equity: 100_100,
    pnl: 100,
    value: 10_100,
    held: [{ symbol: 'AAA', quantity: 100, value: 10_100 }],
    fills: [{ symbol: 'AAA', side: 'buy', phase: 'entry', quantity: 100, price: 100, cycle: 1 }],
  },
];

const run = {
  id: 'r1',
  inputs: { interval: '1d' },
  result: {
    traceRows: 2,
    traceKind: 'group',
    traceFeatures: {
      version: 1,
      columns: ['Return over 5 bars', 'Volatility'],
      day: 'decision',
      joined: 3,
      missing: 1,
    },
  },
} as unknown as BacktestRunDto;

describe('the group session view (N998)', () => {
  const html = renderToStaticMarkup(
    <GroupTraceView
      run={run}
      runs={[{ status: 'completed', definitionHash: 'h' } as never]}
      rows={rows}
      symbol={() => 'X'}
    />,
  );

  it('shows the tries note and each group’s mean next returns', () => {
    expect(html).toContain('1 back test over 1 rule version');
    expect(html).toContain('Met, not funded');
    expect(html).toContain('Near misses (false on one comparison only)');
    expect(html).toMatch(/data-testid="group-entered".*\+1\.00%.*\+4\.00%/);
    expect(html).toMatch(/data-testid="group-notFunded".*−4\.00%/);
  });

  it('counts near misses by comparison, most first, with their next returns', () => {
    expect(html).toMatch(/data-testid="near-rsi".*>5<.*\+0\.90%.*\+1\.50%/);
    expect(html.indexOf('near-rsi')).toBeLessThan(html.indexOf('near-dip'));
  });

  it('says which features were joined, and lists every session', () => {
    expect(html).toContain('joined by lab instrument id for 3 of 4 names');
    expect(html).toContain('1–2 of 2');
    expect(html).toContain('Held at the close (1)');
  });

  it('words a session and the features line without a Studio join', () => {
    expect(groupRowNote(rows[0] as GroupTraceRow)).toBe('entered AAA; not funded BBB');
    expect(featuresLine(undefined)).toContain('only when the run goes to the Mac Studio');
    expect(
      featuresLine({ version: 1, columns: [], day: 'decision', joined: 0, missing: 0, note: 'x' }),
    ).toBe('x');
  });
});
