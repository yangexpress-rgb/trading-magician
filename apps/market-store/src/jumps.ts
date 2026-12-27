import type { Sql } from './db';

/**
 * One-day jumps in Alpaca's adjusted daily bars that no holder had (N903): `compare --jumps`. Back
 * tests read those bars as served, so such a jump is a gain or a loss in them. Alcoa's bars of
 * October 2016 are served at three times the price, and fall by 75% on 2016-11-01.
 *
 * It reads the bars as kept, asks nobody and writes nothing. It cannot tell every false jump from a
 * real one: a stock can halve overnight. So each jump has the reason it is listed for.
 */

/** From one close to the next open, as a factor either way. */
export const JUMP = 1.25;
/** A jump with nothing against it is counted from here on only: real ones are common below. */
export const PLAIN_JUMP = 1.6;
/** The adjusted price over the raw one changed by more than this: the adjusting changed that day. */
const STEP = 1.02;

export type JumpKind =
  /** The adjusting changed that day and made the gap wider than the raw prices have it. */
  | 'adjusting'
  /** A split, spin-off, stock dividend or merger is dated there, and the adjusting did not change. */
  | 'event'
  /** Neither: a real move, or an event nobody lists. */
  | 'plain';

export interface Jump {
  symbol: string;
  before: string;
  day: string;
  /** Next open over the close before, adjusted and raw. */
  adjusted: number;
  raw: number;
  /** The adjusted-to-raw multiplier that day over the one before. */
  step: number;
  events: string[];
  /** The index lists it was in on the day before: back tests of a group hold those members. */
  groups: string[];
  kind: JumpKind;
  /** The stock's days before the jump, all of them on its other side. */
  daysBefore: number;
}

const apart = (ratio: number) => Math.abs(Math.log(ratio));

/** Why a gap is listed, or null when it is not (pure). */
export function jumpKind(j: {
  adjusted: number;
  raw: number;
  step: number;
  events: readonly string[];
}): JumpKind | null {
  if (apart(j.adjusted) < Math.log(JUMP)) return null;
  if (apart(j.step) > Math.log(STEP)) return apart(j.adjusted) > apart(j.raw) ? 'adjusting' : null;
  if (j.events.length) return 'event';
  return apart(j.adjusted) >= Math.log(PLAIN_JUMP) ? 'plain' : null;
}

const EVENTS = [
  'forward_split',
  'reverse_split',
  'unit_split',
  'stock_dividend',
  'spin_off',
  'stock_merger',
  'stock_and_cash_merger',
];

export async function jumps(
  sql: Sql,
  input: { from: string; to: string; symbols?: readonly string[] | undefined },
): Promise<Jump[]> {
  const named = await sql<{ id: string; symbol: string }[]>`
    SELECT instrument_id AS id, symbol FROM store.instrument
     ${input.symbols ? sql`WHERE symbol IN ${sql([...input.symbols])}` : sql``}`;
  const missing = (input.symbols ?? []).filter((s) => !named.some((n) => n.symbol === s));
  if (missing.length) throw new Error(`Not in the store: ${missing.join(', ')}`);
  const only = input.symbols ? sql`AND a.instrument_id IN ${sql(named.map((n) => n.id))}` : sql``;
  const rows = await sql<
    {
      symbol: string;
      before: string;
      day: string;
      adjusted: number;
      raw: number;
      step: number;
      events: string[];
      groups: string[];
      n: number;
    }[]
  >`
    WITH d AS (
      SELECT a.instrument_id, a.day, a.o AS ao, r.o AS ro, a.c / r.c AS m,
             lag(a.day) OVER w AS before, lag(a.c) OVER w AS ac, lag(r.c) OVER w AS rc,
             lag(a.c / r.c) OVER w AS pm, row_number() OVER w AS n
        FROM store.bar_1d_adj a
        JOIN store.bar_1d_raw r ON r.instrument_id = a.instrument_id AND r.day = a.day
       WHERE a.adjustment = 'all' AND a.o > 0 AND a.c > 0 AND r.o > 0 AND r.c > 0 ${only}
      WINDOW w AS (PARTITION BY a.instrument_id ORDER BY a.day)
    )
    SELECT i.symbol, d.before::text AS before, d.day::text AS day,
           (d.ao / d.ac)::float8 AS adjusted, (d.ro / d.rc)::float8 AS raw, (d.m / d.pm)::float8 AS step,
           (d.n - 1)::int AS n,
           ARRAY(SELECT DISTINCT x.kind || ' ' || x.ex_date FROM store.corporate_action x
                  WHERE x.instrument_id = d.instrument_id AND x.kind IN ${sql(EVENTS)}
                    AND x.ex_date > d.before AND x.ex_date <= d.day ORDER BY 1) AS events,
           ARRAY(SELECT DISTINCT p.group_id FROM store.membership_period p
                  WHERE p.symbol = i.symbol AND p.from_date <= d.before
                    AND (p.to_date IS NULL OR p.to_date > d.before) ORDER BY 1) AS groups
      FROM d JOIN store.instrument i USING (instrument_id)
     WHERE d.before IS NOT NULL AND d.day >= ${input.from} AND d.day <= ${input.to}
       AND abs(ln(d.ao / d.ac)) >= ln(${JUMP}::numeric)
     ORDER BY i.symbol, d.day`;
  return rows.flatMap((r) => {
    const kind = jumpKind(r);
    if (!kind) return [];
    const { n, ...jump } = r;
    return [{ ...jump, kind, daysBefore: n }];
  });
}

const move = (ratio: number) => `${ratio >= 1 ? '+' : ''}${((ratio - 1) * 100).toFixed(1)}%`;

export function jumpsText(list: readonly Jump[], from: string, to: string): string[] {
  const line = (j: Jump) =>
    `  ${j.symbol} ${j.day}: ${move(j.adjusted)} adjusted, ${move(j.raw)} raw, ` +
    `${j.daysBefore} days before it${j.events.length ? `, ${j.events.join(', ')}` : ''}` +
    (j.groups.length ? `, member of ${j.groups.join(', ')}` : '');
  const of = (kind: JumpKind) => list.filter((j) => j.kind === kind);
  const [adjusting, event, plain] = [of('adjusting'), of('event'), of('plain')];
  return [
    `Jumps from a close to the next open in the adjusted daily bars, ${from} to ${to}.`,
    `Made or widened by the adjusting, over ${move(JUMP)}: ${adjusting.length}`,
    ...adjusting.map(line),
    `On the day of a split, spin-off or merger the adjusting passes over: ${event.length}`,
    ...event.map(line),
    `Others, over ${move(PLAIN_JUMP)} (real moves, or events nobody lists): ${plain.length}`,
    `Of these, for index members:`,
    ...plain.filter((j) => j.groups.length).map(line),
  ];
}

export function jumpsCsv(list: readonly Jump[]): string {
  return [
    'symbol,kind,day_before,day,adjusted_ratio,raw_ratio,step,days_before,events,groups',
    ...list.map((j) =>
      [
        j.symbol,
        j.kind,
        j.before,
        j.day,
        j.adjusted.toFixed(6),
        j.raw.toFixed(6),
        j.step.toFixed(6),
        j.daysBefore,
        j.events.join(' | '),
        j.groups.join(' '),
      ].join(','),
    ),
    '',
  ].join('\n');
}
