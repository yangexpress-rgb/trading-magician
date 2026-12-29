import {
  newWheelDefinition,
  regularSession,
  tradingDays,
  wheelDecisionTime,
  type Bar,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { seriesKey, type BarSource, type LoadedData } from './data';
import {
  INTRADAY_BY_DEFAULT,
  intradayOn,
  OPTION_MINUTES_FROM,
  OPTIONS_INTRADAY_MINUTES_FAILED_CODE,
  OPTIONS_INTRADAY_NO_UNDERLYING_CODE,
  simulateProcessWithOptions,
  type OptionsHistory,
} from './options-history';
import { A, ACCOUNT, INSTRUMENTS, inputs } from './test-utils';

/** N928 (Yong 2026-12-28): intraday is the default where the 1-minute bars cover the run. */
describe('intradayOn', () => {
  const withMinutes = { minuteBars: async () => new Map() };
  it('runs intraday on a history with 1-minute bars from their first day', () => {
    expect(intradayOn(withMinutes, { from: OPTION_MINUTES_FROM }, undefined)).toBe(
      INTRADAY_BY_DEFAULT,
    );
    expect(intradayOn(withMinutes, { from: OPTION_MINUTES_FROM }, true)).toBe(true);
    expect(intradayOn(withMinutes, { from: '2024-01-17' }, true)).toBe(false);
  });
  it('runs daily when asked, or when the history has no 1-minute bars (Railway)', () => {
    expect(intradayOn(withMinutes, { from: '2025-01-02' }, false)).toBe(false);
    expect(intradayOn({}, { from: '2025-01-02' }, true)).toBe(false);
  });
});

describe('an intraday options process through simulateProcessWithOptions (N928)', () => {
  const days = tradingDays('2024-03-01', '2024-04-30');
  const daily = (d: string, v: number): Bar => {
    const s = regularSession(d)!;
    const x = new Decimal(v);
    return { start: s.open, end: s.close, open: x, high: x, low: x, close: x, volume: x };
  };
  const def = () => {
    const d = newWheelDefinition({ underlyingId: A, accountId: ACCOUNT });
    d.entry.orders = d.entry.orders.map((o) => ({
      ...o,
      option: {
        ...o.option!,
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 30, minDte: 1 },
      },
    }));
    return d;
  };
  const series = new Map([
    [
      seriesKey({ instrumentId: A, interval: '1d', adjustment: 'split_only', session: 'regular' }),
      days.map((d) => daily(d, 500)),
    ],
  ]);
  const data: LoadedData = { series, dataVersions: ['test@1'], warnings: [] };
  const PUT = 'DEMOA240405P00500000';
  const MAY = 'DEMOA240503P00500000';
  const list = [
    {
      symbol: PUT,
      expiry: '2024-04-05',
      right: 'put' as const,
      strike: '500',
      multiplier: '100',
      standard: true,
    },
    {
      symbol: MAY,
      expiry: '2024-05-03',
      right: 'put' as const,
      strike: '500',
      multiplier: '100',
      standard: true,
    },
  ];
  const history: OptionsHistory = {
    contracts: async () => list.map((c) => ({ ...c, strike: 500 })),
    bars: async (symbols) =>
      new Map(
        symbols.map((s) => [
          s,
          days.map((d) => ({ t: `${d}T04:00:00Z`, o: 5, h: 5, l: 5, c: 5, v: 10 })),
        ]),
      ),
    minuteBars: async (symbols, from) => {
      const open = Date.parse(regularSession(from)!.open);
      return new Map(
        symbols.map((s) => [
          s,
          Array.from({ length: 390 }, (_, k) => ({
            t: new Date(open + k * 60_000).toISOString(),
            o: 6,
            h: 6,
            l: 6,
            c: 6,
            v: 3,
            vw: 6,
          })),
        ]),
      );
    },
  };
  const fives: BarSource = {
    getBars: async () => ({
      bars: days.flatMap((d) => {
        const open = Date.parse(regularSession(d)!.open);
        return Array.from({ length: 78 }, (_, k) => ({
          ...daily(d, 500),
          start: new Date(open + k * 300_000).toISOString(),
          end: new Date(open + (k + 1) * 300_000).toISOString(),
        }));
      }),
      dataVersion: 'test@1',
      warnings: [],
    }),
  };
  const run = (
    optionsTiming?: 'daily' | 'intraday',
    source: BarSource = fives,
    hist: OptionsHistory = history,
  ) =>
    simulateProcessWithOptions(
      {
        definition: def(),
        instruments: INSTRUMENTS,
        inputs: inputs('2024-03-01', '2024-04-30', {
          slippageBps: '0',
          interval: '1d',
          ...(optionsTiming ? { optionsTiming } : {}),
        }),
        data,
      },
      new Map([[A, list]]),
      hist,
      undefined,
      { fillSlippagePct: '0' },
      source,
    );

  it('sells the next put at 10:00 on the 1-minute trade by default', async () => {
    const result = await run();
    // The first day has no earlier close to decide on: it decides after the close, as daily.
    expect(result.process?.sales[0]?.openPrice).toBe('5');
    // After April's put expires, May's is sold at 10:00 on Apr 8 at the 1-minute trade.
    const next = result.process?.sales[1];
    expect([next?.symbol, next?.openedOn, next?.openPrice]).toEqual([MAY, '2024-04-08', '6']);
    expect(result.fills.find((f) => f.symbol === MAY)?.time).toBe('2024-04-08T14:00:00.000Z');
    expect(result.assumptions.some((a) => a.includes('schedule’s own time'))).toBe(true);
  });

  it('says so when the underlying’s 5-minute bars or the 1-minute bars cannot be read (N941)', async () => {
    const ok = await run();
    expect(ok.warnings.some((w) => w.code === OPTIONS_INTRADAY_NO_UNDERLYING_CODE)).toBe(false);
    const notHeld: BarSource = {
      getBars: async () => {
        throw new Error('Not held by the market store: 1-minute bars for DEMO-A 2024-04');
      },
    };
    const result = await run(undefined, notHeld);
    expect(result.warnings.map((w) => w.code)).toContain(OPTIONS_INTRADAY_NO_UNDERLYING_CODE);
    const noTable = await run(undefined, fives, {
      ...history,
      minuteBars: async () => {
        throw new Error('no option_bar_1m_raw table');
      },
    });
    expect(noTable.warnings.map((w) => w.code)).toContain(OPTIONS_INTRADAY_MINUTES_FAILED_CODE);
    expect(
      result.warnings.find((w) => w.code === OPTIONS_INTRADAY_NO_UNDERLYING_CODE)?.message,
    ).toContain('1-minute bars for DEMO-A 2024-04');
  });

  it('keeps the daily timing when the run asks for daily', async () => {
    const result = await run('daily');
    expect(result.process?.sales[0]?.openPrice).toBe('5');
    expect(result.warnings.some((w) => w.code === 'process_intraday')).toBe(false);
  });
});

describe('wheelDecisionTime (N928)', () => {
  it('is 10:00 New York for the first 30-minute bar, as paper runs decide', () => {
    const t = wheelDecisionTime({ which: 'first', bar: '30m', days: 'daily' }, '2024-03-04');
    expect(new Date(t!).toISOString()).toBe('2024-03-04T15:00:00.000Z');
  });
});
