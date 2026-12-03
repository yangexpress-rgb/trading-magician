import { createDb } from '@tm/db';
import { loadCredentialKey } from '../../src/credential-key';
import { resolveOptionsAlpacaKey } from '../../src/options/app-key';
import {
  dayWindowUtc,
  nyOffsetMinutes,
  parseNs,
  summariseSizes,
  type RawQuote,
  type RawTrade,
} from './probe-lib';

/**
 * Track B Step 0 (brief v0.2 §2): the data-properties probe. Read only. It
 * pulls one completed New York day of SPY trades and quotes from Alpaca's SIP
 * feed with the admin's Alpaca feed key (the key the options recording uses,
 * ADR 0050) and prints the evidence for the five checks, plus a by-condition
 * volume table and the SIP daily bar for the §3.4 tie-out trial. Nothing is
 * written anywhere: the result is the log.
 *
 *   DATABASE_WORKER_URL=… CREDENTIALS_KMS_KEY_ID=… AWS_*=… TRACKB_DAY=2026-12-02 \
 *     pnpm --filter @tm/worker exec tsx scripts/trackb/step0-probe.ts
 *
 * It runs as its own process, so the worker's shared request budget (ADR 0052)
 * does not see it: it keeps itself to TRACKB_RPM requests a minute (default
 * 60, well under the key's 200) and backs off on 429.
 */

const DATA_URL = 'https://data.alpaca.markets';
const SYMBOL = process.env.TRACKB_SYMBOL?.trim() || 'SPY';
const DAY = process.env.TRACKB_DAY?.trim();
const RPM = Number(process.env.TRACKB_RPM ?? 60);
/** Earlier days to search for cancel/correct flags if the probe day has none. */
const U_SEARCH_DAYS = (process.env.TRACKB_U_DAYS ?? '')
  .split(',')
  .map((d) => d.trim())
  .filter(Boolean);

if (!DAY || !/^\d{4}-\d{2}-\d{2}$/.test(DAY)) {
  process.stderr.write('Needs TRACKB_DAY=YYYY-MM-DD (a completed trading day)\n');
  process.exit(1);
}
const dbUrl = process.env.DATABASE_WORKER_URL;
if (!dbUrl) {
  process.stderr.write('Needs DATABASE_WORKER_URL\n');
  process.exit(1);
}

const out = (label: string, obj: unknown) =>
  process.stdout.write(`trackb step0 ${label} ${JSON.stringify(obj)}\n`);

const handle = createDb(dbUrl, { max: 1 });
const logger = { warn: (obj: object, msg: string) => out('warn', { msg, ...obj }) };
const credentialKey = await loadCredentialKey(process.env);
const key = await resolveOptionsAlpacaKey({
  db: handle.db,
  env: {
    keyId: process.env.OPTIONS_ALPACA_KEY_ID,
    secretKey: process.env.OPTIONS_ALPACA_SECRET_KEY,
  },
  privateKey: credentialKey,
  logger,
});
await handle.close();
if (!key) {
  out('stop', { reason: 'no Alpaca key could be opened' });
  process.exit(2);
}
const apiKey = key;
out('key', { source: apiKey.source });

let lastCall = 0;
let calls = 0;
async function get<T>(path: string, query: Record<string, string | undefined>): Promise<T> {
  const url = new URL(path, DATA_URL);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + 60_000 / RPM - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    calls++;
    const res = await fetch(url, {
      headers: { 'APCA-API-KEY-ID': apiKey.keyId, 'APCA-API-SECRET-KEY': apiKey.secretKey },
    });
    if (res.status === 429 && attempt < 8) {
      await new Promise((r) => setTimeout(r, 30_000));
      continue;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      throw Object.assign(new Error(`${res.status} ${path}: ${body}`), { status: res.status });
    }
    return (await res.json()) as T;
  }
}

