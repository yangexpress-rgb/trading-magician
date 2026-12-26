import { createHash } from 'node:crypto';
import type { BacktestResult } from '@tm/backtest';
import { nyDate } from '@tm/domain';

/** What two runs of one strategy differ in, trade by trade (N880). */

export interface Trade {
  /** The day the engine decided to buy, and the company's ticker in the list on that day. */
  decided: string;
  ticker: string;
  status: string;
  entry: string;
  entryPrice: string;
  quantity: string;
  exit: string;
  exitPrice: string;
  exitReason: string;
  net: string;
}

export function tradesOf(
  r: BacktestResult,
  ticker: (instrumentId: string, day: string) => string,
): Trade[] {
  const picks = new Map((r.cycles ?? []).map((c) => [c.cycle, c.pick]));
  return r.trades.map((t) => {
    const pick = picks.get(t.cycle);
    const buy = t.legs.find((l) => l.phase === 'entry');
    const sell = t.legs.find((l) => l.phase !== 'entry');
    const id = buy?.instrumentId ?? t.legs[0]?.instrumentId ?? '';
    const entry = t.entryTime ? nyDate(t.entryTime) : '';
    const decided = pick ? nyDate(pick.time) : entry;
    return {
      decided,
      ticker: ticker(id, decided),
      status: t.status,
      entry,
      entryPrice: buy?.averagePrice ?? '',
      quantity: buy?.quantity ?? '',
      exit: t.exitTime ? nyDate(t.exitTime) : '',
      exitPrice: sell?.averagePrice ?? '',
      exitReason: t.exitReason ?? '',
      net: t.netPnl,
    };
  });
}

export interface TradeChange {
  change: 'disappears' | 'appears' | 'changes';
  before: Trade | null;
  after: Trade | null;
}

const FIELDS = [
  'status',
  'entry',
  'entryPrice',
  'quantity',
  'exit',
  'exitPrice',
  'exitReason',
  'net',
] as const;

/** Trades matched by the day they were decided on and the ticker the index's list has for it. */
export function changesOf(before: readonly Trade[], after: readonly Trade[]): TradeChange[] {
  const key = (t: Trade) => `${t.decided}|${t.ticker}`;
  const left = new Map<string, Trade[]>();
  for (const t of after) left.set(key(t), [...(left.get(key(t)) ?? []), t]);
  const out: TradeChange[] = [];
  for (const b of before) {
    const a = left.get(key(b))?.shift();
    if (!a) out.push({ change: 'disappears', before: b, after: null });
    else if (FIELDS.some((f) => a[f] !== b[f]))
      out.push({ change: 'changes', before: b, after: a });
  }
  for (const list of left.values())
    for (const a of list) out.push({ change: 'appears', before: null, after: a });
  const at = (c: TradeChange) => key((c.before ?? c.after) as Trade);
  return out.sort((x, y) => (at(x) < at(y) ? -1 : at(x) > at(y) ? 1 : 0));
}

const HEADING = `run,change,decided,ticker,${FIELDS.map((f) => `${f}_before`).join(',')},${FIELDS.map((f) => `${f}_after`).join(',')}`;

export const changesCsv = (runs: readonly { name: string; changes: readonly TradeChange[] }[]) =>
  `${[
    HEADING,
    ...runs.flatMap(({ name, changes }) =>
      changes.map((c) => {
        const t = (c.before ?? c.after) as Trade;
        const side = (x: Trade | null) => FIELDS.map((f) => x?.[f] ?? '');
        return [name, c.change, t.decided, t.ticker, ...side(c.before), ...side(c.after)].join(',');
      }),
    ),
  ].join('\n')}\n`;

/** A value as Postgres writes it as jsonb text: keys by length, then by bytes. */
export function jsonbText(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jsonbText).join(', ')}]`;
  if (v && typeof v === 'object') {
    const entries = Object.entries(v).sort(([a], [b]) => {
      const [x, y] = [Buffer.from(a), Buffer.from(b)];
      return x.length - y.length || Buffer.compare(x, y);
    });
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}: ${jsonbText(x)}`).join(', ')}}`;
  }
  return JSON.stringify(v);
}

/** The first 8 characters of a part of a result's md5, as the app's database gives it. */
export const partHash = (v: unknown) =>
  createHash('md5')
    .update(jsonbText(JSON.parse(JSON.stringify(v))))
    .digest('hex')
    .slice(0, 8);
