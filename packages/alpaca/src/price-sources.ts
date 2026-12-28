import {
  addDays,
  isFormerCompany,
  nyDate,
  priceSourceOf,
  type PriceSegment,
  type PriceSource,
} from '@tm/domain';
import { doubledDividendsOf, undoubled, type DoubledDividend } from './doubled-dividends';
import { asAlpacaRounds, ownAdjustment } from './price-adjustment';
import { strayPrintsOf, withoutStrays } from './stray-prints';
import type { AlpacaBar } from './types';

/**
 * Alpaca's bars and auctions with every company under its own symbol (N880). A request for a symbol
 * of `PRICE_SOURCES` (@tm/domain) is answered from the tickers and days its entry names, as Alpaca
 * would answer if it kept that company's days under one ticker; every other symbol goes to Alpaca
 * as it is. The app's client and the Mac Studio's market store both ask through here.
 *
 * Alpaca's raw bars as of a day are that day's company's. Its adjusted ones are not: it applies what
 * the ticker's later owner did to them too. So adjusted bars are worked out here from the raw ones
 * and the company's own adjustment (`ownAdjustment`), rounded as Alpaca rounds.
 *
 * Two faults of the feed inside one company's days are corrected here as well: daily highs, lows and
 * closes from a trade outside the session (N921), and dividends taken off twice (N922).
 */

type Query = Record<string, string | number | boolean | undefined>;
export type DataCall = <T>(path: string, query?: Query) => Promise<T>;

const BARS = '/v2/stocks/bars';
const AUCTIONS = '/v2/stocks/auctions';
/** Alpaca's first day. */
const FIRST_DAY = '2016-01-04';
/** Calendar days after a join that its later side's adjustment is read from. */
const JOIN_DAYS = 120;
const PAGE = 10_000;
const MAX_PAGES = 5_000;

type Row = Record<string, unknown>;
interface Page {
  bars?: Record<string, Row[] | null> | null;
  auctions?: Record<string, Row[] | null> | null;
  next_page_token?: string | null;
}

/** One segment with the days it covers, both ends included. */
interface Part extends PriceSegment {
  from: string;
  to: string;
}

const partsOf = (source: PriceSource): Part[] =>
  source.segments.map((s, i) => ({
    ...s,
    from: source.segments[i - 1]?.until ?? source.first ?? '0000-01-01',
    to: s.until ? addDays(s.until, -1) : (source.last ?? '9999-12-31'),
  }));

const barDay = (b: Row) => nyDate(new Date(String(b.t)));
const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);

/** What a company's prices and share counts of each day are multiplied and divided by. */
interface Factors {
  price: (day: string) => number;
  shares: (day: string) => number;
}

/** A lookup by day; a day between two known ones has the later one's value. */
function byDay(values: ReadonlyMap<string, number>, times: number): (day: string) => number {
  const days = [...values.keys()].sort();
  return (day) => {
    const own = values.get(day);
    if (own !== undefined) return own * times;
    let lo = 0;
    let hi = days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((days[mid] as string) < day) lo = mid + 1;
      else hi = mid;
    }
    return (values.get(days[lo] ?? days.at(-1) ?? '') ?? 1) * times;
  };
}

/** Daily bars without the prices that no trade of the session made (`STRAY_PRINTS`). */
function cleaned(symbol: string, rows: Row[], strays: typeof strayPrintsOf): Row[] {
  const known = strays(symbol);
  if (!known) return rows;
  return rows.map((b) => {
    const wrong = known.get(barDay(b));
    if (!wrong) return b;
    const four = { o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c) };
    return { ...b, ...withoutStrays(four, wrong, asAlpacaRounds) };
  });
}

/** Every page of one symbol's bars. */
async function wholeAnswer(ask: DataCall, symbol: string, query: Query): Promise<Row[]> {
  const out: Row[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const got: Page = await ask<Page>(BARS, {
      ...query,
      symbols: symbol,
      limit: PAGE,
      sort: 'asc',
      page_token: token,
    });
    out.push(...(got.bars?.[symbol] ?? []));
    if (!got.next_page_token) return out;
    token = got.next_page_token;
  }
  throw new Error(`Alpaca sent more pages for ${symbol} than one request may read`);
}

