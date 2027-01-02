import type {
  GroupTraceRow,
  TraceFeatureDay,
  TraceFeatures,
  TraceName,
  TraceTrade,
} from '@tm/backtest';
import { LAB_LIBRARY_VERSION, LAB_MARKET } from '@tm/domain';
import type postgres from 'postgres';
import { LAB_GROUP } from './lab';

/**
 * Strategy Tune slice 1b (design v3 §2, N998, ADR 0259): the features join of
 * a traced group run. After a Studio back test of a Selection group ends, the
 * companion joins Pattern Lab's stored daily features (library version
 * LAB_LIBRARY_VERSION: each name's own columns, then its ranks among members)
 * to every name the trace lists (entered, not funded, near misses), by the
 * name's lab instrument id and the day: the decision's close, or the session
 * before it for a check taken before the close. A name the lab has no id or
 * no stored row for says so (`lab: null` or `f: null`).
 *
 * The join reads the companion's own database and adds to the result it sends
 * to Railway, into the owner-only trace pages; nothing is logged or written
 * anywhere else.
 */

export interface FeatureReader {
  /** The stored columns' labels: own, then ranks (market-wide ones are left out). */
  columns(): Promise<{ own: string[]; rank: string[] }>;
  /** Each symbol's lab instrument id on each day; null where the lab has none. */
  labIds(asks: readonly { symbol: string; day: string }[]): Promise<Map<string, string | null>>;
  /** Stored own and rank values for each lab id and day; absent where none is stored. */
  values(
    asks: readonly { lab: string; day: string }[],
  ): Promise<Map<string, { own: (number | null)[]; rank: (number | null)[] | null }>>;
  /** Slice 1c: the VIX level Pattern Lab stored for each day (its market context); absent where none. */
  vix?(days: readonly string[]): Promise<Map<string, number | null>>;
}

const key = (a: string, b: string) => `${a}|${b}`;

const finite = (x: unknown): number | null => {
  if (x === null || x === undefined) return null;
  const v = Number(x);
  return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null;
};

/** The names of one row the join fills. */
function namesOf(row: GroupTraceRow): TraceName[] {
  return [...(row.entered ?? []), ...(row.notFunded ?? []), ...(row.near?.names ?? [])];
}

/**
 * Adds the features to a Studio result's group trace; any other result comes
 * back unchanged. A join that cannot run leaves the trace as it was and says why.
 */
export async function joinTraceFeatures(
  resultText: string,
  reader: FeatureReader,
): Promise<string> {
  if (!resultText.includes('"groupTrace"')) return resultText;
  const result = JSON.parse(resultText) as {
    groupTrace?: GroupTraceRow[];
    traceFeatureDay?: TraceFeatureDay;
    traceFeatures?: TraceFeatures;
    traceTrades?: TraceTrade[];
  };
  const rows = result.groupTrace;
  if (!Array.isArray(rows) || rows.length === 0) return resultText;
  const day: TraceFeatureDay = result.traceFeatureDay === 'previous' ? 'previous' : 'decision';
  const featureDay = (i: number): string | undefined => {
    const at = day === 'previous' ? rows[i - 1] : rows[i];
    return at ? at.time.slice(0, 10) : undefined;
  };
  try {
    const cols = await reader.columns();
    const columns = [...cols.own, ...cols.rank.map((l) => `${l} (rank among members)`)];
    if (columns.length === 0) {
      result.traceFeatures = {
        version: LAB_LIBRARY_VERSION,
        columns: [],
        day,
        joined: 0,
        missing: 0,
        note: 'Pattern Lab has no stored feature list on this computer',
      };
      return JSON.stringify(result);
    }
    const asks = new Map<string, { symbol: string; day: string }>();
    rows.forEach((r, i) => {
      const d = featureDay(i);
      if (d) for (const n of namesOf(r)) asks.set(key(n.symbol, d), { symbol: n.symbol, day: d });
    });
    const labs = await reader.labIds([...asks.values()]);
    const wanted = new Map<string, { lab: string; day: string }>();
    for (const a of asks.values()) {
      const lab = labs.get(key(a.symbol, a.day));
      if (lab) wanted.set(key(lab, a.day), { lab, day: a.day });
    }
    const values = await reader.values([...wanted.values()]);
    let joined = 0;
    let missing = 0;
    rows.forEach((r, i) => {
      const d = featureDay(i);
      for (const n of namesOf(r)) {
        const lab = d ? (labs.get(key(n.symbol, d)) ?? null) : null;
        n.lab = lab;
        const v = lab && d ? values.get(key(lab, d)) : undefined;
        if (!v) {
          n.f = null;
          missing += 1;
          continue;
        }
        n.f = [
          ...cols.own.map((_, c) => finite(v.own[c])),
          ...cols.rank.map((_, c) => finite(v.rank?.[c])),
        ];
        joined += 1;
      }
    });
    result.traceFeatures = { version: LAB_LIBRARY_VERSION, columns, day, joined, missing };
    // Slice 1c: each trade's VIX level on its decision day (the same feature day rule), for
    // the diagnosis by VIX third.
    const trades = result.traceTrades;
    if (Array.isArray(trades) && trades.length > 0 && reader.vix) {
      const rowAt = new Map(rows.map((r, i) => [r.time, i]));
      const dayOf = (t: TraceTrade) => {
        const i = t.decided ? rowAt.get(t.decided) : undefined;
        return i === undefined ? undefined : featureDay(i);
      };
      const days = [...new Set(trades.flatMap((t) => dayOf(t) ?? []))];
      const vix = await reader.vix(days);
      let withVix = 0;
      for (const t of trades) {
        const d = dayOf(t);
        t.vix = d ? finite(vix.get(d)) : null;
        if (t.vix !== null) withVix += 1;
      }
      result.traceFeatures.vix = { trades: trades.length, joined: withVix };
    }
  } catch (error) {
    // The trace still goes; its page says the features could not be joined.
    result.traceFeatures = {
      version: LAB_LIBRARY_VERSION,
      columns: [],
      day,
      joined: 0,
      missing: 0,
      note: `The features could not be joined: ${(error as Error).message}`.slice(0, 300),
    };
  }
  return JSON.stringify(result);
}

