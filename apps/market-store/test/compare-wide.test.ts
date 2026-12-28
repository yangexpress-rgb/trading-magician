import { ownAdjustment } from '@tm/alpaca';
import type { MarketStoreCoveragePush } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Adjustment, VendorBar } from '../src/adjust';
import type { Instrument, MembershipPeriod } from '../src/cloud';
import {
  inRegularSession,
  mismatchCsv,
  mismatchText,
  offCsv,
  offText,
  nightlyPriceCheck,
  readjustedFor,
  runWide,
  summarise,
  tonights,
  type Mismatch,
  type StockOff,
} from '../src/compare-wide';
import {
  daysCsv,
  explainDaily,
  explainDays,
  explainedCsv,
  explainedText,
  isTie,
} from '../src/explain';
import { FORMER_MEMBERS, memberBars } from '../src/companies';
import { connect, ensureDatabase, migrate, serverFromUrl, type Sql } from '../src/db';
import { indexDays, indexDaysClean, membersReport } from '../src/index-days';
import { lastPriceCheck, recentWithin } from '../src/report';
import {
  ACTIVITY_EVERY_MS,
  backfillDaily,
  backfillMinute,
  updateNightly,
  type RunContext,
} from '../src/run';
import { scopeInstruments } from '../src/universe';
import type { IntradayVendor, MarketDataVendor, VendorAction } from '../src/vendor';

/**
 * `compare --wide`, the nightly price check and the download reports (N849, N850) on Postgres
 * (TEST_DATABASE_URL), against a stand-in for Alpaca that adjusts prices by its own table.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_wide_${process.pid}`;

describe('why a stock differs (N929)', () => {
  const days = Array.from({ length: 40 }, (_, k) =>
    new Date(Date.UTC(2026, 9, 1 + k, 4)).toISOString(),
  );
  const event = { symbol: 'MO', day: '2026-12-28', event: 'dividend', factor: 0.985663 };
  const off = (list: readonly Mismatch[]) =>
    readjustedFor(list, { off: [{ symbol: 'MO', bars: 80 } as StockOff] }, [event]);
  const step = (by: (k: number) => number): Mismatch[] =>
    days.map((t, k) => ({
      symbol: 'MO',
      series: '1d',
      adjustment: 'all',
      t,
      field: 'c',
      store: 60 + k,
      alpaca: Math.round((60 + k) * by(k) * 100) / 100,
    }));

  it('names the dividend when the whole history moved by its own factor', () => {
    expect(off(step(() => 0.985663)).get('MO')).toEqual({
      kind: 'readjusted',
      event: 'dividend',
      day: '2026-12-28',
    });
  });

  it('leaves the cause open when anything else is off', () => {
    // An older correction lost under the same dividend: SKYD, GE and CSR on Dec 27.
    expect(off(step((k) => (k < 10 ? 0.985663 * 1.02 : 0.985663))).size).toBe(0);
    // Another step than the dividend's.
    expect(off(step(() => 0.95)).size).toBe(0);
    // Only part of the history.
    expect(off(step(() => 0.985663).slice(0, 20)).size).toBe(0);
    // A volume too, or a split-adjusted price.
    const [first, ...rest] = step(() => 0.985663);
    expect(off([{ ...first!, field: 'v', alpaca: 1, store: 2 }, ...rest]).size).toBe(0);
    expect(off([{ ...first!, adjustment: 'split' }, ...rest]).size).toBe(0);
    // No event at all.
    expect(
      readjustedFor(
        step(() => 0.985663),
        { off: [] },
        [],
      ).size,
    ).toBe(0);
  });
});

describe('which bars and stocks a check takes', () => {
  it('goes through a list in turn, and round again', () => {
    const list = ['a', 'b', 'c', 'd', 'e'];
    expect([0, 1, 2].map((night) => tonights(list, 2, night))).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'a'],
    ]);
    expect(tonights(list, 9, 4)).toEqual(list);
  });

  it('knows the regular session, half days too', () => {
    expect(inRegularSession('2026-12-23T14:25:00Z')).toBe(false);
    expect(inRegularSession('2026-12-23T14:30:00Z')).toBe(true);
    expect(inRegularSession('2026-12-23T20:55:00Z')).toBe(true);
    expect(inRegularSession('2026-12-23T21:00:00Z')).toBe(false);
    expect(inRegularSession('2026-12-24T18:00:00Z')).toBe(false);
    expect(inRegularSession('2026-12-25T15:00:00Z')).toBe(false);
  });

  it('counts a bar once however many of its figures differ, and tells the app no price', () => {
    const m = {
      symbol: 'AAA',
      series: '5m' as const,
      adjustment: 'split' as const,
      alpaca: 120.85,
      store: 120.86,
    };
    const list = [
      { ...m, t: '2024-06-07T13:35:00Z', field: 'o' as const },
      { ...m, t: '2024-06-07T13:30:00Z', field: 'o' as const },
      { ...m, t: '2024-06-07T13:30:00Z', field: 'c' as const },
    ];
    expect(summarise(list)).toEqual([
      { symbol: 'AAA', series: '5m', adjustment: 'split', bars: 2, first: '2024-06-07T13:30:00Z' },
    ]);
    expect(mismatchText(list[0]!)).toBe(
      'AAA 5m split 2024-06-07T13:35:00Z o: Alpaca 120.85, store 120.86',
    );
    expect(mismatchCsv(list).split('\n')).toHaveLength(5);
  });
});

// --- The stand-in --------------------------------------------------------------------------------

const DAYS = [
  '2024-06-04',
  '2024-06-05',
  '2024-06-06',
  '2024-06-07',
  '2024-06-10',
  '2024-06-11',
  '2024-06-12',
  '2024-06-13',
  '2024-06-14',
];
const SPLIT_DAY = '2024-06-10';
/** Raw prices before and from June 10, and the shares one became that day. */
const STOCKS: Record<string, { before: number; from: number; ratio: number }> = {
  AAA: { before: 1208.55, from: 121.25, ratio: 10 },
  LOW: { before: 0.3337, from: 1.3348, ratio: 0.25 },
  MID: { before: 5.125, from: 5.25, ratio: 1 },
  BIG: { before: 50.5, from: 51.25, ratio: 1 },
};
/** What Alpaca answers for the two that split, written out: 120.85, not 120.86. */
const SERVED: Record<string, number> = { AAA: 120.85, LOW: 1.335 };
/** Added to every 5-minute close of this stock when Alpaca is asked for adjusted bars. */
let fault: { symbol: string; by: number } | null = null;
let dailyFault: { symbol: string; by: number; before?: string } | null = null;