async function* pages<T>(kind: 'trades' | 'quotes', day: string): AsyncGenerator<T[]> {
  const { start, end } = dayWindowUtc(day);
  let token: string | undefined;
  do {
    const r = await get<{ [k: string]: unknown; next_page_token?: string | null }>(
      `/v2/stocks/${SYMBOL}/${kind}`,
      { feed: 'sip', start, end, limit: '10000', page_token: token },
    );
    yield ((r[kind] as T[] | null) ?? []) as T[];
    token = r.next_page_token ?? undefined;
  } while (token);
}

/** One stream, read lazily so trades and quotes can be merged in time order. */
class Cursor<T extends { t: string }> {
  private buf: T[] = [];
  private i = 0;
  done = false;
  rows = 0;
  constructor(private readonly it: AsyncGenerator<T[]>) {}
  async peek(): Promise<T | undefined> {
    while (this.i >= this.buf.length && !this.done) {
      const n = await this.it.next();
      if (n.done) this.done = true;
      else {
        this.buf = n.value;
        this.i = 0;
        this.rows += n.value.length;
      }
    }
    return this.buf[this.i];
  }
  take() {
    this.i++;
  }
}

const started = Date.now();
const off = nyOffsetMinutes(DAY);
const rthStart = parseNs(`${DAY}T00:00:00Z`) + BigInt((9 * 60 + 30 - off) * 60) * 1_000_000_000n;
const rthEnd = parseNs(`${DAY}T00:00:00Z`) + BigInt((16 * 60 - off) * 60) * 1_000_000_000n;

// Accumulators.
const tradeX = new Map<string, { n: number; v: number }>();
const quoteAx = new Map<string, number>();
const quoteBx = new Map<string, number>();
const quoteCond = new Map<string, number>();
const quoteTape = new Map<string, number>();
const condSets = new Map<string, { n: number; v: number }>();
const uVals = new Map<string, { n: number; v: number }>();
const tradeFrac = new Map<number, number>();
const quoteFrac = new Map<number, number>();
const bidSizes: number[] = [];
const askSizes: number[] = [];
const tradeSizes: number[] = [];
let quoteBackwards = 0;
let tradeBackwards = 0;
let lastQ = -1n;
let lastT = -1n;
let crossed = 0;
let locked = 0;
let rthQuotes = 0;
let halfCentQuotes = 0;
const spreadCents: number[] = [];
// Trade-in-quote check: regular trades (no conditions beyond @/F/I) in the regular session,
// against the last quote strictly before them.
const plain = new Set(['@', ' ', 'F', 'I']);
let checked = 0;
let inside = 0;
let atOrInsideTouch = 0;
const outsideBy = { below: 0, above: 0 };
const touchByExchange = new Map<string, { n: number; outside: number; outsideOver1c: number }>();
let sameInstantQuote = 0;
let rawSum = 0;
let prev: RawQuote | undefined;
let prevNs = -1n;
const quoteAges: number[] = [];

