import type { MarketStoreCoveragePush } from '@tm/domain';
import { z } from 'zod';
import { LAB_TICKERS, type LabTicker } from './universe';

/**
 * A read-only slice of the companion's cloud client (copied from
 * apps/companion/src/api.ts, which this app does not import so the
 * companion's code stays untouched): the instruments and the point-in-time
 * group membership, with the companion's pairing token. The store never says
 * hello as the companion; the one thing it pushes is its coverage summary
 * (N835, `CoverageSink`).
 */

export const Instrument = z.object({
  id: z.string(),
  symbol: z.string(),
  assetClass: z.string(),
  kind: z.string(),
  displayName: z.string(),
  venue: z.string(),
  currency: z.string(),
});
export type Instrument = z.infer<typeof Instrument>;

export const MembershipPeriod = z.object({
  groupId: z.string(),
  symbol: z.string(),
  instrumentId: z.string().nullable(),
  fromDate: z.string(),
  toDate: z.string().nullable(),
});
export type MembershipPeriod = z.infer<typeof MembershipPeriod>;

const InstrumentsReply = z.object({
  instruments: z.array(Instrument),
  next: z.string().nullable(),
});
const MembershipReply = z.object({ periods: z.array(MembershipPeriod) });

export class CloudError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CloudError';
  }
}

export interface UniverseSource {
  /** Tickers to hold beside the cloud's own lists (N866). */
  readonly labTickers?: readonly LabTicker[];
  allInstruments(): Promise<Instrument[]>;
  membership(): Promise<MembershipPeriod[]>;
}

// --- Core mirror pages through the companion's fetch queue (N816, N818) -----------------

const num = z.string().nullable();
/** One recorded chain contract: MIRROR_CHAIN_COLUMNS of packages/db core-mirror.ts. */
const ChainContract = z.tuple([
  z.string().nullable(),
  z.string(),
  z.string(),
  z.string(),
  num,
  num,
  num,
  z.number().nullable(),
  z.number().nullable(),
  z.string().nullable(),
  num,
  num,
  num,
  num,
  num,
  num,
  num,
  num,
  num,
  num,
]);
export const MirrorChainDay = z.object({
  underlyingId: z.string(),
  symbol: z.string().nullable(),
  asOfDate: z.string(),
  source: z.string(),
  feed: z.string(),
  underlyingClose: z.string().nullable(),
  fileTimestamp: z.string(),
  fetchedAt: z.string(),
  dataVersion: z.string(),
  contracts: z.array(ChainContract),
});
export type MirrorChainDay = z.infer<typeof MirrorChainDay>;

export const ChainMirrorPage = z.object({
  dataset: z.literal('option_chains'),
  format: z.number(),
  mode: z.enum(['full', 'changed']),
  updatedSince: z.string().nullable(),
  asOf: z.string(),
  nextUpdatedSince: z.string(),
  next: z.string().nullable(),
  count: z.number(),
  digest: z.string(),
  rows: z.array(MirrorChainDay),
});
export type ChainMirrorPage = z.infer<typeof ChainMirrorPage>;

export interface ChainMirrorRequest {
  dataset: 'option_chains';
  cursor?: string;
  updatedSince?: string;
  limit?: number;
  /** These underlying-days and no others (N991), at most CHAIN_DAYS_ASKED. */
  days?: [day: string, underlyingId: string][];
}
/** Named underlying-days in one request: core_mirror's page of option_chains. */
export const CHAIN_DAYS_ASKED = 50;

/** What the cloud holds of each underlying's chain on each day (N991): MirrorChainDayCount. */
export const ChainDaysPage = z.object({
  dataset: z.literal('option_chain_days'),
  next: z.string().nullable(),
  /** [day, underlying id, contracts, recorded at] */
  rows: z.array(z.tuple([z.string(), z.string(), z.number(), z.string()])),
});
export type ChainDaysPage = z.infer<typeof ChainDaysPage>;

/** One page of the cloud's recorded option chains. */
export interface ChainMirrorSource {
  chainPage(request: ChainMirrorRequest): Promise<ChainMirrorPage>;
  chainDaysPage(request: { cursor?: string }): Promise<ChainDaysPage>;
}

/** One index's history: MirrorIndexHistoryRow of packages/db core-mirror.ts (N834). */
export const MirrorIndexHistory = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    symbol: z.string(),
    source: z.enum(['cboe', 'fred']),
    digest: z.string().min(1),
    skipped: z.number(),
    closeOnly: z.boolean(),
    fredByDesign: z.boolean(),
    /** [date, open, high, low, close] */
    days: z.array(z.tuple([z.string(), z.string(), z.string(), z.string(), z.string()])).min(1),
  }),
  z.object({
    kind: z.literal('platform'),
    symbol: z.string(),
    days: z.array(
      z.object({ date: z.string(), score: z.string(), rating: z.string(), knownAt: z.string() }),
    ),
  }),
  z.object({ kind: z.literal('error'), symbol: z.string(), error: z.string() }),
]);
export type MirrorIndexHistory = z.infer<typeof MirrorIndexHistory>;
export const IndexMirrorPage = z.object({
  dataset: z.literal('index_history'),
  next: z.string().nullable(),
  rows: z.array(MirrorIndexHistory),
});
export type IndexMirrorPage = z.infer<typeof IndexMirrorPage>;

