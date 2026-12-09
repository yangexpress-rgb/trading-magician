import type { LiveQuoteProvider, Quote, QuoteRequest } from '@tm/domain';
import Decimal from 'decimal.js';

/**
 * Alpaca's live stock stream (N660, ADR 0179): one websocket per key to the
 * consolidated (SIP) feed, subscribed to trades and quotes for the symbols the
 * running strategies want. Algo Trader Plus allows any number of symbols; a
 * free key is refused SIP on the stream (409), so the stream is opened only for
 * a key whose market-data limit reports the paid plan.
 *
 * The stream never stands alone. A symbol is served from it only once its
 * subscription is confirmed and a REST snapshot taken after that has seeded
 * it; every later trade and quote moves it on. When the connection drops, goes
 * quiet during the session, or Alpaca refuses it, every symbol goes back to
 * REST at once, and the stream reconnects with growing waits.
 */

export const ALPACA_STREAM_URL = 'wss://stream.data.alpaca.markets/v2/sip';

/** The parts of a WebSocket the stream uses (the global one in Node 22, or a fake in tests). */
export interface StreamSocket {
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type SocketFactory = (url: string) => StreamSocket;

export interface StreamLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface AlpacaStockStreamOptions {
  keyId: string;
  secretKey: string;
  url?: string;
  socket?: SocketFactory;
  now?: () => number;
  logger?: StreamLogger | undefined;
  /** The most symbols subscribed at once; more are left to REST. */
  maxSymbols?: number;
  /** A symbol no one has wanted for this long is unsubscribed. */
  wantedForMs?: number;
  /** With symbols subscribed, no message for this long in the session means the stream is stuck. */
  quietMs?: number;
  /** Is the regular session (or the extended hours the stream covers) open now? */
  sessionOpen?: (nowMs: number) => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

interface SymbolState {
  /** Subscription confirmed by Alpaca. */
  acked: boolean;
  /** A REST snapshot taken after the confirmation has seeded it. */
  seeded: boolean;
  wantedAt: number;
  last?: Decimal;
  tradeAt?: string;
  tradeSize?: Decimal;
  bid?: Decimal;
  ask?: Decimal;
  bidSize?: Decimal;
  askSize?: Decimal;
  quoteAt?: string;
  halted?: boolean;
  status?: string;
  luldUp?: Decimal;
  luldDown?: Decimal;
}

/**
 * Trading status codes that halt or pause trading, and those that resume it
 * (N660): tapes A/B (CTA) send '2' halt and '3' resume; tape C (UTP) sends
 * 'H' halt, 'P' volatility (LULD) pause, 'Q' quotes resuming (still halted)
 * and 'T' trading resuming. Other codes (imbalances, indications) change nothing.
 */
const HALT_CODES = new Set(['2', 'H', 'P', 'Q']);
const RESUME_CODES = new Set(['3', 'T']);

type Phase = 'idle' | 'connecting' | 'authenticating' | 'ready' | 'refused';

/**
 * Alpaca's stream error codes that more tries will not fix: auth failed (402)
 * and insufficient subscription (409, a free key on SIP). A connection limit
 * (406) is not among them: during a deploy the old worker may still hold the
 * key's one connection, so the stream waits and tries again.
 */
const FATAL = new Set([402, 409]);

const iso = (t: string) => new Date(t).toISOString();

export class AlpacaStockStream {
  private readonly url: string;
  private readonly socketFactory: SocketFactory;
  private readonly now: () => number;
  private readonly logger: StreamLogger | undefined;
  private readonly maxSymbols: number;
  private readonly wantedForMs: number;
  private readonly quietMs: number;
  private readonly sessionOpen: (nowMs: number) => boolean;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly symbols = new Map<string, SymbolState>();
  /** When each symbol's subscription was confirmed on the current connection. */
  private readonly ackTimes = new Map<string, number>();
  private socket: StreamSocket | undefined;
  private phase: Phase = 'idle';
  private lastMessageAt = 0;
  private retries = 0;
  private retryTimer: unknown;
  private stopped = false;
  private readonly auth: { key: string; secret: string };
  /** Messages since the last drain, for the once-a-minute log. */
  private counts = { trades: 0, quotes: 0, statuses: 0, reconnects: 0 };