const fracDigits = (t: string) => {
  const m = /\.(\d+)Z$/.exec(t);
  return m?.[1]?.length ?? 0;
};
const bump = <K>(m: Map<K, number>, k: K, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

const tc = new Cursor<RawTrade>(pages<RawTrade>('trades', DAY));
const qc = new Cursor<RawQuote>(pages<RawQuote>('quotes', DAY));
const sampleEvery = 50;
let sampleTick = 0;
for (;;) {
  const t = await tc.peek();
  const q = await qc.peek();
  if (!t && !q) break;
  const tNs = t ? parseNs(t.t) : undefined;
  // Quotes strictly before a trade go first; at the same instant the trade goes first,
  // so the simultaneous quote is never its prevailing quote (brief v0.2 §4.2).
  if (q && (tNs === undefined || parseNs(q.t) < tNs)) {
    const qNs = parseNs(q.t);
    qc.take();
    if (qNs < lastQ) quoteBackwards++;
    lastQ = qNs;
    bump(quoteAx, q.ax);
    bump(quoteBx, q.bx);
    bump(quoteTape, q.z);
    bump(quoteCond, (q.c ?? []).join('|') || '(none)');
    bump(quoteFrac, fracDigits(q.t));
    if (q.bp > q.ap && q.ap > 0) crossed++;
    else if (q.bp === q.ap) locked++;
    if (qNs >= rthStart && qNs < rthEnd) {
      rthQuotes++;
      if (Math.round(q.bp * 1000) % 10 !== 0 || Math.round(q.ap * 1000) % 10 !== 0)
        halfCentQuotes++;
      if (++sampleTick % sampleEvery === 0) {
        bidSizes.push(q.bs);
        askSizes.push(q.as);
        if (spreadCents.length < 200_000) spreadCents.push(Math.round((q.ap - q.bp) * 1000) / 10);
      }
    }
    prev = q;
    prevNs = qNs;
    continue;
  }
  if (!t || tNs === undefined) break;
  // A trade.
  tc.take();
  const tr = t;
  if (tNs < lastT) tradeBackwards++;
  lastT = tNs;
  rawSum += tr.s;
  const x = tradeX.get(tr.x) ?? { n: 0, v: 0 };
  x.n++;
  x.v += tr.s;
  tradeX.set(tr.x, x);
  const key = [...(tr.c ?? [])].sort().join('|') || '(none)';
  const cs = condSets.get(key) ?? { n: 0, v: 0 };
  cs.n++;
  cs.v += tr.s;
  condSets.set(key, cs);
  const u = uVals.get(tr.u ?? '(none)') ?? { n: 0, v: 0 };
  u.n++;
  u.v += tr.s;
  uVals.set(tr.u ?? '(none)', u);
  bump(tradeFrac, fracDigits(tr.t));
  if (tradeSizes.length < 200_000) tradeSizes.push(tr.s);
  if (
    tNs >= rthStart &&
    tNs < rthEnd &&
    !tr.u &&
    (tr.c ?? []).every((c) => plain.has(c)) &&
    prev &&
    prev.bp > 0 &&
    prev.ap > 0 &&
    prev.bp <= prev.ap
  ) {
    checked++;
    if (tr.p > prev.bp && tr.p < prev.ap) inside++;
    const ok = tr.p >= prev.bp && tr.p <= prev.ap;
    if (ok) atOrInsideTouch++;
    else if (tr.p < prev.bp) outsideBy.below++;
    else outsideBy.above++;
    // By reporting venue (D = FINRA TRF, reported after the fact) and by how far outside.
    const ex = touchByExchange.get(tr.x) ?? { n: 0, outside: 0, outsideOver1c: 0 };
    ex.n++;
    if (!ok) {
      ex.outside++;
      if (tr.p < prev.bp - 0.0101 || tr.p > prev.ap + 0.0101) ex.outsideOver1c++;
    }
    touchByExchange.set(tr.x, ex);
    if (quoteAges.length < 200_000) quoteAges.push(Number(tNs - prevNs) / 1e6);
    const nq = await qc.peek();
    if (nq && parseNs(nq.t) === tNs) sameInstantQuote++;
  }
}

const dayBar = await get<{ bars?: Record<string, { t: string; v: number; n?: number }[]> }>(
  '/v2/stocks/bars',
  {
    symbols: SYMBOL,
    timeframe: '1Day',
    start: dayWindowUtc(DAY).start,
    end: dayWindowUtc(DAY).end,
    adjustment: 'raw',
    feed: 'sip',
  },
);
// A daily bar is stamped at the day's New York midnight, which is the window's start.
const bar = (dayBar.bars?.[SYMBOL] ?? []).find(
  (b) => Date.parse(b.t) === Date.parse(dayWindowUtc(DAY).start),
);

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1e6) / 1e4 : null);
const sortMap = <V>(m: Map<string, V>, by: (v: V) => number) =>
  Object.fromEntries([...m].sort((a, b) => by(b[1]) - by(a[1])));
