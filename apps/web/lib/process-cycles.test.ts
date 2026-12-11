import type { BacktestFill, EquityPoint, ProcessRunReport } from '@tm/backtest';
import { describe, expect, it } from 'vitest';
import fixture from './fixtures/s00181-cycles-50-53.json';
import {
  buildProcessLedger,
  CLOSE_LABELS,
  closeKind,
  cycleReadings,
  filterSortCycles,
  ledgerRows,
  ledgerSummaryLine,
  legCloseWords,
  processAssumptions,
  processCyclesCsv,
  processMetricTiles,
  structureWords,
} from './process-cycles';

type Sale = ProcessRunReport['sales'][number];
type Row = NonNullable<ProcessRunReport['timeline']>[number];

function load() {
  const sales: Sale[] = fixture.sales.map(
    ([symbol, words, openedOn, openPrice, closedOn, closePrice, outcome, closeWhy, result]) => ({
      blockId: 'wheel-put',
      block: 'Block 1 (Sell put + Sell call)',
      legLabel: String(symbol).includes('P0') ? 'Sell put' : 'Sell call',
      symbol: String(symbol),
      words: String(words),
      side: 'sold',
      contracts: 1,
      openedOn: String(openedOn),
      openPrice: String(openPrice),
      closedOn: closedOn as string | null,
      closePrice: closePrice as string | null,
      outcome: outcome as Sale['outcome'],
      ...(closeWhy ? { closeWhy: String(closeWhy) } : {}),
      result: result as string | null,
    }),
  );
  const fills: BacktestFill[] = fixture.fills.map(
    ([time, cycle, phase, symbol, side, price, slippage]) => ({
      time: String(time),
      cycle: Number(cycle),
      legId: 'leg',
      legLabel: 'leg',
      phase: phase as BacktestFill['phase'],
      instrumentId: `option:${symbol}`,
      symbol: String(symbol),
      side: side as BacktestFill['side'],
      quantity: '1',
      price: String(price),
      commission: '0',
      slippage: String(slippage),
    }),
  );
  const timeline: Row[] = fixture.timeline.map(
    ([on, kind, symbol, cashEffect, cash, reserved, equity], i) => ({
      seq: i + 1,
      on: String(on),
      kind: kind as Row['kind'],
      block: 'Block 1 (Sell put + Sell call)',
      text: '',
      change: {
        label: '',
        symbol: String(symbol),
        qty: 0,
        price: '0',
        cashEffect: String(cashEffect),
      },
      after: {
        cash: String(cash),
        reserved: String(reserved),
        free: '0',
        holdings: [],
        equity: String(equity),
        exposure: '0',
      },
    }),
  );
  const equity: EquityPoint[] = fixture.equity.map(([time, eq, cash]) => ({
    time: String(time),
    equity: String(eq),
    cash: String(cash),
    grossExposure: '0',
    netExposure: '0',
  }));
  const report: ProcessRunReport = {
    engineVersion: 'process@1',
    units: 1,
    blocks: [{ id: 'wheel-put', name: 'Block 1 (Sell put + Sell call)' }],
    sales,
    shareTrades: [],
    moves: [],
    decisions: fixture.decisions,
    endedReason: null,
    finalTracks: [{ unit: 1, blockId: 'wheel-put', ended: false, lots: 0 }],
    sharesHeld: 0,
    contractsHeld: 2,
    lapsedOrders: 0,
    notApplicable: ['cycles', 'closedCycles', 'winRatePct', 'profitFactor'],
    timeline,
  };
  return buildProcessLedger({
    report,
    fills,
    equity,
    initialCapital: fixture.initialCapital,
    finalEquity: fixture.finalEquity,
  });
}

