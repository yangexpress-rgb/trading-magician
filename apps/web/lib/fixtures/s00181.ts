import type { BacktestFill, EquityPoint, ProcessExitCheck, ProcessRunReport } from '@tm/backtest';
import fixture from './s00181-cycles-50-53.json';
import { buildProcessLedger } from '../process-cycles';

/**
 * Fixture 1 (S00181-ED, 2y): cycles 50-53 as stored, with the E1 readings of the
 * same cycles from the Dec 11 rerun (N703). Shared by the ledger and story tests.
 */
type Sale = ProcessRunReport['sales'][number];
type Row = NonNullable<ProcessRunReport['timeline']>[number];

export function loadS00181(withReadings = false) {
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
    ...(withReadings
      ? {
          readings: {
            entries: fixture.readings.entries as NonNullable<
              ProcessRunReport['readings']
            >['entries'],
            checks: fixture.readings.checks.map(
              ([cycle, on, u, dte, side, open, now, legs, dist, fired]): ProcessExitCheck => ({
                cycle: Number(cycle),
                on: String(on),
                underlyingClose: String(u),
                dte: Number(dte),
                side: side as ProcessExitCheck['side'],
                openPrice: String(open),
                priceNow: now === null ? null : String(now),
                legs: (legs as [string, string | null][]).map(([symbol, close]) => ({
                  symbol,
                  close,
                })),
                shortDistancePct: dist === null ? null : String(dist),
                fired: fired as ProcessExitCheck['fired'],
              }),
            ),
          },
        }
      : {}),
  };
  const ledger = buildProcessLedger({
    report,
    fills,
    equity,
    initialCapital: fixture.initialCapital,
    finalEquity: fixture.finalEquity,
  });
  return { ledger, report, fills, equity };
}