  constructor(options: AlpacaStockStreamOptions) {
    this.url = options.url ?? ALPACA_STREAM_URL;
    this.socketFactory =
      options.socket ??
      ((url) =>
        new (globalThis as unknown as { WebSocket: new (u: string) => StreamSocket }).WebSocket(
          url,
        ));
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    this.maxSymbols = options.maxSymbols ?? 500;
    this.wantedForMs = options.wantedForMs ?? 5 * 60_000;
    this.quietMs = options.quietMs ?? 60_000;
    this.sessionOpen = options.sessionOpen ?? (() => false);
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref?.());
    this.clearTimer =
      options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.auth = { key: options.keyId, secret: options.secretKey };
  }

  /** Never print the key. */
  toJSON() {
    return { url: this.url, phase: this.phase, symbols: this.symbols.size };
  }

  /** True once Alpaca refused the stream for good (wrong plan, key or connection limit). */
  get refused(): boolean {
    return this.phase === 'refused';
  }

  get ready(): boolean {
    return this.phase === 'ready';
  }

  /**
   * These symbols are wanted now: subscribes the new ones (up to the cap) and
   * drops the ones no one has wanted lately. Opens the connection on first use.
   */
  want(symbols: readonly string[]): void {
    if (this.stopped || this.phase === 'refused') return;
    const now = this.now();
    const added: string[] = [];
    for (const s of symbols) {
      const st = this.symbols.get(s);
      if (st) st.wantedAt = now;
      else if (this.symbols.size < this.maxSymbols) {
        this.symbols.set(s, { acked: false, seeded: false, wantedAt: now });
        added.push(s);
      }
    }
    const dropped: string[] = [];
    for (const [s, st] of this.symbols) {
      if (now - st.wantedAt > this.wantedForMs) {
        this.symbols.delete(s);
        dropped.push(s);
      }
    }
    if (this.phase === 'idle') {
      this.connect();
      return;
    }
    if (this.phase !== 'ready') return;
    if (added.length) this.send({ action: 'subscribe', ...channels(added) });
    if (dropped.length) this.send({ action: 'unsubscribe', ...channels(dropped) });
  }

  /**
   * Seeds a confirmed symbol from a REST quote whose fetch started after its
   * confirmation (`fetchStartedAt`). Newer stream data is kept.
   */
  seed(symbol: string, quote: Quote, fetchStartedAt: number): void {
    const st = this.symbols.get(symbol);
    const ackAt = this.ackTimes.get(symbol);
    if (!st?.acked || ackAt === undefined || fetchStartedAt < ackAt) return;
    if (!st.tradeAt || quote.at > st.tradeAt) {
      st.last = quote.last;
      st.tradeAt = quote.at;
    }
    if (!st.quoteAt || quote.at > st.quoteAt) {
      st.bid = quote.bid;
      st.ask = quote.ask;
      st.bidSize = quote.size;
      st.askSize = quote.size;
      st.quoteAt = quote.at;
    }
    st.seeded = true;
  }

  /**
   * The stream's quote for a symbol, or undefined when REST must answer: the
   * stream is not ready, is stuck, or has not been seeded for this symbol.
   */
  quote(ref: QuoteRequest, marketOpen: boolean): Quote | undefined {
    if (!this.healthy()) return undefined;
    const st = this.symbols.get(ref.symbol);
    if (!st?.acked || !st.seeded || !st.last) return undefined;
    const bid = st.bid && st.bid.gt(0) ? st.bid : st.last;
    const ask = st.ask && st.ask.gt(0) ? st.ask : st.last;
    const quoted =
      st.bidSize && st.askSize ? Decimal.min(st.bidSize, st.askSize) : (st.tradeSize ?? undefined);
    const times = [st.tradeAt, st.quoteAt].filter((t): t is string => !!t).sort();
    const at = times.at(-1);
    if (!at) return undefined;
    return {
      instrumentId: ref.instrumentId,
      symbol: ref.symbol,
      bid,
      ask,
      last: st.last,
      size: quoted && quoted.gt(0) ? quoted : new Decimal(1),
      at,
      receivedAt: new Date(this.now()).toISOString(),
      source: 'alpaca-iex',
      marketOpen,
      ...(st.halted !== undefined ? { halted: st.halted } : {}),
      ...(st.status ? { tradingStatus: st.status } : {}),
      ...(st.luldUp && st.luldDown ? { luld: { up: st.luldUp, down: st.luldDown } } : {}),
    };
  }

  /** The stream's clock, epoch ms (seeds are compared with confirmations on it). */
  clock(): number {
    return this.now();
  }

