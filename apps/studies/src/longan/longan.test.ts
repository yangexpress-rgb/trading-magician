import { createHash } from 'node:crypto';
import { canonicalJson, regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../hmm-regime/random';
import { dailyKey, SPY_ID, type StudyData } from './data';
import { DRAFTS } from './definitions';
import { longanDefinition, regimeGate, runDraft, s00511 } from './engine';
import { agreement, figures, realTrades } from './report';
import { EXIT_AT_OPEN, NO_TARGET, stockSignals, type DayBar } from './signals';

const QQQ_ID = 'b4000000-0000-4000-8000-00000000aaaa';
const r4 = (x: number) => Math.round(x * 100) / 100;

/** A trending random walk with real-looking bars: drift, noise and the odd pullback. */
function walk(days: readonly string[], seed: number, drift: number, vol: number): Bar[] {
  const rnd = mulberry32(seed);
  let close = 50 + 50 * rnd();
  return days.map((day) => {
    const s = regularSession(day);
    if (!s) throw new Error(day);
    const open = r4(close * (1 + (rnd() - 0.5) * vol * 0.6));
    close = r4(Math.max(1, close * (1 + drift + (rnd() - 0.5) * 2 * vol)));
    const high = r4(Math.max(open, close) * (1 + rnd() * vol * 0.7));
    const low = r4(Math.min(open, close) * (1 - rnd() * vol * 0.7));
    return {
      start: s.open,
      end: s.close,
      open: new Decimal(open),
      high: new Decimal(high),
      low: new Decimal(low),
      close: new Decimal(close),
      volume: new Decimal(10_000_000),
    };
  });
}

function fakeStudy(): StudyData {
  const days = tradingDays('2020-09-01', '2022-12-30');
  const series = new Map<string, Bar[]>();
  const instruments = new Map();
  const memberSpans = new Map();
  for (let k = 0; k < 30; k++) {
    const id = `b4000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
    instruments.set(id, { symbol: `S${k}`, assetClass: 'stock', lotSize: '1' });
    memberSpans.set(id, [{ from: '2020-01-01', to: null }]);
    series.set(dailyKey(id), walk(days, 100 + k, 0.0004 + k * 0.00005, 0.02));
  }
  series.set(dailyKey(SPY_ID), walk(days, 7, 0.0006, 0.01));
  series.set(dailyKey(QQQ_ID), walk(days, 8, 0.0006, 0.012));
  const members = [...memberSpans.keys()].sort();
  return {
    manifest: {} as StudyData['manifest'],
    universe: { instruments, members, memberSpans, leftOut: [] },
    spy: { symbol: 'SPY', assetClass: 'etf', lotSize: '1' },
    qqq: { id: QQQ_ID, ref: { symbol: 'QQQ', assetClass: 'etf', lotSize: '1' } },
    vix: new Map(days.map((d) => [d, 15])),
    data: { series, dataVersions: ['test'], warnings: [] },
  };
}

const bar = (day: string, o: number, h: number, l: number, c: number): DayBar => ({
  day,
  open: o,
  high: h,
  low: l,
  close: c,
});

describe('signals', () => {
  it('reads nothing ahead: a later bar never changes an earlier value', () => {
    const days = tradingDays('2021-01-04', '2021-12-30');
    const bars = walk(days, 3, 0.001, 0.02).map((b, i) =>
      bar(
        days[i] as string,
        b.open.toNumber(),
        b.high.toNumber(),
        b.low.toNumber(),
        b.close.toNumber(),
      ),
    );
    const ema = bars.map((b) => b.close * 0.97);
    const atr = bars.map(() => 1);
    const gate = bars.map(() => true);
    const full = stockSignals({
      bars,
      ema,
      atr,
      gate,
      from: days[0] as string,
      to: '2021-12-30',
      entryRule: 'H1orH2',
      exitRule: 'scale',
    });
    const cut = 150;
    const part = stockSignals({
      bars: bars.slice(0, cut),
      ema: ema.slice(0, cut),
      atr: atr.slice(0, cut),
      gate: gate.slice(0, cut),
      from: days[0] as string,
      to: '2021-12-30',
      entryRule: 'H1orH2',
      exitRule: 'scale',
    });
    expect([...part.entry]).toEqual([...full.entry.slice(0, cut)]);
    expect([...part.stop]).toEqual([...full.stop.slice(0, cut)]);
    expect([...part.target]).toEqual([...full.target.slice(0, cut)]);
  });

  it('gives no stop or target while flat', () => {
    const days = tradingDays('2021-01-04', '2021-03-01');
    const bars = days.map((d) => bar(d, 10, 10.5, 9.5, 10));
    const out = stockSignals({
      bars,
      ema: bars.map(() => 10),
      atr: bars.map(() => 1),
      gate: bars.map(() => true),
      from: '2021-01-01',
      to: '2021-12-31',
      entryRule: 'H2',
      exitRule: 'scale',
    });
    expect(out.trades).toEqual([]);
    expect([...out.stop].every((x) => x === EXIT_AT_OPEN)).toBe(true);
    expect([...out.target].every((x) => x === NO_TARGET)).toBe(true);
  });
});

describe('the engine runs the shadow trades', () => {
  const s = fakeStudy();
  const gate = regimeGate(s);
  for (const id of ['A2', 'A2-sig', 'A2-tgt', 'A1']) {
    it(`${id}: every engine trade is a shadow trade, entry and exits the same`, () => {
      const draft = DRAFTS.find((d) => d.id === id);
      if (!draft) throw new Error(id);
      const run = runDraft(s, draft, '2022-01-01', '2022-12-30', gate);
      const a = agreement(run);
      const trades = realTrades(run, (m) => s.universe.instruments.get(m)?.symbol ?? m);
      const f = figures(run.result, trades);
      expect(a.differ).toEqual([]);
      if (id !== 'A1') expect(a.matched).toBeGreaterThan(0);
      expect(a.matched).toBeLessThanOrEqual(a.shadowTrades * 3);
      expect(f.trades).toBeGreaterThanOrEqual(0);
    });
  }
});

describe('definitions', () => {
  it('S00511 v2 is the stored definition (its hash)', () => {
    expect(createHash('sha256').update(canonicalJson(s00511())).digest('hex')).toBe(
      '5906087052f0343f43ec1f34768abc5aca08e333c526069821441e5cce2b9578',
    );
  });
  it('every draft is a valid app definition', () => {
    for (const d of DRAFTS) expect(longanDefinition(d).trade.kind).toBe('group');
  });
});