const CHUNK = 2_000;

/** The reader over the companion's database (lab.column_manifest, lab.feature, lab.feature_rank). */
export function sqlFeatureReader(sql: postgres.Sql): FeatureReader {
  return {
    async columns() {
      const rows = await sql<{ kind: string; label: string }[]>`
        select kind, label from lab.column_manifest
         where version = ${LAB_LIBRARY_VERSION} order by idx`;
      return {
        own: rows.filter((r) => r.kind === 'own').map((r) => r.label),
        rank: rows.filter((r) => r.kind === 'rank').map((r) => r.label),
      };
    },
    async labIds(asks) {
      const out = new Map<string, string | null>();
      for (let i = 0; i < asks.length; i += CHUNK) {
        const part = asks.slice(i, i + CHUNK);
        // A member's own id on that day first (former members keep theirs), then the ticker's
        // series in the companion, then a context ETF: the order labInstrumentFor uses.
        const rows = await sql<{ symbol: string; day: string; lab: string | null }[]>`
          select x.symbol, x.day::text as day, (
            select y.id from (
              select p.instrument_id::text as id, 0 as pick from lab.pattern_membership p
               where p.group_id = ${LAB_GROUP} and p.symbol = x.symbol and p.instrument_id is not null
                 and p.from_date <= x.day and (p.to_date is null or p.to_date >= x.day)
              union all
              select i.id::text, 1 from companion.instrument i
               where i.symbol = x.symbol and i.asset_class in ('stock', 'etf', 'index')
              union all
              select c.instrument_id::text, 2 from lab.context_symbol c where c.symbol = x.symbol
            ) y order by y.pick limit 1) as lab
            from unnest(${part.map((a) => a.symbol)}::text[], ${part.map((a) => a.day)}::date[])
                 as x(symbol, day)`;
        for (const r of rows) out.set(key(r.symbol, r.day), r.lab);
      }
      return out;
    },
    async vix(days) {
      const at = LAB_MARKET.findIndex((m) => m.symbol === 'VIX' && m.feature === 'level');
      const out = new Map<string, number | null>();
      if (at < 0 || days.length === 0) return out;
      const rows = await sql<{ day: string; v: number | null }[]>`
        select day::text as day, v[${at + 1}] as v from lab.market
         where bar_size = '1d' and version = ${LAB_LIBRARY_VERSION}
           and day = any(${[...days]}::text[]::date[])`;
      for (const r of rows) out.set(r.day, r.v);
      return out;
    },
    async values(asks) {
      const out = new Map<string, { own: (number | null)[]; rank: (number | null)[] | null }>();
      for (let i = 0; i < asks.length; i += CHUNK) {
        const part = asks.slice(i, i + CHUNK);
        const rows = await sql<
          { lab: string; day: string; f: (number | null)[]; r: (number | null)[] | null }[]
        >`
          select f.instrument_id::text as lab, f.day::text as day, f.v as f, r.v as r
            from unnest(${part.map((a) => a.lab)}::uuid[], ${part.map((a) => a.day)}::date[])
                 as x(id, day)
            join lab.feature f on f.instrument_id = x.id and f.bar_size = '1d'
             and f.version = ${LAB_LIBRARY_VERSION} and f.day = x.day
            left join lab.feature_rank r on r.instrument_id = f.instrument_id and r.bar_size = '1d'
             and r.version = f.version and r.day = f.day`;
        for (const r of rows) out.set(key(r.lab, r.day), { own: r.f, rank: r.r });
      }
      return out;
    },
  };
}