  /** Ready, and not silent for longer than `quietMs` while the session is open. */
  healthy(): boolean {
    if (this.phase !== 'ready') return false;
    const now = this.now();
    if (this.symbols.size > 0 && this.sessionOpen(now) && now - this.lastMessageAt > this.quietMs) {
      this.logger?.warn(
        { event: 'alpaca.stream_quiet', quietMs: now - this.lastMessageAt },
        'Alpaca stream silent during the session; reconnecting, prices from REST meanwhile',
      );
      this.drop();
      return false;
    }
    return true;
  }

  /** Counts since the last call, for the traffic log. */
  drainCounts() {
    const out = { ...this.counts, symbols: this.symbols.size, phase: this.phase };
    this.counts = { trades: 0, quotes: 0, statuses: 0, reconnects: 0 };
    return out;
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== undefined) this.clearTimer(this.retryTimer);
    const s = this.socket;
    this.socket = undefined;
    this.phase = 'idle';
    s?.close();
  }

  private send(msg: object): void {
    this.socket?.send(JSON.stringify(msg));
  }

  private connect(): void {
    if (this.stopped) return;
    this.phase = 'connecting';
    const socket = this.socketFactory(this.url);
    this.socket = socket;
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      this.onMessage(ev.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.lost('closed');
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      this.lost('error');
    };
  }

  /** The connection is gone: everything back to REST, then reconnect after a growing wait. */
  private lost(why: string): void {
    this.socket = undefined;
    if (this.phase === 'refused' || this.stopped) return;
    this.reset();
    this.phase = 'idle';
    this.retries++;
    const wait = Math.min(60_000, 1_000 * 2 ** Math.min(this.retries - 1, 6));
    this.counts.reconnects++;
    this.logger?.warn(
      { event: 'alpaca.stream_lost', why, retryInMs: wait },
      'Alpaca stream lost; prices from REST until it is back',
    );
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = undefined;
      if (this.phase === 'idle' && !this.stopped) this.connect();
    }, wait);
  }

  private drop(): void {
    const s = this.socket;
    this.socket = undefined;
    s?.close();
    this.lost('quiet');
  }

  /** Forget confirmations and stream prices: a new connection is seeded afresh. */
  private reset(): void {
    this.ackTimes.clear();
    for (const st of this.symbols.values()) {
      st.acked = false;
      st.seeded = false;
      delete st.last;
      delete st.tradeAt;
      delete st.tradeSize;
      delete st.bid;
      delete st.ask;
      delete st.bidSize;
      delete st.askSize;
      delete st.quoteAt;
      delete st.halted;
      delete st.status;
      delete st.luldUp;
      delete st.luldDown;
    }
  }

  private onMessage(data: unknown): void {
    this.lastMessageAt = this.now();
    let list: unknown;
    try {
      list = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      return;
    }
    if (!Array.isArray(list)) return;
    for (const m of list as Record<string, unknown>[]) this.handle(m);
  }

  private handle(m: Record<string, unknown>): void {
    switch (m.T) {
      case 'success':
        if (m.msg === 'connected') {
          this.phase = 'authenticating';
          this.send({ action: 'auth', key: this.auth.key, secret: this.auth.secret });
        } else if (m.msg === 'authenticated') {
          this.phase = 'ready';
          this.retries = 0;
          this.logger?.info(
            { event: 'alpaca.stream_ready', symbols: this.symbols.size },
            'Alpaca stream connected',
          );
          const all = [...this.symbols.keys()];
          if (all.length) this.send({ action: 'subscribe', ...channels(all) });
        }
        return;
      case 'error': {
        const code = Number(m.code);
        if (FATAL.has(code)) {
          this.phase = 'refused';
          this.reset();
          const s = this.socket;
          this.socket = undefined;
          s?.close();
          this.logger?.warn(
            { event: 'alpaca.stream_refused', code, msg: String(m.msg ?? '') },
            'Alpaca refused the stream; prices stay on REST',
          );
        } else {
          this.logger?.warn(
            { event: 'alpaca.stream_error', code, msg: String(m.msg ?? '') },
            'Alpaca stream error',
          );
          // Not yet in, or over the connection limit: start again after a wait.
          if (this.phase !== 'ready' || code === 406) {
            const s = this.socket;
            this.socket = undefined;
            s?.close();
            this.lost(`error ${code}`);
          }
        }
        return;
      }
      case 'subscription': {
        const trades = new Set((m.trades as string[] | undefined) ?? []);
        const quotes = new Set((m.quotes as string[] | undefined) ?? []);
        const now = this.now();
        for (const [s, st] of this.symbols) {
          const on = trades.has(s) && quotes.has(s);
          if (on && !st.acked) {
            st.acked = true;
            this.ackTimes.set(s, now);
          } else if (!on && st.acked) {
            st.acked = false;
            st.seeded = false;
            this.ackTimes.delete(s);
          }
        }
        return;
      }
      case 't': {
        this.counts.trades++;
        const st = this.symbols.get(String(m.S));
        if (!st || typeof m.p !== 'number' || typeof m.t !== 'string') return;
        const at = iso(m.t);
        if (st.tradeAt && at < st.tradeAt) return;
        st.last = new Decimal(m.p);
        st.tradeAt = at;
        if (typeof m.s === 'number') st.tradeSize = new Decimal(m.s);
        return;
      }
      case 'q': {
        this.counts.quotes++;
        const st = this.symbols.get(String(m.S));
        if (!st || typeof m.t !== 'string') return;
        const at = iso(m.t);
        if (st.quoteAt && at < st.quoteAt) return;
        if (typeof m.bp === 'number') st.bid = new Decimal(m.bp);
        if (typeof m.ap === 'number') st.ask = new Decimal(m.ap);
        if (typeof m.bs === 'number') st.bidSize = new Decimal(m.bs);
        if (typeof m.as === 'number') st.askSize = new Decimal(m.as);
        st.quoteAt = at;
        // A quote alone gives a price when no trade has come yet.
        if (!st.last && st.bid?.gt(0) && st.ask?.gt(0)) st.last = st.bid.plus(st.ask).div(2);
        return;
      }
      case 's': {
        this.counts.statuses++;
        const st = this.symbols.get(String(m.S));
        if (!st) return;
        const code = String(m.sc ?? '');
        if (HALT_CODES.has(code)) st.halted = true;
        else if (RESUME_CODES.has(code)) st.halted = false;
        else return;
        st.status = String(m.sm ?? code);
        this.logger?.info(
          { event: 'alpaca.trading_status', symbol: m.S, code, status: st.status, reason: m.rm },
          st.halted ? 'trading halted' : 'trading resumed',
        );
        return;
      }
      case 'l': {
        const st = this.symbols.get(String(m.S));
        if (!st || typeof m.u !== 'number' || typeof m.d !== 'number') return;
        st.luldUp = new Decimal(m.u);
        st.luldDown = new Decimal(m.d);
        return;
      }
      default:
        return;
    }
  }
}

