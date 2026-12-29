import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  contractWindow,
  downloadNewOptionMinutes,
  downloadOptionMinutes,
  minuteHoldings,
  nextMinuteRange,
  planMinuteBatches,
} from './option-minutes';
import type { MarketDataVendor, OptionsVendor } from './vendor';

const SCOPE = { strikeBandPct: 10, maxDays: 60 };
const closes = [
  { day: '2026-01-02', c: 100 },
  { day: '2026-02-02', c: 100 },
  { day: '2026-03-02', c: 120 },
  { day: '2026-03-20', c: 120 },
];

describe('contractWindow', () => {
  it('keeps the days within the band and the days to expiry', () => {
    // Expiry 2026-03-20: 60 days ahead reaches it from 2026-01-19; strike 105 is in band at 100
    // and out at 120 (108 to 132).
    expect(contractWindow({ expiry: '2026-03-20', strike: 105 }, closes, SCOPE)).toEqual({
      from: '2026-02-02',
      to: '2026-02-02',
    });
    expect(contractWindow({ expiry: '2026-03-20', strike: 125 }, closes, SCOPE)).toEqual({
      from: '2026-03-02',
      to: '2026-03-20',
    });
    expect(contractWindow({ expiry: '2026-03-20', strike: 200 }, closes, SCOPE)).toBeUndefined();
  });
});

describe('planMinuteBatches', () => {
  it('groups by expiry, 100 a batch, skips out-of-scope and unrequestable symbols', () => {
    const contracts = [
      ...Array.from({ length: 150 }, (_, i) => ({
        symbol: `SPY260320C${String(100000 + i).padStart(8, '0')}`,
        expiry: '2026-03-20',
        strike: 105,
      })),
      { symbol: 'SPY260320C00500000', expiry: '2026-03-20', strike: 500 },
      { symbol: '1SPY260320C00105000', expiry: '2026-03-20', strike: 105 },
    ];
    const plan = planMinuteBatches('SPY', contracts, closes, SCOPE);
    expect(plan.map((b) => [b.expiry, b.n, b.symbols.length, b.from, b.to])).toEqual([
      ['2026-03-20', 0, 100, '2026-02-02', '2026-02-02'],
      ['2026-03-20', 1, 50, '2026-02-02', '2026-02-02'],
    ]);
  });
});

function fake(): MarketDataVendor & OptionsVendor & { barsAsked: number } {
  const v = {
    vendor: 'alpaca',
    feed: 'sip',
    optionsFeed: 'opra',
    barsAsked: 0,
    async dailyBars() {
      return {
        data: new Map([
          [
            'SPY',
            closes.map((x) => ({
              t: `${x.day}T05:00:00Z`,
              o: x.c,
              h: x.c,
              l: x.c,
              c: x.c,
              v: 1,
              n: 1,
              vw: x.c,
            })),
          ],
        ]),
        requests: 1,
      };
    },
    async optionContracts(
      _u: string,
      q: { status: string },
      onPage: (c: never[]) => Promise<void>,
    ) {
      if (q.status === 'inactive')
        await onPage([
          {
            symbol: 'SPY260320C00105000',
            underlying: 'SPY',
            rootSymbol: 'SPY',
            expiry: '2026-03-20',
            right: 'call',
            strike: '105',
            status: 'inactive',
            payload: {},
          },
        ] as never[]);
      return { requests: 1 };
    },
    async optionBars(
      symbols: readonly string[],
      _tf: string,
      _f: string,
      _t: string,
      onPage: (m: Map<string, never[]>) => Promise<void>,
    ) {
      v.barsAsked += 1;
      await onPage(
        new Map(
          symbols.map((s) => [
            s,
            [{ t: '2026-02-02T15:00:00Z', o: 1, h: 1, l: 1, c: 1, v: 1 }] as never[],
          ]),
        ),
      );
      return { requests: 1 };
    },
  };
  return v as never;
}