/** One page of the indices' daily histories as Railway's back tests read them (N834). */
export interface IndexMirrorSource {
  indexPage(request: { cursor?: string }): Promise<IndexMirrorPage>;
}

const FetchReply = z.object({ fetchId: z.string() });
const FetchState = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('done'), answer: z.unknown() }),
  z.object({ status: z.literal('failed'), error: z.string() }),
]);

const PushReply = z.object({ pushId: z.string() });

export class CloudClient
  implements UniverseSource, ChainMirrorSource, IndexMirrorSource, CoverageSink
{
  readonly labTickers = LAB_TICKERS;
  private readonly base: string;

  constructor(
    apiBase: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {
    this.base = `${apiBase.replace(/\/+$/, '')}/api/companion/v1`;
  }

  toJSON() {
    return { base: this.base };
  }

  /**
   * A core_mirror page through the companion's outbound fetch (the queue the
   * companion's own requests use, with its pairing token; ADR 0118): asks,
   * then polls until the worker has answered. Read only; nothing is pushed.
   */
  chainPage(request: ChainMirrorRequest): Promise<ChainMirrorPage> {
    return this.mirrorPage(request, ChainMirrorPage);
  }

  chainDaysPage(request: { cursor?: string }): Promise<ChainDaysPage> {
    return this.mirrorPage({ dataset: 'option_chain_days', ...request }, ChainDaysPage);
  }

  indexPage(request: { cursor?: string }): Promise<IndexMirrorPage> {
    return this.mirrorPage({ dataset: 'index_history', ...request }, IndexMirrorPage);
  }

  private async mirrorPage<T>(request: object, schema: z.ZodType<T>): Promise<T> {
    const { fetchId } = await this.send(
      'POST',
      '/fetches',
      FetchReply,
      JSON.stringify({ kind: 'core_mirror', request }),
    );
    const deadline = Date.now() + 15 * 60_000;
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 10_000)) {
      const state = await this.get(`/fetches/${encodeURIComponent(fetchId)}`, FetchState);
      if (state.status === 'done') {
        const ok = schema.safeParse(state.answer);
        if (!ok.success) throw new CloudError(200, 'Unexpected core_mirror answer');
        return ok.data;
      }
      if (state.status === 'failed') throw new CloudError(200, `core_mirror: ${state.error}`);
      if (Date.now() > deadline) throw new CloudError(0, 'core_mirror was not answered in time');
      await this.sleep(wait);
    }
  }

  async allInstruments(): Promise<Instrument[]> {
    const out: Instrument[] = [];
    let after: string | undefined;
    for (let page = 0; page < 1_000; page++) {
      const q = after ? `?after=${encodeURIComponent(after)}` : '';
      const r = await this.get(`/instruments${q}`, InstrumentsReply);
      out.push(...r.instruments);
      if (!r.next) break;
      after = r.next;
    }
    return out;
  }

  async membership(): Promise<MembershipPeriod[]> {
    // Without `list` the app answers with the list from before N880, which the companion keeps.
    return (await this.get('/membership?list=corrected', MembershipReply)).periods;
  }

  /** Queues the coverage summary; the worker applies it and the page shows it. */
  async publish(summary: MarketStoreCoveragePush): Promise<void> {
    await this.send(
      'POST',
      '/pushes',
      PushReply,
      JSON.stringify({
        kind: 'market_store_coverage',
        clientKey: `coverage:${summary.storeVersion}:${summary.madeAt}`,
        payload: summary,
      }),
    );
  }

  private get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return this.send('GET', path, schema);
  }

  private async send<T>(
    method: 'GET' | 'POST',
    path: string,
    schema: z.ZodType<T>,
    body?: string,
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new CloudError(0, 'Could not reach Trading Magician');
    }
    if (!response.ok) {
      throw new CloudError(response.status, `Trading Magician answered ${response.status}`);
    }
    const ok = schema.safeParse(await response.json().catch(() => null));
    if (!ok.success) throw new CloudError(response.status, `Unexpected reply from ${path}`);
    return ok.data;
  }
}

/** The coverage summary the `coverage` command prints. */
export interface CoverageSummary {
  storeVersion: number | null;
  dataThrough: string | null;
  schemaVersion: number;
  instruments: number;
  withBars: number;
  misses: { symbol: string; reason: string }[];
  withGaps: number;
  rows: number;
  firstDay: string | null;
  lastDay: string | null;
  readjustmentsLast7Days: number;
  checkedAt: string;
}

/** Where the coverage summary goes: the app's page Admin › Market data store. */
export interface CoverageSink {
  publish(summary: MarketStoreCoveragePush): Promise<void>;
}

/**
 * The mirror of Core's non-bar inputs (earnings, filings, option signals,
 * rates, short interest, group membership) through the companion's outbound
 * fetch is built by another change; it plugs in here.
 */
export interface NonBarMirror {
  readonly kinds: readonly string[];
  syncNightly(storeVersion: number): Promise<{ kind: string; rows: number }[]>;
}