describe('options process ledger (fixture 1, S00181-ED cycles 50-53)', () => {
  const ledger = load();
  const cycle = (n: number) => ledger.cycles.find((c) => c.cycle === n);

  it('reads the worst cycle to the cent (brief §6)', () => {
    const c = cycle(51);
    expect(c).toMatchObject({
      status: 'closed',
      decidedOn: '2026-11-11',
      filledOn: '2026-11-12',
      closedOn: '2026-11-25',
      expiry: '2026-11-25',
      daysToExpiry: 13,
      heldDays: 13,
      credit: 480.75,
      paidToClose: 2700.6,
      net: -2219.85,
      reserve: 9644.8,
      returnPct: -23.02,
      kind: 'expiry_close',
      slippage: 153.9,
      equityBefore: 17508.46,
      equityAfter: 15288.61,
    });
    expect(structureWords(c!)).toBe('SPY 740P / 775C · exp Nov 25, 2026');
    expect(c!.legs.map((l) => [l.result, l.closeWords])).toEqual([
      ['-2365.63', 'Closing trade $25.72 + 5% = $27.006'],
      ['145.78', 'No trade on expiry day: worth $0.00, expired worthless'],
    ]);
  });

  it('shows the still-open cycle as Open with its entry side and open P/L', () => {
    const c = cycle(53);
    expect(c).toMatchObject({
      status: 'open',
      kind: 'open',
      credit: 502.93,
      markValue: -1114,
      openPnl: -611.07,
      net: null,
      closedOn: null,
      reserve: 10202.5,
    });
  });

  it('ties closed nets + open P/L to the run net, and states the rounding gap', () => {
    const s = ledger.summary;
    expect(s).toMatchObject({ cycles: 4, closed: 3, open: 1, won: 2, lost: 1 });
    expect(s.closedNet + (s.openPnl ?? 0)).toBeCloseTo(s.runNet, 10);
    expect(s.runNet).toBe(-1693);
    expect(s.closedNet).toBe(-1081.93);
    expect(s.creditCollected - s.paidToClose - s.closedNet).toBeCloseTo(s.roundingGap, 10);
    expect(Math.abs(s.roundingGap)).toBeLessThan(0.05);
    expect(s.worst?.cycle).toBe(51);
    expect(s.profitFactor).toBe(Math.round(((419.74 + 718.18) / 2219.85) * 100) / 100);
  });

  it('groups consecutive skipped sessions with the same reason into one stretch', () => {
    expect(ledger.skips.map((s) => [s.from, s.to, s.days.length])).toEqual([
      ['2026-11-03', '2026-11-04', 2],
      ['2026-11-06', '2026-11-06', 1],
    ]);
    const rows = ledgerRows(ledger).map((r) => (r.type === 'cycle' ? r.cycle.cycle : r.skip.from));
    expect(rows).toEqual([50, '2026-11-03', '2026-11-06', 51, 52, 53]);
  });

  it('keeps the open cycle on top and filters won and lost', () => {
    expect(filterSortCycles(ledger.cycles, 'all', 'net').map((c) => c.cycle)).toEqual([
      53, 51, 50, 52,
    ]);
    expect(filterSortCycles(ledger.cycles, 'lost', 'cycle').map((c) => c.cycle)).toEqual([51]);
  });

  it('writes cycle numbers into the CSV', () => {
    const csv = processCyclesCsv(ledger).split('\n');
    expect(csv[0]).toContain('cycle,status');
    expect(csv.filter((l) => l.startsWith('51,closed'))).toHaveLength(2);
    expect(csv.some((l) => l.startsWith('skipped,,2026-11-03'))).toBe(true);
  });
});

describe('close vocabulary', () => {
  const sale = (outcome: Sale['outcome'], closeWhy?: string, side: Sale['side'] = 'sold') => ({
    outcome,
    side,
    ...(closeWhy ? { closeWhy } : {}),
  });

  it('gives every engine close path exactly one label', () => {
    expect(closeKind(sale('expired', 'Closed before expiry'))).toBe('expiry_close');
    expect(
      closeKind(
        sale(
          'expired',
          'Closed before expiry: the short put at 590 was within 2% of the price the session before it expires',
        ),
      ),
    ).toBe('proximity');
    expect(closeKind(sale('closedEarly', 'Profit target of 50% reached'))).toBe('target');
    expect(closeKind(sale('closedEarly', 'Closed 21 days before expiry'))).toBe('dte');
    expect(closeKind(sale('closedEarly', 'Stop: The buy-back cost reached 2 × the credit'))).toBe(
      'stop',
    );
    expect(closeKind(sale('rolled', 'Rolled 7 days before expiry'))).toBe('rolled');
    expect(closeKind(sale('expired', 'Expired worthless'))).toBe('worthless');
    expect(closeKind(sale('assigned', 'Assigned'))).toBe('assigned');
    expect(closeKind(sale('assigned', 'Called away'))).toBe('called_away');
    expect(closeKind(sale('expired', 'Closed on its expiry day', 'bought'))).toBe('expiry_sold');
    expect(closeKind(sale(null))).toBe('open');
    expect(CLOSE_LABELS.expiry_close).toBe('Closed at expiry — bought back at final value');
  });

  it('states the 2% rule on the set once, from the trigger', () => {
    expect(
      legCloseWords(
        'proximity',
        {
          closeWhy:
            'Closed before expiry: the short call at 601 was within 2% of the price the session before it expires',
          closePrice: '1.3397',
        },
        undefined,
      ),
    ).toBe(
      'The short call at 601 was within 2% of the close, either side, the session before expiry, so every leg closed at the expiry-day open',
    );
  });
});

