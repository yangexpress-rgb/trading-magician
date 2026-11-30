import type { EquityPoint, ProcessTimelineRow } from '@tm/backtest';
import { describe, expect, it } from 'vitest';
import { markRows } from './position-marks';

// S00041-ED's run of Nov 30 (Oct 27 – Nov 27, 5-minute bars), stored before
// rows carried their date's close: the Nov 23 fill at the open was marked at
// Nov 20's close, $718.75.
const row: ProcessTimelineRow = {
  seq: 1,
  on: '2026-11-23',
  kind: 'fill',
  block: null,
  text: 'Entry leg 1: bought 36 SPY at $724.6571',
  change: { label: 'SPY', symbol: 'SPY', qty: 36, price: '724.6571', cashEffect: '-26087.66' },
  after: {
    cash: '73912.34',
    reserved: '0',
    free: '73912.34',
    holdings: [
      {
        label: 'SPY shares',
        symbol: 'SPY',
        qty: 36,
        cost: '724.6571',
        mark: '718.75',
        value: '25875',
      },
    ],
    equity: '99787.34',
    exposure: '25875',
  },
};
const point = (time: string, net: string, equity: string): EquityPoint => ({
  time,
  equity,
  cash: '73912.34',
  grossExposure: net,
  netExposure: net,
});
const equity = [
  point('2026-11-23T20:55:00.000Z', '25995.6', '99907.94'),
  point('2026-11-23T21:00:00.000Z', '26012.16', '99924.5'),
  point('2026-11-24T14:35:00.000Z', '25716.6', '99628.94'),
];

describe('Positions rows at their date’s close (N459)', () => {
  it('values an older run’s row at its date’s close from the equity curve', () => {
    const [m] = markRows([row], equity, true);
    const h = m!.holdingsShown[0]!;
    expect(h.shownMark).toBe('722.5600');
    expect(h.markFrom).toBeUndefined();
    expect(h.shownValue).toBe('26012.16');
    expect(m!.equityShown).toBe('99924.50');
    expect(Number(m!.equityShown)).toBe(Number(equity[1]!.equity));
    expect(m!.atDateClose).toBe(true);
    // Nothing stored changes.
    expect(m!.after.holdings[0]!.mark).toBe('718.75');
    expect(m!.after.equity).toBe('99787.34');
  });

  it('keeps the fill-time mark, labelled, while the date’s last row is not loaded', () => {
    const [m] = markRows([row], equity, false);
    expect(m!.holdingsShown[0]).toMatchObject({ shownMark: '718.75', markFrom: 'fill' });
    expect(m!.atDateClose).toBe(false);
  });

  it('uses the stored date close, labelling a close from another date', () => {
    const stored = structuredClone(row);
    stored.after.holdings[0]!.dayMark = '722.56';
    stored.after.holdings[0]!.dayValue = '26012.16';
    stored.after.dayEquity = '99924.5';
    stored.after.dayExposure = '26012.16';
    expect(markRows([stored], equity, false)[0]!.equityShown).toBe('99924.5');
    stored.after.holdings[0]!.dayMarkOn = '2026-11-20';
    const [m] = markRows([stored], equity, false);
    expect(m!.holdingsShown[0]!.markFrom).toBe('2026-11-20');
    expect(m!.atDateClose).toBe(false);
  });

  it('leaves a process run’s marks as they are', () => {
    const [m] = markRows([row], undefined, true);
    expect(m!.holdingsShown[0]).toMatchObject({ shownMark: '718.75', shownValue: '25875' });
    expect(m!.holdingsShown[0]!.markFrom).toBeUndefined();
    expect(m!.equityShown).toBe('99787.34');
  });
});
