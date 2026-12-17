import { createHash } from 'node:crypto';
import { addDays, regularSession, type Bar, type BarRequest, type BarSeries } from '@tm/domain';
import Decimal from 'decimal.js';
import type postgres from 'postgres';

/**
 * Former S&P 500 members the app has no listing for (O315, N749): their
 * Alpaca daily bars are read by ticker (fetch `lab_symbol_bars`) and kept in
 * the lake like any other stock, so the bias from unpriced names shrinks and
 * Alpaca is asked only for new days.
 *
 * A ticker is used only where it is safe to say the bars are the member's:
 * the bars must cover its time in the index with no hole longer than ten
 * sessions (also at the end: trading often stops a few days before the index
 * drops a name), and they are cut 100 days after it left (tickers are often reused
 * later by another company). A ticker that fails stays out, with the reason.
 */

export const LAB_FORMER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.former_member (
     symbol text PRIMARY KEY,
     instrument_id uuid NOT NULL UNIQUE,
     status text NOT NULL,
     member_from date,
     member_to date,
     first_day date,
     last_day date,
     note text,
     checked_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Which vetting rule judged the row: a rejection under an older rule is checked again.
  `ALTER TABLE lab.former_member ADD COLUMN IF NOT EXISTS rule integer NOT NULL DEFAULT 1`,
  // Tickers priced for context only, read by ticker like former members (ML feature store v1,
  // ADR 0210): the sector ETFs. No membership, no cut after leaving.
  `CREATE TABLE IF NOT EXISTS lab.context_symbol (
     symbol text PRIMARY KEY,
     instrument_id uuid NOT NULL UNIQUE,
     added_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Members as the lake sees them: a vetted former member gets its own id; a period whose
  // listing is another company (lab.listing_check, lab-listing.ts) is unpriced.
  `CREATE OR REPLACE VIEW lab.membership AS
     SELECT p.group_id, p.symbol,
            CASE WHEN l.status = 'rejected' THEN NULL
                 ELSE coalesce(p.instrument_id, f.instrument_id) END AS instrument_id,
            p.from_date, p.to_date
       FROM companion.membership_period p
       LEFT JOIN lab.former_member f
         ON p.instrument_id IS NULL AND f.symbol = p.symbol AND f.status = 'verified'
       LEFT JOIN lab.listing_check l
         ON l.group_id = p.group_id AND l.symbol = p.symbol AND l.from_date = p.from_date`,
];

/** Registers the context tickers (idempotent); returns their ids. */
export async function ensureContextSymbols(
  sql: postgres.Sql,
  symbols: readonly string[],
): Promise<string[]> {
  for (const symbol of symbols)
    await sql`
      insert into lab.context_symbol (symbol, instrument_id)
      values (${symbol}, ${contextInstrumentId(symbol)}::uuid) on conflict (symbol) do nothing`;
  return symbols.map(contextInstrumentId);
}

/** A stable id for a context ticker, apart from former members' ids. */
export function contextInstrumentId(symbol: string): string {
  return formerInstrumentId(`context:${symbol}`);
}

/** How long after leaving the index a former member's bars are kept (labels need the days after). */
export const FORMER_TAIL_DAYS = 100;
const MAX_HOLE_SESSIONS = 10;
/**
 * How many sessions before its recorded exit a former member's trading may end. The
 * listing has no later bars (it was delisted), so the index file's exit is late; the
 * sessions after the last bar stay unpriced and count in the O315 bound.
 */
export const MAX_TAIL_SESSIONS = 60;
/**
 * Vetting rule version. 2: bars may stop up to ten sessions before the
 * member left (trading often ends a few days before the index drops a name:
 * a takeover closing, a failed bank). 3: up to 60 sessions (WBD's trading ended
 * 2026-10-05, the Nasdaq-100 file drops it 2026-12-16).
 */
export const FORMER_RULE = 3;
const BATCH = 10;

export type LabSymbolBars = (request: {
  symbols: string[];
  start: string;
  end: string;
  adjustment: 'raw' | 'all';
}) => Promise<Record<string, string>>;

interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** A stable id for a ticker the app doesn't list (never collides with the app's ids). */
export function formerInstrumentId(symbol: string): string {
  const h = createHash('sha1').update(`tm-lab-former:${symbol}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const barDay = (t: string) => t.slice(0, 10);

export interface FormerVerdict {
  status: 'verified' | 'rejected';
  note: string;
  first: string | null;
  last: string | null;
}

/** Whether a ticker's bars cover the member's time in the index without holes. */
export function vetFormer(
  days: readonly string[],
  span: { from: string; to: string | null },
  sessions: readonly string[],
): FormerVerdict {
  const first = days[0] ?? null;
  const last = days.at(-1) ?? null;
  if (!first || !last) return { status: 'rejected', note: 'no bars', first, last };
  const end = span.to ?? sessions.at(-1) ?? last;
  const inSpan = sessions.filter((d) => d >= span.from && d < end);
  const have = new Set(days);
  if (first > (inSpan[0] ?? span.from))
    return {
      status: 'rejected',
      note: `bars start ${first}, after joining ${span.from}`,
      first,
      last,
    };
  const tail = inSpan.filter((d) => d > last).length;
  if (tail > MAX_TAIL_SESSIONS)
    return {
      status: 'rejected',
      note: `bars stop ${last}, ${tail} sessions before leaving ${end}`,
      first,
      last,
    };
  let hole = 0;
  for (const d of inSpan) {
    if (d > last) break;
    hole = have.has(d) ? 0 : hole + 1;
    if (hole > MAX_HOLE_SESSIONS)
      return {
        status: 'rejected',
        note: `more than ${MAX_HOLE_SESSIONS} sessions missing near ${d}`,
        first,
        last,
      };
  }
  const note =
    tail > 0
      ? `covers ${span.from} to ${last} (trading stopped ${tail} sessions before leaving ${end})`
      : `covers ${span.from} to ${end}`;
  return { status: 'verified', note, first, last };
}

/**
 * Vets former members not yet checked, a few batches a pass. Members whose
 * time in the index is all before the lake starts are skipped by the caller.
 */
export async function vetFormerMembers(
  sql: postgres.Sql,
  symbolBars: LabSymbolBars,
  from: string,
  end: string,
  sessions: readonly string[],
  maxBatches = 3,
  /** The groups whose former members are priced (the lake's groups). */
  groups: readonly string[] = ['sp500'],
): Promise<{ vetted: number; remaining: number }> {
  const spans = await sql<{ symbol: string; from: string; to: string | null }[]>`
    select p.symbol, min(p.from_date)::text as from,
           case when bool_or(p.to_date is null) then null else max(p.to_date)::text end as to
      from companion.membership_period p
     where p.group_id = any(${groups}::text[]) and p.instrument_id is null
       and (p.to_date is null or p.to_date > ${from})
       and not exists (select 1 from lab.former_member f where f.symbol = p.symbol
                         and (f.status = 'verified' or f.rule >= ${FORMER_RULE}))
     group by p.symbol order by p.symbol`;
  let vetted = 0;
  for (let i = 0; i < spans.length && i / BATCH < maxBatches; i += BATCH) {
    const batch = spans.slice(i, i + BATCH);
    const bars = await symbolBars({
      symbols: batch.map((s) => s.symbol),
      start: from,
      end,
      adjustment: 'raw',
    });
    for (const s of batch) {
      const rows = JSON.parse(bars[s.symbol] ?? '[]') as AlpacaBar[];
      const span = { from: s.from < from ? from : s.from, to: s.to };
      const v = vetFormer(
        rows.map((r) => barDay(r.t)),
        span,
        sessions,
      );
      await sql`
        insert into lab.former_member (symbol, instrument_id, status, member_from, member_to,
          first_day, last_day, note, rule)
        values (${s.symbol}, ${formerInstrumentId(s.symbol)}::uuid, ${v.status}, ${span.from}::date,
          ${s.to}::date, ${v.first}::date, ${v.last}::date, ${v.note}, ${FORMER_RULE})
        on conflict (symbol) do update set status = excluded.status,
          member_from = excluded.member_from, member_to = excluded.member_to,
          first_day = excluded.first_day, last_day = excluded.last_day, note = excluded.note,
          rule = excluded.rule, checked_at = now()`;
      vetted++;
    }
  }
  return { vetted, remaining: spans.length - vetted };
}

function toSeries(json: string, cutAfter: string | null, adjustment: string): BarSeries {
  const rows = JSON.parse(json) as AlpacaBar[];
  const bars: Bar[] = [];
  for (const r of rows) {
    const day = barDay(r.t);
    if (cutAfter && day > cutAfter) break;
    const session = regularSession(day);
    if (!session) continue;
    bars.push({
      start: session.open,
      end: session.close,
      open: new Decimal(r.o),
      high: new Decimal(r.h),
      low: new Decimal(r.l),
      close: new Decimal(r.c),
      volume: new Decimal(r.v),
    });
  }
  return { bars, dataVersion: `alpaca-symbol:${adjustment}`, warnings: [] };
}

/**
 * Bars for the lake: requests for vetted former members go by ticker, cut
 * after they left; every other request goes to the app's bars as before.
 */
export function withFormerMembers(
  sql: postgres.Sql,
  inner: (requests: readonly BarRequest[]) => Promise<(BarSeries | Error)[]>,
  symbolBars: LabSymbolBars,
): (requests: readonly BarRequest[]) => Promise<(BarSeries | Error)[]> {
  return async (requests) => {
    const former = new Map(
      (
        await sql<{ instrument_id: string; symbol: string; member_to: string | null }[]>`
          select instrument_id::text, symbol, member_to::text from lab.former_member
           where status = 'verified'
          union all
          select instrument_id::text, symbol, null from lab.context_symbol`
      ).map((r) => [r.instrument_id, r]),
    );
    const out: (BarSeries | Error)[] = new Array(requests.length);
    const app: number[] = [];
    const groups = new Map<string, number[]>();
    for (const [i, r] of requests.entries()) {
      if (!former.has(r.instrumentId)) {
        app.push(i);
        continue;
      }
      const key = `${r.from}|${r.to}|${r.adjustment === 'none' ? 'raw' : 'all'}`;
      groups.set(key, [...(groups.get(key) ?? []), i]);
    }
    if (app.length) {
      const answers = await inner(app.map((i) => requests[i] as BarRequest));
      for (const [k, i] of app.entries()) out[i] = answers[k] ?? new Error('no answer');
    }
    for (const [key, idx] of groups) {
      const [start, end, adjustment] = key.split('|') as [string, string, 'raw' | 'all'];
      for (let j = 0; j < idx.length; j += BATCH) {
        const part = idx.slice(j, j + BATCH);
        const symbols = part.map(
          (i) => former.get((requests[i] as BarRequest).instrumentId)?.symbol ?? '',
        );
        try {
          const answer = await symbolBars({ symbols, start, end, adjustment });
          for (const i of part) {
            const f = former.get((requests[i] as BarRequest).instrumentId);
            const cut = f?.member_to ? addDays(f.member_to, FORMER_TAIL_DAYS) : null;
            out[i] = toSeries(answer[f?.symbol ?? ''] ?? '[]', cut, adjustment);
          }
        } catch (error) {
          for (const i of part) out[i] = error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    return out;
  };
}
