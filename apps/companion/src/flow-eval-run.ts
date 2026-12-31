import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import {
  addDays,
  nextTradingDay,
  nyDate,
  regularSession,
  type Bar,
  type BarRequest,
} from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { breakoutEvents, FLOW_WINDOW, withCooldown } from './flow';
import {
  confirmed,
  DEFINITIONS,
  evaluate,
  type DaySeries,
  type EvalEvent,
  type EvalInput,
  type MemberPeriod,
  type StoredFactors,
} from './flow-eval';

/**
 * Flow signals P2 on the companion (N562): gathers the evaluation's inputs —
 * point-in-time S&P 500 membership and the stored factors from the local
 * store, daily bars (Alpaca IEX, split and dividend adjusted, regular
 * session: the snapshot job's settings) and the earnings calendar through
 * the cloud — runs `evaluate`, and ties the event counts out against a
 * recount from the stored rows alone (check 9). Read only: nothing is stored.
 */

const BARS_FROM = '2019-10-01';
const BATCH = 25;

const barDate = (b: Bar) => nyDate(new Date(Date.parse(b.end) - 1));

interface Cached {
  dates: string[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

export function toSeries(bars: readonly Bar[]): Cached {
  const out: Cached = { dates: [], open: [], high: [], low: [], close: [], volume: [] };
  for (const b of bars) {
    out.dates.push(barDate(b));
    out.open.push(b.open.toNumber());
    out.high.push(b.high.toNumber());
    out.low.push(b.low.toNumber());
    out.close.push(b.close.toNumber());
    out.volume.push(b.volume.toNumber());
  }
  return out;
}

/** The first regular session that trades on a release: after the close (or on a closed day) moves on. */
export function reactionDate(announcedDate: string, announcedAt: string): string {
  const s = regularSession(announcedDate);
  if (s && Date.parse(announcedAt) < Date.parse(s.close)) return announcedDate;
  return nextTradingDay(announcedDate);
}

export async function runFlowEvaluation(options: {
  sql: postgres.Sql;
  cloud: CloudData;
  cacheFile: string;
  today: string;
  log: (line: string) => void;
}) {
  const { sql, cloud, log } = options;
  const window = FLOW_WINDOW;

  log('membership');
  const memberRows = await sql<
    { instrument_id: string | null; symbol: string; from_date: string; to_date: string | null }[]
  >`
    select instrument_id::text, symbol, from_date::text, to_date::text
    from companion.membership_period
    where group_id = 'sp500' and from_date <= ${window.to}
      and (to_date is null or to_date > ${window.from})`;
  const members: MemberPeriod[] = memberRows
    .filter((m) => m.instrument_id)
    .map((m) => ({ instrumentId: m.instrument_id as string, from: m.from_date, to: m.to_date }));
  const unmapped = memberRows.filter((m) => !m.instrument_id).map((m) => m.symbol);
  const ids = [...new Set(members.map((m) => m.instrumentId))].sort();
  const instruments = new Map(
    (
      await sql<{ id: string; symbol: string; asset_class: string }[]>`
        select id::text, symbol, asset_class from companion.instrument where id::text = any(${ids})`
    ).map((r) => [r.id, r]),
  );
  const [spyRow] = await sql<{ id: string; symbol: string; asset_class: string }[]>`
    select id::text, symbol, asset_class from companion.instrument where symbol = 'SPY' limit 1`;
  if (!spyRow) throw new Error('SPY is not among the companion instruments');

  log(`stored factors for ${ids.length} instruments`);
  const factors = new Map<string, Map<string, StoredFactors>>();
  const factorRows = await sql<
    { id: string; as_of: string; abnormal: number | null; close: number | null }[]
  >`
    select instrument_id::text as id, as_of::text,
           ("values"->>'abnormal_volume')::float8 as abnormal,
           ("values"->>'close_location')::float8 as close
    from factor_snapshot
    where as_of between ${window.from} and ${window.to} and instrument_id::text = any(${ids})`;
  for (const r of factorRows) {
    const m = factors.get(r.id) ?? new Map<string, StoredFactors>();
    m.set(r.as_of, { abnormal: r.abnormal, close: r.close });
    factors.set(r.id, m);
  }

  // Bars, cached between runs so a retry doesn't ask again.
  const cache: Record<string, Cached | { error: string }> = existsSync(options.cacheFile)
    ? (JSON.parse(await readFile(options.cacheFile, 'utf8')) as Record<string, Cached>)
    : {};
  const wanted = [...ids, spyRow.id].filter((id) => !cache[id] || 'error' in (cache[id] as object));
  log(`bars: ${wanted.length} to fetch, ${Object.keys(cache).length} cached`);
  for (let i = 0; i < wanted.length; i += BATCH) {
    const batch = wanted.slice(i, i + BATCH);
    const requests: BarRequest[] = batch.map((id) => {
      const inst = id === spyRow.id ? spyRow : instruments.get(id);
      return {
        instrumentId: id,
        symbol: inst?.symbol ?? id,
        assetClass: inst?.asset_class ?? 'stock',
        interval: '1d',
        from: BARS_FROM,
        to: options.today,
        adjustment: 'split_and_dividend',
        session: 'regular',
      };
    });
    const answers = await cloud.bars(requests);
    batch.forEach((id, k) => {
      const a = answers[k];
      cache[id] =
        !a || a instanceof Error
          ? { error: a?.message.slice(0, 200) ?? 'no answer' }
          : toSeries(a.bars);
    });
    await writeFile(options.cacheFile, JSON.stringify(cache));
    log(`bars ${Math.min(i + BATCH, wanted.length)}/${wanted.length}`);
  }
  const series = new Map<string, DaySeries>();
  const barErrors: { symbol: string; error: string }[] = [];
  for (const id of ids) {
    const c = cache[id];
    if (!c || 'error' in c) {
      barErrors.push({
        symbol: instruments.get(id)?.symbol ?? id,
        error: c && 'error' in c ? c.error : 'missing',
      });
      continue;
    }
    series.set(id, c);
  }
  const spyCached = cache[spyRow.id];
  if (!spyCached || 'error' in spyCached) throw new Error('No SPY bars');

  log('earnings calendar');
  const earningsDays = new Map<string, Set<string>>();
  const reactionDays = new Map<string, Set<string>>();
  const events = await cloud.events(new Map(ids.map((id) => [id, new Set(['earnings.sue_ts'])])));
  let releases = 0;
  for (const [id, list] of events.earnings) {
    const e = new Set<string>();
    const r = new Set<string>();
    for (const x of list) {
      if (x.announcedDate < addDays(window.from, -10) || x.announcedDate > window.to) continue;
      releases++;
      e.add(x.announcedDate);
      r.add(reactionDate(x.announcedDate, x.announcedAt));
    }
    earningsDays.set(id, e);
    reactionDays.set(id, r);
  }

  const input: EvalInput = {
    series,
    spy: spyCached,
    members,
    factors,
    earningsDays,
    reactionDays,
    window,
  };
  log('evaluate');
  const result = evaluate(input);

  log('tie-out against the stored rows');
  const stored = withCooldown(await breakoutEvents(sql));
  const tieOut = tie(result.events, stored, instruments);

  const withEarnings = new Set(
    result.events
      .filter((e) => (earningsDays.get(e.instrumentId)?.size ?? 0) > 0)
      .map((e) => e.instrumentId),
  );

  log('NVDA 2026-11-20 bar');
  const nvda = await nvdaRevision(sql, cloud);

  return {
    madeAt: new Date().toISOString(),
    window,
    universe: {
      memberPeriods: memberRows.length,
      unmappedSymbols: unmapped,
      instruments: ids.length,
      withBars: series.size,
      barErrors,
    },
    earnings: {
      releasesInWindow: releases,
      eventInstruments: result.counts.instruments,
      eventInstrumentsWithReleases: withEarnings.size,
      earningsDayEvents: result.events.filter((e) => e.earningsDay).length,
      reactionDayEvents: result.events.filter((e) => e.reactionDay).length,
    },
    counts: result.counts,
    qualifiedByDefinition: DEFINITIONS.map((d) => ({
      id: d.id,
      qualified: result.events.filter((e) => confirmed(e, d)).length,
    })),
    definitions: result.definitions,
    tieOut,
    nvda,
    events: result.events,
  };
}

function tie(
  fromBars: readonly EvalEvent[],
  fromStore: readonly {
    instrumentId: string;
    asOf: string;
    abnormal: number | null;
    close: number | null;
  }[],
  instruments: ReadonlyMap<string, { symbol: string }>,
) {
  const key = (id: string, d: string) => `${id}|${d}`;
  const a = new Set(fromBars.map((e) => key(e.instrumentId, e.date)));
  const b = new Set(fromStore.map((e) => key(e.instrumentId, e.asOf)));
  const onlyBars = [...a].filter((k) => !b.has(k));
  const onlyStore = [...b].filter((k) => !a.has(k));
  const name = (k: string) => {
    const [id, d] = k.split('|') as [string, string];
    return `${instruments.get(id)?.symbol ?? id} ${d}`;
  };
  const primary = DEFINITIONS[0] as (typeof DEFINITIONS)[number];
  return {
    barsEvents: a.size,
    storeEvents: b.size,
    both: [...a].filter((k) => b.has(k)).length,
    onlyBars: onlyBars.length,
    onlyStore: onlyStore.length,
    onlyBarsSample: onlyBars.slice(0, 15).map(name),
    onlyStoreSample: onlyStore.slice(0, 15).map(name),
    barsConfirmed: fromBars.filter((e) => confirmed(e, primary)).length,
    storeConfirmed: fromStore.filter((e) => confirmed(e, primary)).length,
  };
}

/** P2 addition (3): NVDA's stored ratios around 2026-11-20 against the bar the feed gives now. */
async function nvdaRevision(sql: postgres.Sql, cloud: CloudData) {
  const [inst] = await sql<{ id: string; symbol: string; asset_class: string }[]>`
    select id::text, symbol, asset_class from companion.instrument where symbol = 'NVDA' and asset_class = 'stock'`;
  if (!inst) return null;
  const rows = await sql<
    {
      as_of: string;
      close_ret: number;
      high_rel: number;
      low_rel: number;
      close_location: number | null;
      created_at: Date | string;
    }[]
  >`
    select as_of::text, close_ret, high_rel, low_rel,
           ("values"->>'close_location')::float8 as close_location, created_at
    from factor_snapshot
    where instrument_id = ${inst.id} and as_of between '2026-11-17' and '2026-11-24'
    order by as_of`;
  const [series] = await cloud.bars([
    {
      instrumentId: inst.id,
      symbol: inst.symbol,
      assetClass: inst.asset_class,
      interval: '1d',
      from: '2026-11-10',
      to: '2026-11-25',
      adjustment: 'split_and_dividend',
      session: 'regular',
    },
  ]);
  if (!series || series instanceof Error) return { rows, error: series?.message ?? 'no bars' };
  const s = toSeries(series.bars);
  return rows.map((r) => {
    const i = s.dates.indexOf(r.as_of);
    const p = s.close[i - 1] as number;
    const now =
      i > 0
        ? {
            open: s.open[i],
            high: s.high[i],
            low: s.low[i],
            close: s.close[i],
            volume: s.volume[i],
            prevClose: p,
            closeRet: (s.close[i] as number) / p - 1,
            highRel: (s.high[i] as number) / p - 1,
            lowRel: (s.low[i] as number) / p - 1,
          }
        : null;
    return {
      asOf: r.as_of,
      storedAt: new Date(r.created_at).toISOString(),
      stored: {
        closeRet: r.close_ret,
        highRel: r.high_rel,
        lowRel: r.low_rel,
        closeLocation: r.close_location,
      },
      now,
      // What the stored ratios say the bar was, in today's prices.
      storedImplied: now
        ? { high: p * (1 + r.high_rel), low: p * (1 + r.low_rel), close: p * (1 + r.close_ret) }
        : null,
    };
  });
}

/** Rounds every number to 6 significant digits (for the short report). */
export const round6 = (_k: string, v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && !Number.isInteger(v)
    ? Number(v.toPrecision(6))
    : v;

/** The short report: everything the P2 report needs, without the event list. */
export function shortReport(result: Awaited<ReturnType<typeof runFlowEvaluation>>) {
  const { definitions, ...withEvents } = result;
  const rest: Omit<typeof withEvents, 'events'> & { events?: unknown } = { ...withEvents };
  delete rest.events;
  const s = (x: { n: number; mean: number | null; median: number | null; hit: number | null }) => [
    x.n,
    x.mean,
    x.median,
    x.hit,
  ];
  const cmp = (c: (typeof definitions)[number]['byHorizon'][5]['main'], full: boolean) => ({
    ...(full
      ? {
          gross: { yes: s(c.gross.yes), no: s(c.gross.no), all: s(c.gross.all) },
          net: { yes: s(c.net.yes), no: s(c.net.no), all: s(c.net.all) },
          bench: { yes: s(c.bench.yes), no: s(c.bench.no), all: s(c.bench.all) },
          benchRaw: [c.benchRaw.gap, c.benchRaw.t],
          quintiles: c.controlled.quintiles.map((q) => [
            q.n,
            q.qualified,
            q.dayReturnFrom,
            q.dayReturnTo,
            q.diff,
          ]),
        }
      : { n: [c.gross.yes.n, c.gross.no.n], mean: [c.gross.yes.mean, c.gross.no.mean] }),
    dayReturn: [c.dayReturn.yes, c.dayReturn.no],
    raw: [c.raw.gap, c.raw.t, c.raw.clusters],
    controlled: [c.controlled.gap, c.controlled.t, c.controlled.clusters, c.controlled.dropped],
    survival: c.survival,
  });
  return {
    ...rest,
    key: 'summaries are [n, mean, median, hit]; gaps are [gap, t, clusters(, dropped quintiles)]; quintiles [n, qualified, dayRetFrom, dayRetTo, diff]',
    definitions: definitions.map((d) => ({
      id: d.definition.id,
      label: d.definition.label,
      qualified: d.qualified,
      passes: d.passes,
      byHorizon: Object.fromEntries(
        Object.entries(d.byHorizon).map(([k, h]) => [
          k,
          {
            pass: h.pass,
            main: cmp(h.main, true),
            nextOpen: cmp(h.nextOpen, false),
            ...(d.definition.primary
              ? {
                  volumeOnly: cmp(h.volumeOnly, false),
                  closeOnly: cmp(h.closeOnly, false),
                  legs: Object.fromEntries(Object.entries(h.legs).map(([n, x]) => [n, s(x)])),
                  earningsDay: cmp(h.earningsDay, false),
                  nonEarningsDay: cmp(h.nonEarningsDay, false),
                  reactionDay: cmp(h.reactionDay, false),
                  nonReactionDay: cmp(h.nonReactionDay, false),
                  byYear: h.byYear.map((y) => [y.year, y.n, y.qualified, y.gap]),
                }
              : {
                  earningsDay: cmp(h.earningsDay, false),
                  nonEarningsDay: cmp(h.nonEarningsDay, false),
                }),
          },
        ]),
      ),
    })),
  };
}
