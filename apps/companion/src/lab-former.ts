import { createHash } from 'node:crypto';
import { addDays, regularSession, type Bar, type BarRequest, type BarSeries } from '@tm/domain';
import { LAB_SYMBOL_BARS_MAX } from '@tm/db';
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

/**
 * How a membership period finds its priced id (`p` = companion.membership_period):
 * a member with a hand-kept price source is read by ticker (its former-member id);
 * otherwise the app's listing, else a vetted former member's id. Shared by the
 * `lab.membership` view and the listing checks.
 */
export const PERIOD_JOINS = `LEFT JOIN lab.price_source ps ON ps.symbol = p.symbol
       LEFT JOIN lab.former_member f
         ON (p.instrument_id IS NULL OR ps.symbol IS NOT NULL) AND f.symbol = p.symbol
        AND f.status = 'verified'`;
export const PERIOD_ID = `CASE WHEN ps.symbol IS NOT NULL THEN f.instrument_id
                 ELSE coalesce(p.instrument_id, f.instrument_id) END`;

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
  // Which tickers a stitched member was vetted with (LAB_PRICE_SOURCES): a change vets it again.
  `ALTER TABLE lab.former_member ADD COLUMN IF NOT EXISTS source text`,
  // The hand-kept price sources (LAB_PRICE_SOURCES), copied here each pass for the views.
  `CREATE TABLE IF NOT EXISTS lab.price_source (
     symbol text PRIMARY KEY,
     source text NOT NULL
   )`,
  // Tickers priced for context only, read by ticker like former members (ML feature store v1,
  // ADR 0210): the sector ETFs. No membership, no cut after leaving.
  `CREATE TABLE IF NOT EXISTS lab.context_symbol (
     symbol text PRIMARY KEY,
     instrument_id uuid NOT NULL UNIQUE,
     added_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Members as the lake sees them: a vetted former member gets its own id; a member with a
  // hand-kept price source is read by ticker even where the app links a listing; a period
  // whose listing is another company (lab.listing_check, lab-listing.ts) is unpriced.
  `CREATE OR REPLACE VIEW lab.membership AS
     SELECT p.group_id, p.symbol,
            CASE WHEN l.status = 'rejected' AND l.instrument_id = ${PERIOD_ID} THEN NULL
                 ELSE ${PERIOD_ID} END AS instrument_id,
            p.from_date, p.to_date
       FROM companion.membership_period p
       ${PERIOD_JOINS}
       LEFT JOIN lab.listing_check l
         ON l.group_id = p.group_id AND l.symbol = p.symbol AND l.from_date = p.from_date`,
  // Which list Pattern Lab's discovery, ranks and checks read (N902, lab-members.ts); without a
  // row, the held one.
  `CREATE TABLE IF NOT EXISTS lab.pattern_list (
     one boolean PRIMARY KEY DEFAULT true CHECK (one),
     list text NOT NULL CHECK (list IN ('held', 'corrected')),
     set_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Pattern Lab's members. A period both lists have keeps the id lab.membership gives it; a
  // corrected one is priced under the company the corrected list names.
  `CREATE OR REPLACE VIEW lab.pattern_membership AS
     SELECT m.group_id, m.symbol, m.instrument_id, m.from_date, m.to_date
       FROM lab.membership m
      WHERE NOT EXISTS (SELECT 1 FROM lab.pattern_list WHERE list = 'corrected')
     UNION ALL
     SELECT c.group_id, c.symbol,
            CASE WHEN p.symbol IS NULL THEN c.instrument_id ELSE m.instrument_id END,
            c.from_date, c.to_date
       FROM companion.membership_corrected c
       LEFT JOIN companion.membership_period p
         ON p.group_id = c.group_id AND p.symbol = c.symbol AND p.from_date = c.from_date
        AND p.to_date IS NOT DISTINCT FROM c.to_date
        AND p.instrument_id IS NOT DISTINCT FROM c.instrument_id
       LEFT JOIN lab.membership m
         ON m.group_id = c.group_id AND m.symbol = c.symbol AND m.from_date = c.from_date
      WHERE EXISTS (SELECT 1 FROM lab.pattern_list WHERE list = 'corrected')`,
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

/** One ticker's stretch of a member's prices, and how it joins the next stretch. */
export interface LabPriceSegment {
  ticker: string;
  /** The first day the next segment's ticker is read (absent on the last segment). */
  until?: string;
  /**
   * How this stretch's adjusted prices join the next one's (adjusted bars only; raw
   * bars are left as traded). `continue`: the same shares under a new ticker, so the
   * later stretch's adjustments carry back. `{ dividend }`: also a cash payment per share
   * on the join day. `flat`: a share distribution the feed doesn't adjust: the join day
   * reads flat (that one day's own move is lost).
   */
  join?: 'continue' | 'flat' | { dividend: number };
}

/**
 * Members the feed keeps under other tickers (early 2016 gap, 2026-12-18): the
 * imported file names each by its later ticker, but the feed has the earlier
 * years under the ticker it traded as then, or the app links the ticker to
 * another company. Read by ticker, stretch by stretch, and vetted like former
 * members. Hand-kept: add one only after checking the bars on both sides.
 */
export const LAB_PRICE_SOURCES: readonly {
  symbol: string;
  segments: readonly LabPriceSegment[];
  note: string;
}[] = [
  {
    symbol: 'AABA',
    segments: [{ ticker: 'YHOO', until: '2017-06-19' }, { ticker: 'AABA' }],
    note: 'Yahoo traded as YHOO to 2017-06-16 and as Altaba (AABA) from 2017-06-19',
  },
  {
    symbol: 'ANDV',
    segments: [{ ticker: 'TSO', until: '2017-08-01' }, { ticker: 'ANDV' }],
    note: 'Tesoro traded as TSO to 2017-07-31 and as Andeavor (ANDV) from 2017-08-01',
  },
  {
    symbol: 'BHGE',
    segments: [{ ticker: 'BHI', until: '2017-07-05', join: { dividend: 17.5 } }, { ticker: 'BKR' }],
    note: 'Baker Hughes (BHI, to 2017-07-03) became BHGE with a $17.50 special dividend; the feed keeps BHGE under BKR',
  },
  {
    symbol: 'UAA',
    segments: [{ ticker: 'UA', until: '2016-04-08', join: 'flat' }, { ticker: 'UAA' }],
    note: 'Under Armour class A traded as UA to 2016-04-07 and as UAA after the class C share dividend of 2016-04-08',
  },
  {
    symbol: 'WYND',
    segments: [{ ticker: 'TNL' }],
    note: 'Wyndham Worldwide: the feed keeps its history under TNL (Travel + Leisure)',
  },
  {
    symbol: 'CBS',
    segments: [{ ticker: 'CBS' }],
    note: 'CBS by its own ticker (to 2019-12-04): the app links CBS to another company',
  },
  {
    symbol: 'LB',
    segments: [{ ticker: 'LB' }],
    note: 'L Brands by its own ticker (to 2021-08-02): BBWI bars start only in 2021',
  },
  {
    symbol: 'CDAY',
    segments: [{ ticker: 'CDAY', until: '2024-02-01' }, { ticker: 'DAY' }],
    note: 'Ceridian traded as CDAY to 2024-01-31 and as Dayforce (DAY) from 2024-02-01; the feed keeps DAY only from the rename',
  },
  {
    symbol: 'COG',
    segments: [{ ticker: 'COG', until: '2021-10-04' }, { ticker: 'CTRA' }],
    note: 'Cabot Oil & Gas traded as COG to 2021-10-01 and as Coterra (CTRA) from 2021-10-04, same shares',
  },
];

const sourceKey = (segments: readonly LabPriceSegment[]) => JSON.stringify(segments);

/** Copies the hand-kept price sources into `lab.price_source` (for the views). */
export async function syncPriceSources(sql: postgres.Sql): Promise<void> {
  const rows = LAB_PRICE_SOURCES.map((p) => ({ symbol: p.symbol, source: sourceKey(p.segments) }));
  await sql.begin(async (tx) => {
    await tx`delete from lab.price_source where symbol <> all(${rows.map((r) => r.symbol)}::text[])`;
    for (const r of rows)
      await tx`
        insert into lab.price_source (symbol, source) values (${r.symbol}, ${r.source})
        on conflict (symbol) do update set source = excluded.source`;
  });
}

export interface StitchInput {
  /** Bars as requested (raw or adjusted), per ticker. */
  bars: Record<string, readonly AlpacaBar[]>;
  /** Raw bars per ticker (needed only for adjusted requests). */
  raw: Record<string, readonly AlpacaBar[]>;
  adjusted: boolean;
}

/**
 * One series from a member's stretches: each ticker gives the days before its
 * `until` (and from the previous `until`); earlier stretches are scaled so the
 * adjusted prices join (see LabPriceSegment.join).
 */
export function stitchSegments(
  segments: readonly LabPriceSegment[],
  input: StitchInput,
): AlpacaBar[] {
  const parts: AlpacaBar[][] = segments.map((seg, i) => {
    const from = i > 0 ? segments[i - 1]?.until : undefined;
    return (input.bars[seg.ticker] ?? []).filter((b) => {
      const d = barDay(b.t);
      return (!from || d >= from) && (!seg.until || d < seg.until);
    });
  });
  // Backwards: each later stretch is already on the final scale when its earlier one joins it.
  for (let i = segments.length - 2; i >= 0; i--) {
    const seg = segments[i] as LabPriceSegment;
    const prev = parts[i] as AlpacaBar[];
    const next = parts[i + 1] as AlpacaBar[];
    const b = prev.at(-1);
    const a = next[0];
    let m = 1;
    if (input.adjusted && a && b) {
      const rawOf = (ticker: string, t: string) =>
        input.raw[ticker]?.find((r) => r.t === t)?.c ?? null;
      const ra = rawOf((segments[i + 1] as LabPriceSegment).ticker, a.t);
      const rb = rawOf(seg.ticker, b.t);
      const join = seg.join ?? 'continue';
      if (join === 'flat') m = a.c / b.c;
      else if (ra && rb) {
        m = a.c / ra / (b.c / rb);
        if (typeof join === 'object') m *= (rb - join.dividend) / rb;
      }
    }
    const volumeFactor = input.adjusted && seg.join === 'flat' ? 1 / m : 1;
    parts[i] = prev.map((r) => ({
      ...r,
      o: r.o * m,
      h: r.h * m,
      l: r.l * m,
      c: r.c * m,
      v: r.v * volumeFactor,
    }));
  }
  return parts.flat();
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

/**
 * Asks for bars at most LAB_SYMBOL_BARS_MAX tickers at a time and merges the
 * answers. A batch of members can name more tickers than members, since a
 * price source stitches two tickers (YHOO+AABA, TSO+ANDV, ...).
 */
export function chunkedSymbolBars(symbolBars: LabSymbolBars): LabSymbolBars {
  return async (request) => {
    const merged: Record<string, string> = {};
    for (let i = 0; i < request.symbols.length; i += LAB_SYMBOL_BARS_MAX) {
      const symbols = request.symbols.slice(i, i + LAB_SYMBOL_BARS_MAX);
      Object.assign(merged, await symbolBars({ ...request, symbols }));
    }
    return merged;
  };
}

export interface AlpacaBar {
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
  fetchBars: LabSymbolBars,
  from: string,
  end: string,
  sessions: readonly string[],
  maxBatches = 3,
  /** The groups whose former members are priced (the lake's groups). */
  groups: readonly string[] = ['sp500'],
): Promise<{ vetted: number; remaining: number }> {
  const symbolBars = chunkedSymbolBars(fetchBars);
  await syncPriceSources(sql);
  const spans = await sql<
    { symbol: string; from: string; to: string | null; source: string | null }[]
  >`
    select p.symbol, min(p.from_date)::text as from,
           case when bool_or(p.to_date is null) then null else max(p.to_date)::text end as to,
           max(ps.source) as source
      from companion.membership_period p
      left join lab.price_source ps on ps.symbol = p.symbol
     where p.group_id = any(${groups}::text[]) and (p.instrument_id is null or ps.symbol is not null)
       and (p.to_date is null or p.to_date > ${from})
       and not exists (select 1 from lab.former_member f where f.symbol = p.symbol
                         and f.source is not distinct from ps.source
                         and (f.status = 'verified' or f.rule >= ${FORMER_RULE}))
     group by p.symbol order by p.symbol`;
  let vetted = 0;
  for (let i = 0; i < spans.length && i / BATCH < maxBatches; i += BATCH) {
    const batch = spans.slice(i, i + BATCH);
    const tickers = [...new Set(batch.flatMap((s) => tickersOf(s.symbol)))];
    const bars = await symbolBars({ symbols: tickers, start: from, end, adjustment: 'raw' });
    const parsed = Object.fromEntries(
      tickers.map((t) => [t, JSON.parse(bars[t] ?? '[]') as AlpacaBar[]]),
    );
    for (const s of batch) {
      const rows = rowsFor(s.symbol, parsed, parsed, false);
      const span = { from: s.from < from ? from : s.from, to: s.to };
      const v = vetFormer(
        rows.map((r) => barDay(r.t)),
        span,
        sessions,
      );
      await sql`
        insert into lab.former_member (symbol, instrument_id, status, member_from, member_to,
          first_day, last_day, note, rule, source)
        values (${s.symbol}, ${formerInstrumentId(s.symbol)}::uuid, ${v.status}, ${span.from}::date,
          ${s.to}::date, ${v.first}::date, ${v.last}::date, ${v.note}, ${FORMER_RULE}, ${s.source})
        on conflict (symbol) do update set status = excluded.status,
          member_from = excluded.member_from, member_to = excluded.member_to,
          first_day = excluded.first_day, last_day = excluded.last_day, note = excluded.note,
          rule = excluded.rule, source = excluded.source, checked_at = now()`;
      vetted++;
    }
  }
  return { vetted, remaining: spans.length - vetted };
}

const sourceOf = (symbol: string) => LAB_PRICE_SOURCES.find((p) => p.symbol === symbol);

/** The tickers a member's bars are read from: its price source's, else its own. */
export const tickersOf = (symbol: string): string[] =>
  sourceOf(symbol)?.segments.map((s) => s.ticker) ?? [symbol];

/** A member's bars from the tickers' bars (stitched when it has a price source). */
function rowsFor(
  symbol: string,
  bars: Record<string, readonly AlpacaBar[]>,
  raw: Record<string, readonly AlpacaBar[]>,
  adjusted: boolean,
): AlpacaBar[] {
  const source = sourceOf(symbol);
  if (!source) return [...(bars[symbol] ?? [])];
  return stitchSegments(source.segments, { bars, raw, adjusted });
}

function toSeries(
  rows: readonly AlpacaBar[],
  cutAfter: string | null,
  adjustment: string,
): BarSeries {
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
  fetchBars: LabSymbolBars,
): (requests: readonly BarRequest[]) => Promise<(BarSeries | Error)[]> {
  const symbolBars = chunkedSymbolBars(fetchBars);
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
        const members = part.map(
          (i) => former.get((requests[i] as BarRequest).instrumentId)?.symbol ?? '',
        );
        const symbols = [...new Set(members.flatMap(tickersOf))];
        const stitched = members.some((m) => sourceOf(m));
        try {
          const answer = await symbolBars({ symbols, start, end, adjustment });
          const parse = (a: Record<string, string>) =>
            Object.fromEntries(symbols.map((t) => [t, JSON.parse(a[t] ?? '[]') as AlpacaBar[]]));
          const bars = parse(answer);
          const raw =
            stitched && adjustment === 'all'
              ? parse(await symbolBars({ symbols, start, end, adjustment: 'raw' }))
              : bars;
          for (const i of part) {
            const f = former.get((requests[i] as BarRequest).instrumentId);
            const cut = f?.member_to ? addDays(f.member_to, FORMER_TAIL_DAYS) : null;
            const rows = rowsFor(f?.symbol ?? '', bars, raw, adjustment === 'all');
            out[i] = toSeries(rows, cut, adjustment);
          }
        } catch (error) {
          for (const i of part) out[i] = error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    return out;
  };
}
