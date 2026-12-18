import type { ProcessRunReport } from '@tm/backtest';
import { describe, expect, it } from 'vitest';
import { loadS00181 } from './fixtures/s00181';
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
  processRunCycles,
  positionsInCycleWords,
  processMetricTiles,
  structureWords,
} from './process-cycles';

type Sale = ProcessRunReport['sales'][number];

function load() {
  return loadS00181().ledger;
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
      ['-2365.63', 'Closing trade $25.72 + 5.00% = $27.01'],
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

  it('N737: the day the Entry conditions qualified is the cycle it started, not a skipped day', () => {
    const { report, fills, equity } = loadS00181();
    const decidedOn = cycle(51)?.decidedOn as string;
    const lines = [
      'Entry check: SPY close ≥ (1.02 × SMA(200) of SPY close): 673.43 vs 624.28, true',
      'Entry check: VIX close ≤ 30: 16.50 vs 30, true',
      'Entry conditions qualified, so the run starts Block 1 (Sell put + Sell call)',
    ];
    const waiting = [
      'Entry check: SPY close ≥ (1.02 × SMA(200) of SPY close): 652.08 vs 666.58, false',
      'Entry check: VIX close ≤ 30: 26.15 vs 30, true',
      'Entry conditions not met, so the run keeps waiting',
    ];
    const withChecks = buildProcessLedger({
      report: {
        ...report,
        decisions: [
          ...report.decisions,
          { on: decidedOn, why: lines },
          { on: '2026-11-05', why: waiting },
        ].sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : 0)),
      },
      fills,
      equity,
      initialCapital: 10000,
      finalEquity: 10000,
    });
    const c51 = withChecks.cycles.find((c) => c.cycle === 51);
    expect(c51?.entryChecks).toEqual(lines);
    expect(withChecks.skips.some((k) => k.from === decidedOn)).toBe(false);
    // A day it kept waiting is still a skipped day, with its readings.
    expect(withChecks.skips.find((k) => k.from === '2026-11-05')?.why).toBe(waiting.join('. '));
    expect(withChecks.cycles.find((c) => c.cycle === 50)?.entryChecks).toEqual([]);
    // get_backtest's process section reads the same ledger.
    const tool = processRunCycles({
      report: { ...report, decisions: [{ on: decidedOn, why: lines }] },
      fills,
      equity,
      initialCapital: 10000,
      finalEquity: 10000,
      offset: 0,
      limit: 50,
    });
    expect(tool.items.find((c) => c.cycle === 51)).toMatchObject({
      decidedOn,
      entryWhy: lines,
      exitReason: expect.any(String),
    });
    expect(tool.skipped).toEqual([]);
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
    expect(closeKind(sale('closedEarly', 'Profit target of 50.00% reached'))).toBe('target');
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

  it('says how each leg closed at the expiry-day open under the 2% rule', () => {
    const sale = {
      closeWhy: 'Closed before expiry: the short call at 601 was within 2%',
      closePrice: '1.05',
    };
    expect(
      legCloseWords('proximity', sale, {
        price: '1.05',
        slippage: '5',
        quantity: '1',
        side: 'buy',
      }),
    ).toBe('Bought back at the expiry-day open: opening trade $1.00 + 5.00% = $1.05');
    expect(
      legCloseWords('proximity', sale, {
        price: '0.95',
        slippage: '5',
        quantity: '1',
        side: 'sell',
      }),
    ).toBe('Sold at the expiry-day open: opening trade $1.00 − 5.00% = $0.95');
    expect(legCloseWords('proximity', sale, undefined)).toBeNull();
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

describe('Positions in the cycle words (P2, N704)', () => {
  it("replaces the engine's reason with the cycle's label, once, keeping the trade", () => {
    const ledger = load();
    const row = {
      seq: 1,
      on: '2026-11-25',
      kind: 'expired' as const,
      block: 'Block 1 (Sell put + Sell call)',
      text: 'Closed before expiry: bought back 1 SPY 740 put, expiring Wed Nov 25 at $27.006',
      change: {
        label: '',
        symbol: 'SPY261125P00740000',
        qty: 1,
        price: '27.006',
        cashEffect: '-2700.6',
      },
      after: { cash: '0', reserved: '0', free: '0', holdings: [], equity: '0', exposure: '0' },
    };
    const open = { ...row, kind: 'open' as const, text: 'Sold 1 SPY 740 put at $3.3497' };
    expect(positionsInCycleWords([row, open], ledger).map((r) => r.text)).toEqual([
      'Closed at expiry — bought back at final value: bought back 1 SPY 740 put, expiring Wed Nov 25 at $27.006',
      'Sold 1 SPY 740 put at $3.3497',
    ]);
  });
});