describe('run summary and assumptions', () => {
  it('replaces "Not applicable" with figures from the cycle nets', () => {
    const ledger = {
      cycles: [],
      skips: [],
      summary: {
        cycles: 53,
        closed: 52,
        open: 1,
        won: 43,
        lost: 9,
        closedNet: 6006.79,
        openPnl: -611.07,
        runNet: 5395.72,
        winRatePct: 82.69,
        profitFactor: 1.59,
        creditCollected: 23189.05,
        creditOpen: 502.93,
        paidToClose: 17182.32,
        roundingGap: -0.06,
        best: null,
        worst: null,
      },
    };
    const tiles = processMetricTiles(
      [
        { label: 'Win rate', value: '—' },
        { label: 'Profit factor', value: '—' },
        { label: 'Cycles', value: '0' },
      ],
      ledger,
    );
    expect(tiles.map((t) => [t.label, t.value])).toEqual([
      ['Win rate', '82.69%'],
      ['Profit factor', '1.59'],
      ['Cycles', '53'],
      ['Credit collected', '$23,189.05'],
      ['Paid to close', '$17,182.32'],
    ]);
    expect(ledgerSummaryLine(ledger)).toBe(
      '53 cycles: 52 closed, 1 open · 43 won, 9 lost · closed net +$6,006.79 · open P/L −$611.07 · run net +$5,395.72',
    );
  });

  it('says a sold set is bought back at expiry, never assigned', () => {
    const stored = [
      'On expiry day a sold contract in the money by any amount is assigned; one out of the money expires worthless; a bought one is closed at that day’s close, or settled at its value when it did not trade',
      'Early assignment is not simulated, so a sold contract is assigned only at expiry',
      'The underlying is priced split-adjusted only, as strikes are',
    ];
    const out = processAssumptions(stored, [{ code: 'process_sold_set_never_assigned' }], []);
    expect(out.join(' ')).not.toMatch(/is assigned/);
    expect(out[0]).toMatch(/buys each leg back at its contract’s closing trade/);
    expect(processAssumptions(stored, [], [])).toEqual(stored);
  });
});

describe('E1 readings by cycle (N703)', () => {
  it('reads "—" (null) on a run made before E1', () => {
    expect(cycleReadings({}, 51)).toBeNull();
  });

  it("joins a cycle's decision and checks, and its closest approach", () => {
    const check = (on: string, pct: string | null, fired: 'proximity' | null = null) => ({
      cycle: 7,
      on,
      underlyingClose: '100',
      dte: 3,
      side: 'sell' as const,
      openPrice: '2',
      priceNow: '1',
      legs: [],
      shortDistancePct: pct,
      fired,
    });
    const r = cycleReadings(
      {
        readings: {
          entries: [
            {
              cycle: 7,
              blockId: 'b',
              decidedOn: '2026-11-11',
              underlyingClose: '742.10',
              count: 1,
              reserveEach: '9644.80',
              legs: [],
            },
          ],
          checks: [
            check('2026-11-12', '3.10'),
            check('2026-11-13', '1.40', 'proximity'),
            { ...check('2026-11-12', '0.5'), cycle: 8 },
          ],
        },
      },
      7,
    );
    expect(r?.entry?.underlyingClose).toBe('742.10');
    expect(r?.checks.map((c) => c.on)).toEqual(['2026-11-12', '2026-11-13']);
    expect(r?.closestApproachPct).toBe(1.4);
  });
});