describe('downloadOptionMinutes', () => {
  it('writes each batch once and resumes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'minutes-'));
    const vendor = fake();
    const input = { dir, to: '2026-03-20', scope: SCOPE };
    const r = await downloadOptionMinutes(vendor, ['SPY'], input);
    expect(r).toMatchObject({ batches: 1, bars: 1, skipped: 0 });
    expect(await readdir(join(dir, 'SPY', '2026-03-20'))).toEqual(['0.json.gz']);
    const again = await downloadOptionMinutes(vendor, ['SPY'], input);
    expect(again).toMatchObject({ batches: 0, skipped: 1 });
    expect(vendor.barsAsked).toBe(1);
  });

  it('stops at the set time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'minutes-'));
    const r = await downloadOptionMinutes(fake(), ['SPY'], {
      dir,
      to: '2026-03-20',
      scope: SCOPE,
      stopAt: 0,
    });
    expect(r.batches).toBe(0);
  });
});

describe('nightly option minutes (N940)', () => {
  it('takes the sessions after the last day held, to the last one closed an hour ago', () => {
    // Thu Dec 24 2026 held; Mon Dec 28 at 17:15 New York (22:15Z): the 28th's session.
    expect(nextMinuteRange('2026-12-24', Date.parse('2026-12-28T22:15:00Z'))).toEqual({
      from: '2026-12-28',
      to: '2026-12-28',
    });
    // At 16:30 the 28th closed only half an hour ago: nothing new yet.
    expect(nextMinuteRange('2026-12-24', Date.parse('2026-12-28T21:30:00Z'))).toBeUndefined();
    // A night later with the 28th held: the 29th.
    expect(nextMinuteRange('2026-12-28', Date.parse('2026-12-29T22:15:00Z'))).toEqual({
      from: '2026-12-29',
      to: '2026-12-29',
    });
  });

  it('extends the full download into updates/, records the last day, and then has nothing new', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'minutes-'));
    const vendor = fake();
    await downloadOptionMinutes(vendor, ['SPY'], { dir, to: '2026-02-02', scope: SCOPE });
    expect(await minuteHoldings(dir)).toEqual({
      underlyings: ['SPY'],
      scope: SCOPE,
      lastTo: '2026-02-02',
    });
    const now = Date.parse('2026-03-20T22:15:00Z');
    const r = await downloadNewOptionMinutes(vendor, dir, { now });
    expect(r).toMatchObject({ from: '2026-02-03', to: '2026-03-20', batches: 1, stopped: false });
    expect(await readdir(join(dir, 'updates', '2026-02-03_2026-03-20', 'SPY'))).toContain(
      '2026-03-20',
    );
    expect(JSON.parse(await readFile(join(dir, 'updates', 'last.json'), 'utf8'))).toEqual({
      to: '2026-03-20',
    });
    expect((await minuteHoldings(dir))?.lastTo).toBe('2026-03-20');
    expect(await downloadNewOptionMinutes(vendor, dir, { now })).toBeUndefined();
  });

  it('finishes a stopped range in the same folder the next night before any newer day', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'minutes-'));
    await downloadOptionMinutes(fake(), ['SPY'], { dir, to: '2026-02-02', scope: SCOPE });
    const r = await downloadNewOptionMinutes(fake(), dir, {
      now: Date.parse('2026-03-02T22:15:00Z'),
      stopAt: 0,
    });
    expect(r).toMatchObject({ from: '2026-02-03', to: '2026-03-02', stopped: true });
    expect((await minuteHoldings(dir))?.lastTo).toBe('2026-02-02');
    // A night later: the same range and folder, not 2026-02-03_2026-03-03.
    const next = await downloadNewOptionMinutes(fake(), dir, {
      now: Date.parse('2026-03-03T22:15:00Z'),
    });
    expect(next).toMatchObject({ from: '2026-02-03', to: '2026-03-02', stopped: false });
    expect((await readdir(join(dir, 'updates'))).sort()).toEqual([
      '2026-02-03_2026-03-02',
      'last.json',
    ]);
    const after = await downloadNewOptionMinutes(fake(), dir, {
      now: Date.parse('2026-03-03T22:15:00Z'),
    });
    expect(after).toMatchObject({ from: '2026-03-03', to: '2026-03-03' });
  });
});
