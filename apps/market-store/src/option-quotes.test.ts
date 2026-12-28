import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { snapshotOf } from './alpaca';
import {
  bandFor,
  quoteSlot,
  recordQuotesTick,
  slotsOn,
  type OptionQuoteSettings,
  type QuoteSnapshotFile,
} from './option-quotes';
import type { OptionQuotesVendor } from './vendor';

// Monday 2026-12-28 (EST, UTC-5): open 14:30Z, close 21:00Z.
const ny = (hhmm: string, date = '2026-12-28') => Date.parse(`${date}T${hhmm}:00-05:00`);

const SETTINGS: OptionQuoteSettings = {
  underlyings: ['SPY', 'QQQ'],
  strikeBandPct: 10,
  maxDays: 60,
  everyMinutes: 5,
};

describe('quote slots', () => {
  it('counts slots from the open through the close', () => {
    expect(quoteSlot(ny('09:29'), 5)).toBeUndefined();
    expect(quoteSlot(ny('09:30'), 5)?.hhmm).toBe('0930');
    expect(quoteSlot(ny('09:34') + 59_000, 5)?.hhmm).toBe('0930');
    expect(quoteSlot(ny('12:07'), 5)?.hhmm).toBe('1205');
    expect(quoteSlot(ny('16:00'), 5)?.hhmm).toBe('1600');
    expect(quoteSlot(ny('16:04'), 5)?.hhmm).toBe('1600');
    expect(quoteSlot(ny('16:05'), 5)).toBeUndefined();
    expect(slotsOn('2026-12-28', 5)).toHaveLength(79);
  });

  it('records nothing on a weekend or holiday', () => {
    expect(quoteSlot(ny('11:00', '2026-12-27'), 5)).toBeUndefined();
    expect(quoteSlot(ny('11:00', '2026-12-25'), 5)).toBeUndefined();
    expect(slotsOn('2026-12-26', 5)).toEqual([]);
  });

  it('ends at the early close on a half day', () => {
    // 2026-11-27, the day after Thanksgiving: close 13:00.
    expect(quoteSlot(ny('13:00', '2026-11-27'), 5)?.hhmm).toBe('1300');
    expect(quoteSlot(ny('13:05', '2026-11-27'), 5)).toBeUndefined();
  });
});

describe('band', () => {
  it('asks strikes around the last trade and expiries from today', () => {
    expect(bandFor(600, '2026-12-28', SETTINGS)).toEqual({
      strikeGte: 540,
      strikeLte: 660,
      expiryGte: '2026-12-28',
      expiryLte: '2027-02-26',
    });
  });
});

describe('snapshotOf', () => {
  it('keeps quote, trade, IV and greeks, and null for what is missing', () => {
    expect(
      snapshotOf('SPY261228C00600000', {
        latestQuote: {
          bp: 1.2,
          bs: 10,
          bx: 'C',
          ap: 1.25,
          as: 5,
          ax: 'X',
          t: '2026-12-28T15:00:00Z',
        },
        latestTrade: { p: 1.22, s: 3, x: 'C', t: '2026-12-28T14:59:58Z' },
        impliedVolatility: 0.14,
        greeks: { delta: 0.5 },
      }),
    ).toEqual({
      symbol: 'SPY261228C00600000',
      quote: { bp: 1.2, bs: 10, bx: 'C', ap: 1.25, as: 5, ax: 'X', t: '2026-12-28T15:00:00Z' },
      trade: { p: 1.22, s: 3, x: 'C', t: '2026-12-28T14:59:58Z' },
      iv: 0.14,
      greeks: { delta: 0.5 },
    });
    expect(snapshotOf('X', {})).toEqual({
      symbol: 'X',
      quote: null,
      trade: null,
      iv: null,
      greeks: null,
    });
  });
});

function fakeVendor(fail: string[] = []): OptionQuotesVendor & { asked: unknown[] } {
  const asked: unknown[] = [];
  return {
    vendor: 'alpaca',
    optionsFeed: 'opra',
    asked,
    async latestPrices(symbols) {
      return {
        prices: new Map(symbols.map((s) => [s, { p: 100, t: '2026-12-28T15:00:00Z' }])),
        requests: 1,
      };
    },
    async optionSnapshots(underlying, query) {
      asked.push({ underlying, ...query });
      if (fail.includes(underlying)) throw new Error('boom');
      return {
        snapshots: [
          { symbol: `${underlying}2`, quote: null, trade: null, iv: null, greeks: null },
          { symbol: `${underlying}1`, quote: null, trade: null, iv: null, greeks: null },
        ],
        requests: 1,
      };
    },
  };
}

describe('recordQuotesTick', () => {
  it('writes the slot once, sorted, and does nothing outside the session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'quotes-'));
    const vendor = fakeVendor();
    const outside = await recordQuotesTick(vendor, SETTINGS, dir, () => ny('08:00'));
    expect(outside.status).toBe('outside');

    const r = await recordQuotesTick(vendor, SETTINGS, dir, () => ny('10:01'));
    expect(r).toMatchObject({ status: 'taken', requests: 3, contracts: 4, failed: [] });
    expect(await readdir(join(dir, '2026-12-28'))).toEqual(['1000.json.gz']);
    const body = JSON.parse(
      gunzipSync(await readFile(join(dir, '2026-12-28', '1000.json.gz'))).toString(),
    ) as QuoteSnapshotFile;
    expect(body.slot).toBe('2026-12-28T15:00:00.000Z');
    expect(body.underlyings.map((u) => u.contracts.map((c) => c.symbol))).toEqual([
      ['SPY1', 'SPY2'],
      ['QQQ1', 'QQQ2'],
    ]);
    expect(body.underlyings[0]?.band).toEqual({
      strikeGte: 90,
      strikeLte: 110,
      expiryGte: '2026-12-28',
      expiryLte: '2027-02-26',
    });

    const again = await recordQuotesTick(vendor, SETTINGS, dir, () => ny('10:03'));
    expect(again.status).toBe('exists');
    expect(vendor.asked).toHaveLength(2);
  });

  it('notes a failed underlying and keeps the others', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'quotes-'));
    const r = await recordQuotesTick(fakeVendor(['SPY']), SETTINGS, dir, () => ny('11:00'));
    expect(r).toMatchObject({ status: 'taken', contracts: 2, failed: ['SPY'] });
    const body = JSON.parse(
      gunzipSync(await readFile(join(dir, '2026-12-28', '1100.json.gz'))).toString(),
    ) as QuoteSnapshotFile;
    expect(body.underlyings[0]).toMatchObject({ underlying: 'SPY', error: 'boom', contracts: [] });
  });
});

describe('trial', () => {
  it('takes one snapshot outside the session into trial/', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'quotes-'));
    const r = await recordQuotesTick(
      fakeVendor(),
      SETTINGS,
      dir,
      () => ny('02:00'),
      () => {},
      true,
    );
    expect(r.status).toBe('taken');
    expect(await readdir(join(dir, 'trial'))).toEqual(['0200.json.gz']);
  });
});