/**
 * Dividend-adjusted bars with each payment taken off once (`DOUBLED_DIVIDENDS`). They are worked out
 * from the raw ones, so that a price is rounded once, as Alpaca rounds. The stock's whole history is
 * read for the steps: two requests never see two adjustments of one day.
 */
async function paidOnce(
  ask: DataCall,
  symbol: string,
  rows: Row[],
  query: Query,
  doubled: readonly DoubledDividend[],
): Promise<Row[]> {
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last || !doubled.some(([, exDate]) => barDay(first) < exDate)) return rows;
  const feed = query.feed === undefined ? {} : { feed: query.feed };
  // Without today, whose bar moves between two requests.
  const whole = {
    timeframe: '1Day',
    start: `${FIRST_DAY}T00:00:00Z`,
    end: `${nyDate(new Date())}T00:00:00Z`,
    ...feed,
  };
  const [raw, dailyRaw, dailyAll] = await Promise.all([
    wholeAnswer(ask, symbol, {
      timeframe: query.timeframe,
      start: String(first.t),
      end: String(last.t),
      adjustment: 'raw',
      ...feed,
    }),
    wholeAnswer(ask, symbol, { ...whole, adjustment: 'raw' }),
    wholeAnswer(ask, symbol, { ...whole, adjustment: 'all' }),
  ]);
  const four = (b: Row) => [Number(b.o), Number(b.h), Number(b.l), Number(b.c)];
  const served = new Map(dailyAll.map((b) => [barDay(b), four(b)]));
  const own = ownAdjustment(
    dailyRaw.flatMap((b) => {
      const at = served.get(barDay(b));
      return at ? [{ day: barDay(b), raw: four(b), served: at }] : [];
    }),
  );
  const undo = doubled.map(([, exDate, part]) => {
    const step = own.moves.find((m) => m.day === exDate)?.ratio ?? 1;
    return [exDate, undoubled(step, part)] as const;
  });
  if (undo.every(([, times]) => times === 1)) return rows;
  const factor = byDay(own.factors, own.level);
  const at = new Map(raw.map((b) => [String(b.t), b]));
  return rows.map((b) => {
    const day = barDay(b);
    const times = undo.reduce((x, [exDate, y]) => (day < exDate ? x * y : x), 1);
    const plain = at.get(String(b.t));
    if (times === 1 || !plain) return b;
    const price = factor(day) * times;
    const round = (v: unknown) => asAlpacaRounds(Number(v) * price);
    return {
      ...b,
      o: round(plain.o),
      h: round(plain.h),
      l: round(plain.l),
      c: round(plain.c),
      ...(plain.vw === undefined ? {} : { vw: Number((Number(plain.vw) * price).toFixed(6)) }),
    };
  });
}

/** The lists of the feed's faults, each by symbol. */
export interface KnownFaults {
  strays: typeof strayPrintsOf;
  doubled: typeof doubledDividendsOf;
}

/**
 * `ask` with the symbols of `PRICE_SOURCES` answered company by company, daily bars without their
 * stray prints, and dividends taken off once.
 */
export function sourcedData(
  ask: DataCall,
  sourceOf: (symbol: string) => PriceSource | undefined = priceSourceOf,
  { strays, doubled }: KnownFaults = { strays: strayPrintsOf, doubled: doubledDividendsOf },
): DataCall {
  const sourced = bySource(ask, sourceOf);
  return async <T>(path: string, query: Query = {}): Promise<T> => {
    const got = await sourced<T>(path, query);
    // A request that names its day asks for a ticker, not for a company.
    if (path !== BARS || query.asof !== undefined) return got;
    const page = got as Page;
    if (!page.bars) return got;
    const bars = await Promise.all(
      Object.entries(page.bars).map(async ([symbol, served]) => {
        let rows = served;
        const twice = query.adjustment === 'all' ? doubled(symbol) : undefined;
        if (rows && twice) rows = await paidOnce(sourced, symbol, rows, query, twice);
        if (rows && query.timeframe === '1Day') rows = cleaned(symbol, rows, strays);
        return [symbol, rows] as const;
      }),
    );
    return { ...page, bars: Object.fromEntries(bars) } as T;
  };
}