const quantile = (xs: number[], q: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

out('counts', {
  symbol: SYMBOL,
  day: DAY,
  window: dayWindowUtc(DAY),
  trades: tc.rows,
  quotes: qc.rows,
  rthQuotes,
  calls,
  seconds: Math.round((Date.now() - started) / 1000),
});
out('check1-exchanges', {
  distinctTradeExchanges: tradeX.size,
  byExchange: sortMap(tradeX, (v) => v.v),
  iexVolumeSharePct: pct(tradeX.get('V')?.v ?? 0, rawSum),
});
out('check2-nbbo', {
  distinctAskExchanges: quoteAx.size,
  distinctBidExchanges: quoteBx.size,
  askExchange: sortMap(quoteAx, (v) => v),
  bidExchange: sortMap(quoteBx, (v) => v),
  tape: Object.fromEntries(quoteTape),
  quoteConditions: sortMap(quoteCond, (v) => v),
  crossed,
  locked,
  crossedPct: pct(crossed, qc.rows),
  rthTradesChecked: checked,
  strictlyInsideSpreadPct: pct(inside, checked),
  atOrInsideTouchPct: pct(atOrInsideTouch, checked),
  outsideBelowBid: outsideBy.below,
  outsideAboveAsk: outsideBy.above,
  touchByExchange: sortMap(touchByExchange, (v) => v.n),
  sameInstantQuoteAfterTrade: sameInstantQuote,
  spreadCentsP50: quantile(spreadCents, 0.5),
  spreadCentsP90: quantile(spreadCents, 0.9),
  halfCentQuotePct: pct(halfCentQuotes, rthQuotes),
});
out('check3-sizes', {
  sampledEvery: sampleEvery,
  bid: summariseSizes(bidSizes),
  ask: summariseSizes(askSizes),
  trade: summariseSizes(tradeSizes),
});
out('check4-timestamps', {
  tradeFractionDigits: Object.fromEntries(tradeFrac),
  quoteFractionDigits: Object.fromEntries(quoteFrac),
  tradesOutOfOrderInDelivery: tradeBackwards,
  quotesOutOfOrderInDelivery: quoteBackwards,
  quoteAgeMsAtTradeP50: quantile(quoteAges, 0.5),
  quoteAgeMsAtTradeP99: quantile(quoteAges, 0.99),
  quoteAgeMsAtTradeMax: quoteAges.reduce((m, x) => (x > m ? x : m), 0),
});
out('check5-u', { probeDay: Object.fromEntries(uVals) });
out('tie-trial', {
  dailyBar: bar ?? null,
  rawTradeSum: rawSum,
  rawMinusBar: bar ? rawSum - bar.v : null,
  canceledOrIncorrectVolume: (uVals.get('canceled')?.v ?? 0) + (uVals.get('incorrect')?.v ?? 0),
});
// The by-condition table in chunks, so no log line is too long.
const condRows = [...condSets].sort((a, b) => b[1].v - a[1].v);
for (let i = 0; i < condRows.length; i += 40)
  out(`conditions-${i / 40}`, Object.fromEntries(condRows.slice(i, i + 40)));

// Cancel/correct flags on earlier days, trades only, if the probe day showed none.
const sawU = [...uVals.keys()].some((k) => k !== '(none)');
if (!sawU) {
  for (const d of U_SEARCH_DAYS) {
    const found = new Map<string, number>();
    let n = 0;
    for await (const page of pages<RawTrade>('trades', d)) {
      n += page.length;
      for (const tr of page) if (tr.u) bump(found, tr.u);
    }
    out('check5-u-search', { day: d, trades: n, u: Object.fromEntries(found) });
    if (found.size) break;
  }
}
out('done', { calls, seconds: Math.round((Date.now() - started) / 1000) });