const bar = (symbol: string, day: string, at: string, adjustment: Adjustment): VendorBar => {
  const s = STOCKS[symbol]!;
  const changed = day < SPLIT_DAY && s.ratio !== 1 && adjustment !== 'raw';
  const p = changed ? SERVED[symbol]! : day < SPLIT_DAY ? s.before : s.from;
  const v = changed ? 1000 * s.ratio : 1000;
  return { t: `${day}T${at}:00Z`, o: p, h: p, l: p, c: p, v, n: 5, vw: p };
};
const MINUTES = ['12:00', '13:30', '13:31', '13:35'];
const calls: string[] = [];
const intraday: IntradayVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async intradayBars(symbols, timeframe, start, end, onPage, adjustment = 'raw') {
    const out = new Map<string, VendorBar[]>();
    for (const s of symbols) {
      calls.push(`${timeframe} ${s} ${adjustment}`);
      const list = DAYS.flatMap((d) =>
        MINUTES.filter((m) => timeframe === '1Min' || m !== '13:31').map((m) => {
          const b = bar(s, d, m, adjustment);
          // The 13:30 bar holds two minutes' trades.
          const two = timeframe === '5Min' && m === '13:30' ? 2 : 1;
          const off = adjustment !== 'raw' && fault?.symbol === s ? fault.by : 0;
          return { ...b, c: b.c + off, v: b.v * two, n: 5 * two };
        }),
      ).filter((b) => Date.parse(b.t) >= Date.parse(start) && Date.parse(b.t) <= Date.parse(end));
      if (list.length) out.set(s, list);
    }
    await onPage(out);
    return { requests: 1 };
  },
};
const splitOf = (symbol: string): VendorAction => ({
  vendorActionId: `${symbol}-split`,
  kind: symbol === 'AAA' ? 'forward_split' : 'reverse_split',
  symbol,
  otherSymbol: null,
  exDate: SPLIT_DAY,
  recordDate: null,
  payableDate: null,
  processDate: SPLIT_DAY,
  oldRate: symbol === 'AAA' ? '1' : '4',
  newRate: symbol === 'AAA' ? '10' : '1',
  cashRate: null,
  payload: { id: `${symbol}-split` },
});
const daily: MarketDataVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment) {
    const data = new Map<string, VendorBar[]>();
    for (const s of symbols)
      if (STOCKS[s])
        data.set(
          s,
          DAYS.filter((d) => d >= from && d <= to).map((d) => {
            const b = bar(s, d, '04:00', adjustment);
            return adjustment !== 'raw' &&
              dailyFault?.symbol === s &&
              d < (dailyFault.before ?? '9999')
              ? { ...b, c: b.c + dailyFault.by }
              : b;
          }),
        );
    return { data, requests: 1 };
  },
  async auctions() {
    return { data: new Map(), requests: 1 };
  },
  async corporateActions(symbols) {
    return { data: ['AAA', 'LOW'].filter((s) => symbols.includes(s)).map(splitOf), requests: 1 };
  },
  async listings() {
    return { data: [], requests: 0 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
};
const instruments: Instrument[] = Object.keys(STOCKS).map((symbol, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i + 1}`,
  symbol,
  assetClass: 'stock',
  kind: 'tradable',
  displayName: symbol,
  venue: 'XNAS',
  currency: 'USD',
}));
const periods: MembershipPeriod[] = instruments.map((i) => ({
  groupId: 'sp500',
  symbol: i.symbol,
  instrumentId: i.id,
  fromDate: '2016-01-04',
  toDate: null,
}));

describe.skipIf(!server)('checked against Alpaca on Postgres (N849, N850)', () => {
  let sql: Sql;
  let now = new Date('2024-06-15T02:00:00Z');
  const sent: MarketStoreCoveragePush[] = [];
  const log: string[] = [];
  const read = { rounding: { priceDecimals: null, roundVolume: true }, now: () => now };
  const ctx = (): RunContext => ({
    sql,
    vendor: daily,
    intraday,
    universe: { allInstruments: async () => instruments, membership: async () => periods },
    coverage: { publish: async (p) => void sent.push(p) },
    now: () => now,
    log: (l) => void log.push(l),
    scopeFrom: '2024-06-03',
    minuteFrom: '2024-06-03',
    commit: 'test',
    read,
  });
  const wide = async (vendor: IntradayVendor | null) =>
    runWide(sql, vendor, await scopeInstruments(sql), {
      asOf: '2024-06-14',
      to: '2024-06-14',
      minuteFrom: '2024-06-03',
      read,
    });

  beforeAll(async () => {
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    await backfillDaily(ctx());
  });
  afterAll(async () => {
    await sql?.end();
    const admin = connect(server!, 'postgres');
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  it('checks daily bars without a request, and says what it could not compare', async () => {
    calls.length = 0;
    const r = await wide(null);
    expect(calls).toEqual([]);
    expect(r.fiveMinute).toBeNull();
    // Four stocks, nine days, two adjustments; two of the stocks changed on four days.
    expect(r.daily).toMatchObject({ stocks: 4, bars: 72, reproduced: 72, mismatches: [] });
    expect(r.daily.adjusted).toEqual({ bars: 16, reproduced: 16 });
    // No minute bars yet: the 5-minute check names every stock rather than pass.
    const five = (await wide(intraday)).fiveMinute!;
    expect(five.bars).toBe(0);
    expect(new Set(five.notHeld)).toEqual(new Set(['AAA', 'LOW', 'MID', 'BIG']));
  });

  it('tells the app that a download runs, how far it is, and that it ended (N850)', async () => {
    sent.length = 0;
    await backfillMinute(ctx());
    expect(sent.map((p) => p.activity ?? null)).toEqual([
      {
        what: '1-minute bars from 2024-06-03 to 2024-06-14',
        startedAt: now.toISOString(),
        done: 0,
        total: 1,
      },
      null,
    ]);
    expect(ACTIVITY_EVERY_MS).toBe(900_000);
  });

  it('compares every split and each price range on 5-minute bars', async () => {
    const r = await wide(intraday);
    const five = r.fiveMinute!;
    expect(r.splits).toBe(2);
    expect(r.samples.filter((s) => s.why === 'split on 2024-06-10').map((s) => s.symbol)).toEqual([
      'AAA',
      'LOW',
    ]);
    expect(r.samples[0]).toMatchObject({ from: '2024-06-05', to: '2024-06-11' });
    expect(five.stocks).toBe(4);
    expect(five.mismatches).toEqual([]);
    expect(five.reproduced).toBe(five.bars);
    expect(five.adjusted.bars).toBeGreaterThan(0);
    // The 8:00 bar is counted apart: no back test reads it.
    expect(five.outsideSession.bars).toBe(five.bars / 2);
    expect(five.tiers.from1.stocks).toBe(2);
  });

  it('lists every bar that differs', async () => {
    fault = { symbol: 'AAA', by: 0.01 };
    const five = (await wide(intraday)).fiveMinute!;
    fault = null;
    expect(five.bars - five.reproduced).toBe(five.mismatches.length);
    expect(new Set(five.mismatches.map((m) => `${m.symbol} ${m.field}`))).toEqual(
      new Set(['AAA c']),
    );
    expect(five.mismatches).toHaveLength(20);
    // One line for the stock (N855): a cent off, on every bar compared.
    expect(five.off).toHaveLength(1);
    expect(five.off[0]).toMatchObject({ symbol: 'AAA', priceBars: 20, volumeBars: 0, bars: 20 });
    expect(five.off[0]!.worst).toBeCloseTo(0.01 / 120.85, 6);
  });

  it('names a stock whose factor is missing, and by how much its price is off (N855)', async () => {
    await sql
      .begin(async (tx) => {
        await tx`UPDATE store.factor SET split_ratio = 1
        WHERE instrument_id = (SELECT instrument_id FROM store.instrument WHERE symbol = 'AAA')`;
        const r = await runWide(tx as unknown as Sql, null, await scopeInstruments(tx as never), {
          asOf: '2024-06-14',
          to: '2024-06-14',
          read,
        });
        expect(r.daily.off).toHaveLength(1);
        expect(r.daily.off[0]).toMatchObject({
          symbol: 'AAA',
          bars: 18,
          priceBars: 8,
          first: '2024-06-04T04:00:00Z',
          last: '2024-06-07T04:00:00Z',
        });
        expect(r.daily.off[0]!.worst).toBeCloseTo(1208.55 / 120.85 - 1, 2);
        expect(offText('Daily bars', r.daily.off)).toContain('more than 1% in 1,');
        expect(offCsv(r.daily.off).split('\n')[1]).toMatch(/^AAA,1d,18,8,0,9\d\d\.\d{4},/);
        throw new Error('rolled back');
      })
      .catch((e: Error) => expect(e.message).toBe('rolled back'));
  });

  it('shows what a differing figure is worked out from, and whether it is a tie (N861)', async () => {
    await sql
      .begin(async (tx) => {
        const change = (symbol: string, day: string, set: string) =>
          tx.unsafe(`UPDATE store.bar_1d_adj SET ${set} WHERE adjustment = 'all' AND day = '${day}'
            AND instrument_id = (SELECT instrument_id FROM store.instrument WHERE symbol = '${symbol}')`);
        // The other cent of an exact half, prices 17 cents off, and one share too few.
        await change('AAA', '2024-06-05', 'c = 120.86');
        await change('MID', '2024-06-06', 'o = o + 0.17');
        await change('LOW', '2024-06-07', 'v = v - 1');
        const db = tx as unknown as Sql;
        const rows = await explainDaily(db, await scopeInstruments(db), '2024-06-14');
        expect(rows).toHaveLength(3);
        const [tie, off, volume] = ['AAA', 'MID', 'LOW'].map((x) =>
          rows.find((r) => r.symbol === x)!,
        );
        expect(tie).toMatchObject({
          day: '2024-06-05',
          field: 'c',
          raw: 1208.55,
          factor: '0.1',
          unrounded: '120.855',
          stretch: { from: '2024-06-04', to: '2024-06-07', figures: 16 },
        });
        expect(tie!.distance).toBeLessThan(1e-9);
        expect(isTie(tie!)).toBe(true);
        expect(off).toMatchObject({ raw: 5.125, factor: '1', unrounded: '5.125' });
        expect(off!.distance).toBeCloseTo(169.5, 6);
        expect(isTie(off!)).toBe(false);
        expect(volume).toMatchObject({ field: 'v', raw: 1000, store: 250, alpaca: 249 });
        expect(volume!.stretch).toMatchObject({ figures: 4, ours: 3, best: 3 });
        const text = explainedText(rows).join('\n');
        expect(text).toContain('2 prices and 1 volumes differ');
        expect(text).toContain('Ties: 1 of the prices.');
        expect(text).toContain('NOT A TIE MID all 2024-06-06 o: Alpaca 5.295, store 5.125');
        expect(explainedCsv(rows).trim().split('\n')).toHaveLength(4);
        throw new Error('rolled back');
      })
      .catch((e: Error) => expect(e.message).toBe('rolled back'));
  });

  it('shows a few days from every side, with the events around them (N861)', async () => {
    const aaa = (await scopeInstruments(sql)).find((i) => i.symbol === 'AAA')!;
    const window = { from: '2024-06-06', to: '2024-06-10', asOf: '2024-06-14' };
    const found = await explainDays(sql, daily, aaa, window);
    const closes = (adjustment: Adjustment, source: string) =>
      found.bars
        .filter((b) => b.adjustment === adjustment && b.source === source)
        .map((b) => [b.day, b.bar.c]);
    const adjusted = [
      ['2024-06-06', 120.85],
      ['2024-06-07', 120.85],
      ['2024-06-10', 121.25],
    ];
    expect(closes('raw', 'kept').map(([, c]) => c)).toEqual([1208.55, 1208.55, 121.25]);
    for (const source of ['kept', 'worked out', 'alpaca now'])
      expect(closes('all', source)).toEqual(adjusted);
    expect(found.events).toHaveLength(1);
    expect(found.events[0]).toMatchObject({ exDate: SPLIT_DAY });
    expect(found.events[0]!.listed).toContain('AAA forward_split');
    expect(daysCsv(found).trim().split('\n')).toHaveLength(1 + 3 * 8 + 1);
  });

  it('asks for the company that had the ticker on a day, when told to (N877)', async () => {
    const aaa = (await scopeInstruments(sql)).find((i) => i.symbol === 'AAA')!;
    const asked: (string | undefined)[] = [];
    const other: Pick<MarketDataVendor, 'dailyBars'> = {
      async dailyBars(symbols, from, to, adjustment, tickerOn) {
        asked.push(tickerOn);
        const r = await daily.dailyBars(symbols, from, to, adjustment);
        if (tickerOn)
          r.data = new Map([...r.data].map(([s, l]) => [s, l.map((b) => ({ ...b, c: 7 }))]));
        return r;
      },
    };
    const window = { from: '2024-06-06', to: '2024-06-07', asOf: '2024-06-14' };
    await explainDays(sql, other, aaa, window);
    expect(asked).toEqual([undefined, undefined, undefined]);
    const found = await explainDays(sql, other, aaa, { ...window, tickerOn: '2024-06-06' });
    expect(asked.slice(3)).toEqual([undefined, undefined, undefined, '2024-06-06']);
    const then = found.bars.filter((b) => b.source === 'alpaca by day');
    expect(then.map((b) => [b.day, b.adjustment, b.bar.c])).toEqual([
      ['2024-06-06', 'raw', 7],
      ['2024-06-07', 'raw', 7],
    ]);
  });

  it("finds a member whose bars are another company's, and one held twice (N877)", async () => {
    await sql
      .begin(async (tx) => {
        const db = tx as unknown as Sql;
        // BIG was a member under a former ticker too, and AAA left on June 7.
        await tx`UPDATE store.membership_period SET to_date = '2024-06-07' WHERE symbol = 'AAA'`;
        await tx`INSERT INTO store.membership_period
                   SELECT group_id, 'OLD', app_instrument_id, from_date, '2024-06-06', vendor, feed,
                          fetched_at, batch_id FROM store.membership_period WHERE symbol = 'BIG'`;
        await tx`UPDATE store.membership_period SET from_date = '2024-06-06' WHERE symbol = 'BIG'`;
        // MID holds what BIG holds.
        await tx`UPDATE store.bar_1d_raw m SET o = b.o, h = b.h, l = b.l, c = b.c, v = b.v
                   FROM store.bar_1d_raw b, store.instrument i, store.instrument j
                  WHERE m.instrument_id = i.instrument_id AND i.symbol = 'MID'
                    AND b.instrument_id = j.instrument_id AND j.symbol = 'BIG' AND b.day = m.day`;
        const asked: string[] = [];
        const then: Pick<MarketDataVendor, 'dailyBars'> = {
          async dailyBars(symbols, from, to, adjustment, tickerOn) {
            asked.push(`${symbols.join()} ${from} ${to} ${adjustment} ${tickerOn}`);
            const own = symbols[0] === 'OLD' ? 'BIG' : symbols[0]!;
            const r = await daily.dailyBars([own], from, to, adjustment);
            const list = r.data.get(own)!;
            return { ...r, data: new Map([[symbols[0]!, list]]) };
          },
        };
        const input = { from: '2024-06-04', to: '2024-06-14', by: 'app' as const };
        const r = await indexDays(db, then, input);
        // Each stay is asked who had the ticker on its last day, and on its first.
        expect(asked).toContain('AAA 2024-06-04 2024-06-06 raw 2024-06-06');
        expect(asked).toContain('OLD 2024-06-04 2024-06-05 raw 2024-06-05');
        expect(asked).toContain('BIG 2024-06-06 2024-06-14 raw 2024-06-14');
        expect(asked).toContain('BIG 2024-06-06 2024-06-14 raw 2024-06-06');
        expect(indexDaysClean(r)).toBe(false);
        // The app's instrument is what counts: OLD is read as BIG.
        expect(r.stays.find((s) => s.symbol === 'OLD')).toMatchObject({ heldAs: 'BIG' });
        expect(r.ranges.map((x) => [x.finding, x.from, x.to, x.days])).toEqual([
          ['other prices', '2024-06-04', '2024-06-14', 9],
          ['twice', '2024-06-04', '2024-06-05', 2],
          ['twice', '2024-06-06', '2024-06-14', 7],
        ]);
        // The nightly check tells it, unless the days are explained (N879).
        const line = { symbol: 'MID', from: '2024-06-04', to: '2024-06-14', days: 9 };
        const night = membersReport(r);
        // N884: a company counted twice on two days of a year is within tolerance; seven are not.
        const tolerated = {
          symbol: 'MID and OLD',
          from: '2024-06-04',
          to: '2024-06-05',
          days: 2,
          why: 'Within tolerance: at most 2 such days a year (N884)',
        };
        expect(night).toMatchObject({ stays: 5, known: [tolerated], failed: null });
        expect(night.differing).toHaveLength(2);
        expect(night.differing[0]).toEqual(line);
        expect(night.open[0]).toContain('sp500 MID 2024-06-04 to 2024-06-14, 9 days: other prices');
        const explained = [{ ...line, finding: 'other prices' as const, why: 'looked into' }];
        expect(membersReport(await indexDays(db, then, { ...input, explained }))).toMatchObject({
          differing: [{ days: 7 }],
          known: [{ ...line, why: 'looked into' }, tolerated],
        });
        throw new Error('rolled back');
      })
      .catch((e: Error) => expect(e.message).toBe('rolled back'));
  });

  it("writes a former member's own bars in order, asked as of its last day (N877)", async () => {
    const asked: string[] = [];
    const files = { daily: [] as string[], minutes: [] as string[] };
    const { requests, moves } = await memberBars(
      {
        dailyBars: (symbols, from, to, adjustment, on) => {
          asked.push(`1Day ${adjustment} ${on}`);
          return daily.dailyBars(symbols, from, to, adjustment);
        },
        intradayBars: (symbols, timeframe, start, end, onPage, adjustment, on) => {
          asked.push(`${timeframe} ${start} ${end} ${adjustment} ${on}`);
          return intraday.intradayBars(symbols, timeframe, start, end, onPage, adjustment);
        },
      },
      [{ ticker: 'AAA', last: '2024-06-12', name: 'A' }],
      '2024-03-08',
      {
        daily: (l) => void files.daily.push(...l),
        minutes: (l) => void files.minutes.push(...l),
      },
    );
    expect(requests).toBe(5);
    expect(moves.map((m) => [m.ticker, m.adjustment, m.day])).toEqual([
      ['AAA', 'split', '2024-06-10'],
      ['AAA', 'all', '2024-06-10'],
    ]);
    expect(moves[0]!.ratio).toBeCloseTo(0.1, 4);
    expect(asked).toEqual([
      '1Day raw 2024-06-12',
      '1Day split 2024-06-12',
      '1Day all 2024-06-12',
      '1Min 2024-03-08T05:00:00.000Z 2024-06-07T03:59:59.000Z raw 2024-06-12',
      '1Min 2024-06-07T04:00:00.000Z 2024-06-13T03:59:59.000Z raw 2024-06-12',
    ]);
    expect(files.daily).toHaveLength(21);
    expect(files.daily[0]).toBe('AAA,2024-06-04,raw,1208.55,1208.55,1208.55,1208.55,1000');
    // Adjusted to its last day, worked out from the raw prices: a tenth, to the ranges' width.
    expect(files.daily[7]).toMatch(/^AAA,2024-06-04,split,120\.8\d*,.*,(9999|1000\d)$/);
    expect(files.daily[13]).toBe('AAA,2024-06-12,split,121.25,121.25,121.25,121.25,1000');
    expect(files.minutes).toHaveLength(28);
    // 12:00 UTC is 8:00 in New York in June.
    expect(files.minutes[0]).toBe('AAA,2024-06-04,480,1208.55,1000');
    expect(files.minutes.at(-1)).toBe('AAA,2024-06-12,575,121.25,1000');
    expect(FORMER_MEMBERS.map((m) => m.ticker)).toEqual(
      [...FORMER_MEMBERS.map((m) => m.ticker)].sort(),
    );
  });

  it("takes a later owner's splits out of a former member's adjusted prices (N879)", () => {
    // Raw 60 to 69.9; a dividend of 1% on day 6, and the later owner's 1-for-1,000 on every day.
    const round = (x: number) => Math.round(x * 100) / 100;
    const list = Array.from({ length: 10 }, (_, k) => {
      const raw = [60.13 + k, 60.77 + k, 59.61 + k, 60.35 + k];
      const day = `2024-07-${String(k + 1).padStart(2, '0')}`;
      return { day, raw, served: raw.map((p) => round(p * 1000 * (k < 6 ? 0.99 : 1))) };
    });
    const { factors, moves } = ownAdjustment(list);
    expect(moves).toEqual([{ day: '2024-07-07', ratio: expect.closeTo(0.99, 6) }]);
    expect(factors.get('2024-07-10')).toBe(1);
    expect(factors.get('2024-07-01')).toBeCloseTo(0.99, 6);
    // One bar corrected on one side only is no event.
    list[7]!.served = list[7]!.served.map((p) => p * 1.02);
    expect(ownAdjustment(list).moves).toEqual(moves);
    expect(ownAdjustment(list).factors.get('2024-07-08')).toBe(1);
    expect(ownAdjustment([])).toEqual({ factors: new Map(), moves: [], level: 1 });
  });

  it('checks a sample every night, and asks again until what differed matches', async () => {
    sent.length = 0;
    await updateNightly(ctx());
    expect(sent.at(-1)?.prices).toMatchObject({
      daily: { stocks: 4, bars: 72, reproduced: 72 },
      differing: 0,
      differences: [],
      // Alpaca's first bar of the stand-in is of June 4: a day it has none for either raises nothing.
      members: { stays: 4, differing: [], failed: null },
      failed: null,
    });
    expect(sent.at(-1)?.prices?.fiveMinute?.stocks).toBe(4);
    expect(sent.at(-1)?.activity).toBeNull();

    // 1%: beyond T1's tolerance on every bar of the session (N884).
    fault = { symbol: 'LOW', by: 0.05 };
    now = new Date('2024-06-16T02:00:00Z');
    const r = await updateNightly(ctx());
    expect(r.errors).toEqual([]);
    const found = sent.at(-1)!.prices!;
    expect(found.differing).toBeGreaterThan(0);
    expect(new Set(found.differences.map((d) => `${d.symbol} ${d.series}`))).toEqual(
      new Set(['LOW 5m']),
    );
    expect(log.some((l) => l.startsWith('  DIFFERS LOW 5m'))).toBe(true);

    // Alpaca can't be asked the next night: what differed still counts, and the reason is said.
    const down: IntradayVendor = {
      ...intraday,
      intradayBars: async (...a) => {
        if (a[5] && a[5] !== 'raw') throw new Error('Alpaca went away');
        return intraday.intradayBars(...a);
      },
    };
    const night = await updateNightly({ ...ctx(), intraday: down });
    expect(night.errors).toEqual(['price check: 5-minute bars: Alpaca went away']);
    expect(sent.at(-1)!.prices).toMatchObject({
      differing: found.differing,
      fiveMinute: null,
      failed: '5-minute bars: Alpaca went away',
    });
    expect((await lastPriceCheck(sql))?.again.map((a) => a.symbol)).toContain('LOW');

    fault = null;
    await updateNightly(ctx());
    expect(sent.at(-1)!.prices).toMatchObject({ differing: 0, differences: [], failed: null });
  });

  it('ends a difference with a repair, and keeps the night’s own time (N929)', async () => {
    dailyFault = { symbol: 'MID', by: 5 };
    await updateNightly(ctx());
    const night = sent.at(-1)!.prices!;
    expect(night.differing).toBeGreaterThan(0);
    dailyFault = null;
    now = new Date(now.getTime() + 3_600_000);
    await backfillDaily(ctx(), {});
    const repaired = sent.at(-1)!.prices!;
    expect(repaired).toMatchObject({
      checkedAt: night.checkedAt,
      recheckedAt: now.toISOString(),
      differing: 0,
      differences: [],
      known: { tolerance: { passed: true } },
      fiveMinute: night.fiveMinute,
      members: night.members,
      failed: null,
    });
    // The drift note counts nights, not repairs.
    expect(await recentWithin(sql, 100)).toHaveLength(
      Number(
        (
          await sql`SELECT count(*) AS n FROM store.store_version
                     WHERE kind = 'update' AND status = 'done' AND detail ? 'prices'`
        )[0]!.n,
      ),
    );
  });

  it('says so when Alpaca counted a dividend the store still waits with (N929)', async () => {
    // Alpaca's bars of MID, dividends included, already carry a dividend of the day after `now`.
    const day = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
    const rolledBack = new Error('rolled back');
    const run = sql.begin(async (tx) => {
      const own = tx as unknown as Sql;
      await own`INSERT INTO store.factor_set (instrument_id, set_no, digest, is_current, vendor, feed, fetched_at,
                       batch_id)
                SELECT i.instrument_id, 99, 'test',
                       NOT EXISTS (SELECT 1 FROM store.factor_set s
                                    WHERE s.instrument_id = i.instrument_id AND s.is_current),
                       'alpaca', 'sip', now(), (SELECT batch_id FROM store.fetch_batch LIMIT 1)
                  FROM store.instrument i WHERE i.symbol = 'MID'`;
      await own`INSERT INTO store.factor (instrument_id, set_no, ex_date, split_ratio, dividend_factor,
                       spinoff_factor, cum_split, cum_all, status, action_ids, vendor, feed,
                       fetched_at, batch_id)
                SELECT s.instrument_id, s.set_no, ${day}::date, 1, 0.98, 1, 1, 1, 'pending',
                       '{}', 'alpaca', 'sip', now(), (SELECT batch_id FROM store.fetch_batch LIMIT 1)
                  FROM store.factor_set s JOIN store.instrument i USING (instrument_id)
                 WHERE i.symbol = 'MID' AND s.is_current`;
      await own`UPDATE store.bar_1d_adj b
                   SET o = o * 0.98, h = h * 0.98, l = l * 0.98, c = c * 0.98
                  FROM store.instrument i
                 WHERE i.instrument_id = b.instrument_id AND i.symbol = 'MID'
                   AND b.adjustment = 'all'`;
      const r = await nightlyPriceCheck(own, null, await scopeInstruments(own), {
        now,
        asOf: now.toISOString().slice(0, 10),
        to: '2024-06-14',
        read: { rounding: { priceDecimals: null, roundVolume: true } },
        previous: null,
      });
      expect(r.check.differing).toBeGreaterThan(5);
      expect(r.check.differences.map((d) => [d.symbol, d.cause])).toEqual([
        ['MID', { kind: 'readjusted', event: 'dividend', day }],
      ]);
      throw rolledBack;
    });
    await expect(run).rejects.toBe(rolledBack);
  });

  it('counts a price on a half apart, and raises nothing for it (N865)', async () => {
    // 1208.55 ÷ 10 is 120.855: served as 120.85, here for once as 120.86 on the close.
    dailyFault = { symbol: 'AAA', by: 0.01, before: SPLIT_DAY };
    log.length = 0;
    await updateNightly(ctx());
    dailyFault = null;
    expect(sent.at(-1)!.prices).toMatchObject({
      daily: { bars: 72, reproduced: 64 },
      differing: 0,
      differences: [],
      known: { ties: 8, accepted: [] },
    });
    expect(log.filter((l) => l.startsWith('  KNOWN AAA 1d'))).toHaveLength(8);
    expect(log.some((l) => l.startsWith('  DIFFERS'))).toBe(false);
  });

  it('passes a difference within tolerance, counts it, and says whether it was exact (N884)', async () => {
    dailyFault = { symbol: 'MID', by: 0.01 };
    log.length = 0;
    await updateNightly(ctx());
    dailyFault = null;
    expect(sent.at(-1)!.prices).toMatchObject({
      differing: 0,
      differences: [],
      known: { tolerance: { within: 18, allowed: 0, passed: true, drift: expect.any(String) } },
    });
    expect(log.some((l) => l.includes('PASSES on T1'))).toBe(true);
  });

  it('stops a stock with more than five bars beyond tolerance, however few bars that is overall', async () => {
    // Like LLL: one stock's bars far off, a small part of all bars compared.
    dailyFault = { symbol: 'MID', by: 5 };
    await updateNightly(ctx());
    dailyFault = null;
    const prices = sent.at(-1)!.prices!;
    expect(prices.known?.tolerance).toMatchObject({ passed: false });
    expect(prices.known?.tolerance?.line).toMatch(/^STOPS on T1.*MID \(18\)/);
    expect(prices.known?.tolerance?.line).toMatch(
      / known bars \(ties and accepted\), 0 more within tolerance; exact: no\.$/,
    );
  });

  it('finds a daily bar the factors no longer explain', async () => {
    dailyFault = { symbol: 'MID', by: 5 };
    await updateNightly(ctx());
    dailyFault = null;
    expect(sent.at(-1)!.prices!.differences.map((d) => [d.symbol, d.series, d.bars])).toEqual([
      ['MID', '1d', 9],
      ['MID', '1d', 9],
    ]);
  });
});