function bySource(ask: DataCall, sourceOf: (symbol: string) => PriceSource | undefined): DataCall {
  /** One ticker's bars or auctions over some days, every page. */
  async function rows(path: string, part: Part, query: Query): Promise<Row[]> {
    const out: Row[] = [];
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const got = await ask<Page>(path, {
        ...query,
        symbols: part.ticker,
        ...(part.asOf ? { asof: part.asOf } : {}),
        limit: PAGE,
        sort: 'asc',
        page_token: token,
      });
      out.push(...((path === BARS ? got.bars : got.auctions)?.[part.ticker] ?? []));
      if (!got.next_page_token) return out;
      token = got.next_page_token;
    }
    throw new Error(`Alpaca sent more pages for ${part.ticker} than one request may read`);
  }

  const daily = async (part: Part, from: string, to: string, adjustment: string, feed: unknown) =>
    (
      await rows(BARS, part, {
        timeframe: '1Day',
        start: `${from}T00:00:00Z`,
        end: `${addDays(to, 1)}T00:00:00Z`,
        adjustment,
        ...(typeof feed === 'string' ? { feed } : {}),
      })
    ).filter((b) => barDay(b) >= from && barDay(b) <= to) as unknown as AlpacaBar[];

  const adjustmentOf = (raw: readonly AlpacaBar[], served: readonly AlpacaBar[]) => {
    const at = new Map(served.map((b) => [b.t, b]));
    const four = (b: AlpacaBar) => [b.o, b.h, b.l, b.c];
    return ownAdjustment(
      raw.flatMap((b) => {
        const s = at.get(b.t);
        return s ? [{ day: b.t.slice(0, 10), raw: four(b), served: four(s) }] : [];
      }),
    );
  };

  /**
   * The factors of every part that is not simply served by today's ticker, newest first. The days
   * read do not depend on the request, so two requests never see two factors for one day.
   */
  async function factorsOf(
    parts: readonly Part[],
    adjustment: 'split' | 'all',
    feed: unknown,
  ): Promise<(Factors | null)[]> {
    const kinds = adjustment === 'all' ? (['split', 'all'] as const) : (['split'] as const);
    const out: (Factors | null)[] = parts.map(() => null);
    // What the part after the present one multiplies its own first day by, for each kind.
    let next: Record<'split' | 'all', number> | null = null;
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i] as Part;
      const living = i === parts.length - 1 && !part.asOf;
      const from = later(part.from, FIRST_DAY);
      const to = living ? earlier(addDays(from, JOIN_DAYS), nyDate(new Date())) : part.to;
      const [raw, ...served] = await Promise.all([
        daily(part, from, to, 'raw', feed),
        ...kinds.map((k) => daily(part, from, to, k, feed)),
      ]);
      const own = new Map(kinds.map((k, n) => [k, adjustmentOf(raw, served[n] ?? [])]));
      const first = raw[0]?.t.slice(0, 10) ?? from;
      const close = raw.at(-1)?.c ?? 0;
      const given = part.part ?? (part.worth && close > 0 ? part.worth / close : 0);
      const paid = 1 - given;
      // A payment or a spin-off is no split: it lowers neither the split-adjusted prices nor the
      // share counts, as with Alpaca's own.
      const times = (k: 'split' | 'all') =>
        living
          ? (own.get(k)?.level ?? 1)
          : ((next?.[k] ?? 1) * (k === 'all' ? paid : 1)) / (part.shares ?? 1);
      const lookup = (k: 'split' | 'all') => byDay(own.get(k)?.factors ?? new Map(), times(k));
      if (!living) out[i] = { price: lookup(adjustment), shares: lookup('split') };
      next = { split: lookup('split')(first), all: kinds.length > 1 ? lookup('all')(first) : 1 };
    }
    return out;
  }

  /** One company's rows, as Alpaca would send them for one ticker. */
  async function company(path: string, source: PriceSource, query: Query): Promise<Row[]> {
    const start = String(query.start ?? FIRST_DAY);
    const end = String(query.end ?? new Date().toISOString());
    const from = start.slice(0, 10);
    const to = end.slice(0, 10);
    const all = partsOf(source);
    const wanted = all.filter((p) => p.from <= to && p.to >= from);
    if (!wanted.length) return [];
    const rest: Query = {
      ...query,
      symbols: undefined,
      page_token: undefined,
      limit: undefined,
    };
    const dated = start.length > 10;
    const window = (p: Part): Query => ({
      ...rest,
      start: p.from > from ? (dated ? `${p.from}T00:00:00Z` : p.from) : start,
      // A session's last minutes are on the next day in UTC.
      end: p.to < to ? (dated ? `${addDays(p.to, 1)}T12:00:00Z` : p.to) : end,
    });
    const within = (p: Part, day: string) => day >= p.from && day <= p.to;
    if (path === AUCTIONS) {
      const lists = await Promise.all(
        wanted.map(async (p) =>
          (await rows(path, p, window(p))).filter((d) => within(p, String(d.d).slice(0, 10))),
        ),
      );
      return lists.flat();
    }
    const adjustment = String(query.adjustment ?? 'raw');
    const plain = (p: Part) => !p.asOf && p === all.at(-1);
    const worked =
      (adjustment === 'split' || adjustment === 'all') && !wanted.every(plain)
        ? await factorsOf(all, adjustment, query.feed)
        : null;
    if (adjustment !== 'raw' && !worked && !wanted.every(plain))
      throw new Error(`${source.symbol} is not served with adjustment ${adjustment}`);
    const lists = await Promise.all(
      wanted.map(async (p) => {
        const factors = worked?.[all.indexOf(p)];
        const got = await rows(path, p, {
          ...window(p),
          ...(factors ? { adjustment: 'raw' } : {}),
        });
        const own = got.filter((b) => within(p, barDay(b)));
        if (!factors) return own;
        return own.map((b) => {
          const day = barDay(b);
          const price = factors.price(day);
          // A bar that nothing adjusts keeps the feed's own decimals.
          const round = (v: unknown) =>
            price === 1 ? Number(v) : asAlpacaRounds(Number(v) * price);
          return {
            ...b,
            o: round(b.o),
            h: round(b.h),
            l: round(b.l),
            c: round(b.c),
            v: Math.floor(Number(b.v) / factors.shares(day) + 1e-6),
            ...(b.vw === undefined ? {} : { vw: Number((Number(b.vw) * price).toFixed(6)) }),
          };
        });
      }),
    );
    return lists.flat();
  }

  /** Whether a request's days reach some that today's ticker does not give, or gives of another. */
  const reaches = (source: PriceSource, query: Query) => {
    const from = String(query.start ?? FIRST_DAY).slice(0, 10);
    if (source.first && from < source.first) return true;
    return partsOf(source).some((p, i, all) => (p.asOf || i < all.length - 1) && p.to >= from);
  };

  return async <T>(path: string, query: Query = {}): Promise<T> => {
    const named = typeof query.symbols === 'string' ? query.symbols.split(',') : [];
    if (path !== BARS && path !== AUCTIONS) {
      // Splits, snapshots and the like: no feed knows a former company by the name it has here.
      const known = named.filter((s) => !isFormerCompany(s.trim()));
      if (known.length === named.length) return ask<T>(path, query);
      return known.length ? ask<T>(path, { ...query, symbols: known.join(',') }) : ({} as T);
    }
    // A request that names its day asks for a ticker, not for a company.
    if (query.asof !== undefined) return ask<T>(path, query);
    const apart = (s: string) => {
      const source = sourceOf(s.trim());
      return source && (isFormerCompany(source.symbol) || reaches(source, query))
        ? source
        : undefined;
    };
    const sources = named.flatMap((s) => apart(s) ?? []);
    if (!sources.length) return ask<T>(path, query);
    const others = named.filter((s) => !apart(s));
    const key = path === BARS ? 'bars' : 'auctions';
    const page: Page = others.length
      ? await ask<Page>(path, { ...query, symbols: others.join(',') })
      : { next_page_token: null };
    // The companies' rows are complete and come with the first page.
    if (query.page_token !== undefined) return page as T;
    const lists = await Promise.all(
      sources.map(async (s) => [s.symbol, await company(path, s, query)] as const),
    );
    return {
      ...page,
      [key]: { ...page[key], ...Object.fromEntries(lists.filter(([, l]) => l.length)) },
    } as T;
  };
}
