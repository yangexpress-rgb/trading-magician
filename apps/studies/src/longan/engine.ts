import {
  simulate,
  type BacktestInputs,
  type BacktestResult,
  type InstrumentRef,
} from '@tm/backtest';
import {
  atr as atrOf,
  CONTEXT_INSTRUMENT_ID,
  ema as emaOf,
  nyDate,
  parseDefinition,
  type Bar,
  type MembershipSpan,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { StudyData } from './data';
import { dailyKey, SPY_ID } from './data';
import { BACKTEST, POOL_PERCENT, RULES, type Draft } from './definitions';
import s00511v2 from './s00511-v2.json' with { type: 'json' };
import { NO_TARGET, stockSignals, type DayBar, type ShadowTrade } from './signals';

/**
 * The app's own back-test engine (`simulate`) runs every draft: ranking, funding, sizing, fills,
 * slippage and costs are the app's. What the engine cannot hold (the method's per-stock state) is
 * worked out by `signals.ts` and handed to it as a series of the stock's own under adjustment
 * "none", whose fields carry, for each session, what the next session's orders use:
 *
 * - open: 1 when a buy stop goes 1 tick above today's high for tomorrow (Enter when reads it);
 * - close: the sell-stop level for tomorrow (EXIT_AT_OPEN sells at tomorrow's open);
 * - high: the first target's sell limit for tomorrow, or NO_TARGET.
 *
 * Exit when is always true, so a held cycle places both Exit legs (Day orders) every session; when
 * they expire unfilled the engine says exit_incomplete and places them again with the next
 * session's levels. A scale-out draft trades each stock as three copies of a third each: copy a
 * takes the first target, copies b and c leave on the stops and exit signals only.
 */

export const studyInputs = (from: string, to: string, initialCapital: string): BacktestInputs => ({
  from,
  to,
  interval: '1d',
  initialCapital,
  adjustment: BACKTEST.adjustment,
  slippageBps: BACKTEST.slippageBps,
  commissionPerShare: BACKTEST.commissionPerShare,
  commissionMin: BACKTEST.commissionMin,
  maxVolumePct: BACKTEST.maxVolumePct,
  borrowRatePct: BACKTEST.borrowRatePct,
});

/** S00511 version 2 exactly as stored (its definition hash checked equal on Dec 31). */
export const s00511 = (): StrategyDefinition => parseDefinition(structuredClone(s00511v2));

/** S00511 v2 on the snapshot, as the app's runner runs it, for one window. */
export function runS00511(s: StudyData, from: string, to: string): BacktestResult {
  return simulate({
    definition: s00511(),
    instruments: s.universe.instruments,
    inputs: studyInputs(from, to, s00511v2.initialCapital),
    data: s.data,
    members: s.universe.members,
    memberSpans: s.universe.memberSpans,
  });
}

// ---------------------------------------------------------------------------
// Inputs the signals read

const num = (d: Decimal | undefined) => (d === undefined ? undefined : d.toNumber());
const dayOf = (b: Bar) => nyDate(b.start);

export const toDayBars = (bars: readonly Bar[]): DayBar[] =>
  bars.map((b) => ({
    day: dayOf(b),
    open: b.open.toNumber(),
    high: b.high.toNumber(),
    low: b.low.toNumber(),
    close: b.close.toNumber(),
  }));

/** EMA(n) of closes and Wilder's ATR(n), as the app's indicators compute them. */
export const emaOfBars = (bars: readonly Bar[], n: number) =>
  emaOf(
    bars.map((b) => b.close),
    n,
  ).map(num);
export const atrOfBars = (bars: readonly Bar[], n: number) => atrOf(bars, n).map(num);

/** An index or ETF below a falling EMA on a day: close < EMA and EMA below its value `slope` bars back. */
export function belowFalling(bars: readonly Bar[]): Map<string, boolean> {
  const e = emaOfBars(bars, RULES.regimeEma);
  const out = new Map<string, boolean>();
  bars.forEach((b, i) => {
    const now = e[i];
    const back = e[i - RULES.regimeSlopeBars];
    if (now === undefined || back === undefined) return;
    out.set(dayOf(b), b.close.toNumber() < now && now < back);
  });
  return out;
}

/**
 * §3.2, as of each session's close: entries stop when SPY and QQQ are both below a falling EMA(21),
 * or when the VIX closed at or above 30. The VIX close used is the session before's: the store's
 * VIX close comes after the 4 PM decision, so reading the same day's would read ahead.
 */
export function regimeGate(s: StudyData): Map<string, boolean> {
  const spy = s.data.series.get(dailyKey(SPY_ID)) ?? [];
  const qqq = s.data.series.get(dailyKey(s.qqq.id)) ?? [];
  const spyBad = belowFalling(spy);
  const qqqBad = belowFalling(qqq);
  const gate = new Map<string, boolean>();
  let vixBefore: number | undefined;
  for (const b of spy) {
    const day = dayOf(b);
    const a = spyBad.get(day);
    const q = qqqBad.get(day);
    const vixOk = vixBefore !== undefined && vixBefore < RULES.vixMax;
    gate.set(day, a !== undefined && q !== undefined && !(a && q) && vixOk);
    vixBefore = s.vix.get(day) ?? vixBefore;
  }
  return gate;
}

// ---------------------------------------------------------------------------
// The engine definition

const uuid = (n: number) => `b4000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

const own = (id: number, field: 'open' | 'high' | 'low' | 'close') =>
  ({
    kind: 'market',
    id: uuid(id),
    field,
    offset: 0,
    instrumentId: CONTEXT_INSTRUMENT_ID,
    interval: '1d',
    adjustment: 'none',
    session: 'regular',
  }) as const;

const traded = (id: number, field: 'high') =>
  ({
    kind: 'market',
    id: uuid(id),
    field,
    offset: 0,
    instrumentId: CONTEXT_INSTRUMENT_ID,
    interval: '1d',
    adjustment: BACKTEST.adjustment,
    session: 'regular',
  }) as const;

/** How many copies of each stock a draft trades, and the share of capital each copy takes. */
export const copiesOf = (d: Draft) => (d.exit === 'scale' || d.exit === 'scale2R' ? 3 : 1);
const PICK_PCT = 5;

/** The draft as an app definition: S00511's chassis with the Longan entry and exits. */
export function longanDefinition(d: Draft, poolPercent: number = POOL_PERCENT): StrategyDefinition {
  const base = structuredClone(s00511v2) as Record<string, unknown> & typeof s00511v2;
  const scale = d.capital / Number(s00511v2.initialCapital);
  const copies = copiesOf(d);
  const pct = new Decimal(PICK_PCT).div(copies).toDecimalPlaces(10).toString();
  const accountId = s00511v2.entry.orders[0]?.accountId as string;
  const def = {
    ...base,
    initialCapital: String(d.capital),
    trade: {
      ...base.trade,
      ranking: { ...base.trade.ranking, count: { type: 'percent', value: poolPercent } },
    },
    entry: {
      ...base.entry,
      condition: {
        kind: 'group',
        id: uuid(1),
        op: 'and',
        negate: false,
        children: [
          {
            kind: 'comparison',
            id: uuid(2),
            left: own(3, 'open'),
            operator: 'gt',
            right: { kind: 'constant', id: uuid(4), value: '0.5' },
          },
        ],
      },
      orders: [
        {
          id: uuid(10),
          legLabel: 'Buy stop above the signal bar',
          instrumentId: CONTEXT_INSTRUMENT_ID,
          accountId,
          side: 'buy',
          quantity: { type: 'pct_capital', value: pct, rounding: 'down' },
          orderType: 'stop',
          stopPrice: {
            kind: 'calc',
            id: uuid(11),
            op: 'add',
            args: [
              traded(12, 'high'),
              { kind: 'constant', id: uuid(13), value: String(RULES.tick) },
            ],
          },
          timeInForce: 'day',
          timing: { mode: 'immediate' },
        },
      ],
    },
    exit: {
      condition: {
        kind: 'group',
        id: uuid(20),
        op: 'and',
        negate: false,
        children: [
          {
            kind: 'comparison',
            id: uuid(21),
            left: own(22, 'open'),
            operator: 'gte',
            right: { kind: 'constant', id: uuid(23), value: '0' },
          },
        ],
      },
      trigger: base.exit.trigger,
      orders: [
        {
          id: uuid(30),
          legLabel: 'Protective or trailing stop',
          instrumentId: CONTEXT_INSTRUMENT_ID,
          accountId,
          side: 'close',
          quantity: { type: 'pct_capital', value: pct, rounding: 'down' },
          orderType: 'stop',
          stopPrice: own(31, 'close'),
          timeInForce: 'day',
          timing: { mode: 'immediate' },
        },
        {
          id: uuid(32),
          legLabel: 'First target',
          instrumentId: CONTEXT_INSTRUMENT_ID,
          accountId,
          side: 'close',
          quantity: { type: 'pct_capital', value: pct, rounding: 'down' },
          orderType: 'limit',
          limitPrice: own(33, 'high'),
          timeInForce: 'day',
          timing: { mode: 'immediate' },
        },
      ],
      mirrorEntry: false,
      rules: [],
    },
    execution: { ...base.execution, onLegFailure: 'leave_and_alert' },
    risk: {
      maxOrderNotional: String(Number(base.risk.maxOrderNotional) * scale),
      maxStrategyExposure: String(Number(base.risk.maxStrategyExposure) * scale),
      dailyLossLimit: String(Number(base.risk.dailyLossLimit) * scale),
    },
  };
  return parseDefinition(def);
}

// ---------------------------------------------------------------------------
// One draft, one window

export interface CopyRef {
  member: string;
  copy: string;
  /** 'a' takes the first target; '' for a draft of one copy. */
  tag: string;
}

export interface DraftRun {
  result: BacktestResult;
  /** Each member's shadow trades whose entry falls in the window. */
  shadow: Map<string, ShadowTrade[]>;
  bars: Map<string, DayBar[]>;
  copies: Map<string, CopyRef>;
}

const synthetic = (
  bars: readonly Bar[],
  entry: Uint8Array,
  stop: Float64Array,
  target: Float64Array,
) =>
  bars.map((b, i): Bar => ({
    start: b.start,
    end: b.end,
    open: new Decimal(entry[i] as number),
    high: new Decimal(target[i] as number),
    low: new Decimal(0),
    close: new Decimal(stop[i] as number),
    volume: new Decimal(1),
  }));

export function runDraft(
  s: StudyData,
  d: Draft,
  from: string,
  to: string,
  gate: ReadonlyMap<string, boolean>,
  /** The pool's width, % of members by 12-1 month return; the spec's 20 unless a re-run says. */
  poolPercent: number = POOL_PERCENT,
): DraftRun {
  const instruments = new Map<string, InstrumentRef>();
  const memberSpans = new Map<string, MembershipSpan[]>();
  const series = new Map<string, Bar[]>();
  const shadow = new Map<string, ShadowTrade[]>();
  const dayBars = new Map<string, DayBar[]>();
  const copies = new Map<string, CopyRef>();
  const n = copiesOf(d);
  const tags = n === 1 ? [''] : ['a', 'b', 'c'];
  for (const member of s.universe.members) {
    const bars = s.data.series.get(dailyKey(member));
    const ref = s.universe.instruments.get(member);
    if (!bars || bars.length === 0 || !ref) continue;
    const days = toDayBars(bars);
    const sig = stockSignals({
      bars: days,
      ema: emaOfBars(bars, RULES.emaPeriod),
      atr: atrOfBars(bars, RULES.atrPeriod),
      gate: days.map((b) => gate.get(b.day) === true),
      from,
      to,
      entryRule: d.entry,
      exitRule: d.exit,
    });
    dayBars.set(member, days);
    shadow.set(
      member,
      sig.trades.filter((t) => {
        const day = days[t.entryIndex]?.day ?? '';
        return day >= from && day <= to;
      }),
    );
    const noTarget = new Float64Array(bars.length).fill(NO_TARGET);
    for (const tag of tags) {
      const id = tag ? `${member}~${tag}` : member;
      copies.set(id, { member, copy: id, tag });
      instruments.set(id, { ...ref, symbol: tag ? `${ref.symbol}~${tag}` : ref.symbol });
      memberSpans.set(id, s.universe.memberSpans.get(member) ?? []);
      series.set(dailyKey(id), bars);
      const target = tag === 'b' || tag === 'c' ? noTarget : sig.target;
      series.set(dailyKey(id, 'none'), synthetic(bars, sig.entry, sig.stop, target));
    }
  }
  const result = simulate({
    definition: longanDefinition(d, poolPercent),
    instruments,
    inputs: studyInputs(from, to, String(d.capital)),
    data: { ...s.data, series },
    members: [...memberSpans.keys()].sort(),
    memberSpans,
  });
  return { result, shadow, bars: dayBars, copies };
}