/** Every channel a symbol is subscribed to: trades, quotes, trading status and LULD bands. */
function channels(symbols: string[]) {
  return { trades: symbols, quotes: symbols, statuses: symbols, lulds: symbols };
}

/**
 * Alpaca quotes served from the stream where it can, REST for the rest
 * (N660, ADR 0179). Every symbol asked for is wanted on the stream; until the
 * stream has it confirmed and seeded, the REST snapshot answers and seeds it.
 */
export function withStream(
  rest: LiveQuoteProvider,
  stream: AlpacaStockStream,
  options: { now?: () => Date; marketOpen: (at: Date) => boolean },
): LiveQuoteProvider {
  const now = options.now ?? (() => new Date());
  const serve = async (refs: readonly QuoteRequest[]): Promise<Map<string, Quote>> => {
    stream.want([...new Set(refs.map((r) => r.symbol))]);
    const at = now();
    const open = options.marketOpen(at);
    const out = new Map<string, Quote>();
    const missing: QuoteRequest[] = [];
    for (const ref of refs) {
      const q = stream.quote(ref, open);
      if (q) out.set(ref.instrumentId, q);
      else missing.push(ref);
    }
    if (missing.length === 0) return out;
    const started = stream.clock();
    const got =
      missing.length >= 2 && rest.latestQuotes
        ? await rest.latestQuotes(missing)
        : new Map(
            (
              await Promise.all(
                missing.map(async (r) => [r.instrumentId, await rest.latestQuote(r)] as const),
              )
            ).filter((e): e is readonly [string, Quote] => e[1] !== undefined),
          );
    for (const ref of missing) {
      const q = got.get(ref.instrumentId);
      if (!q) continue;
      out.set(ref.instrumentId, q);
      stream.seed(ref.symbol, q, started);
    }
    return out;
  };
  return {
    id: rest.id,
    async latestQuote(ref) {
      return (await serve([ref])).get(ref.instrumentId);
    },
    latestQuotes: serve,
  };
}
