import { z } from 'zod';
import type { SetupReport } from '@tm/domain';

/**
 * The client for the cloud's companion API (ADR 0116). Every call carries the
 * pairing token; the cloud answers as the person who paired. Errors come back
 * as `CompanionApiError` with the cloud's code, so the scheduler can tell
 * "unpaired" (stop) from "rate limited" or "offline" (try later).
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

const HelloReply = z.object({
  connectionId: z.string(),
  seenAt: z.string(),
  serverTime: z.string(),
  /** N949: the owner's job times (an older app sends none); read with readStudioTiming. */
  timing: z.unknown().optional(),
});
export type HelloReply = z.infer<typeof HelloReply>;

const InstrumentsReply = z.object({
  instruments: z.array(Instrument),
  next: z.string().nullable(),
});
const MembershipReply = z.object({ periods: z.array(MembershipPeriod) });

export const MlModel = z.object({
  id: z.string(),
  modelKey: z.string(),
  name: z.string(),
  universe: z.string(),
  featureSet: z.unknown(),
  featureSetVersion: z.number(),
  label: z.unknown(),
  algorithm: z.string(),
  status: z.string(),
  snapshotsFrom: z.string(),
  availability: z.unknown(),
});
export type MlModel = z.infer<typeof MlModel>;

export const MlRun = z.object({
  id: z.string(),
  modelId: z.string(),
  runNo: z.number(),
  predictionDate: z.string(),
  trainingStart: z.string(),
  trainingEnd: z.string(),
  maxLabelEnd: z.string(),
  rowsTrained: z.number(),
  crossSections: z.number(),
  hyperparams: z.unknown(),
  coefficients: z.unknown(),
  codeVersion: z.string(),
  source: z.string(),
  createdAt: z.string(),
});
export type MlRun = z.infer<typeof MlRun>;

const MlStateReply = z.object({ models: z.array(MlModel), runs: z.array(MlRun) });
const PredictionsReply = z.object({ predictions: z.array(z.tuple([z.string(), z.number()])) });
const PushReply = z.object({ pushId: z.string(), duplicate: z.boolean() });
export const PushSummary = z.object({
  id: z.string(),
  kind: z.string(),
  clientKey: z.string(),
  receivedAt: z.string(),
  appliedAt: z.string().nullable(),
  result: z.unknown(),
  error: z.string().nullable(),
});
export type PushSummary = z.infer<typeof PushSummary>;
const PushesReply = z.object({ pushes: z.array(PushSummary) });

export type PushKind =
  | 'ml_run'
  | 'ml_evaluation'
  | 'ml_report'
  | 'pattern_scan_result'
  | 'pattern_decay'
  | 'factor_coverage_report'
  | 'study_register'
  | 'study_results'
  | 'lab_status'
  | 'lab_run_state'
  | 'lab_run_result'
  | 'lab_lockbox_result'
  | 'index_outlook_snapshot'
  | 'index_outlook_outcome'
  /** The Studio market-data store's coverage summary (N816). */
  | 'market_store_coverage'
  | 'lab_event_update';

export type FetchKind =
  | 'members'
  | 'bars'
  | 'filings'
  | 'events'
  | 'pattern_members'
  | 'option_signals'
  | 'pattern_scan'
  | 'pattern_decay_due'
  | 'research_export'
  | 'trackb_sip'
  | 'lab_runs'
  | 'lab_symbol_bars'
  | 'index_outlook_calls'
  | 'alpaca_probe'
  /** One page of Core's non-bar inputs for the Studio market-data store (N816). */
  | 'core_mirror'
  | 'backtest_claim';
const FetchReply = z.object({ fetchId: z.string() });
export const FetchState = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('done'), answer: z.unknown() }),
  z.object({ status: z.literal('failed'), error: z.string() }),
]);
export type FetchState = z.infer<typeof FetchState>;
const BacktestHeartbeatReply = z.object({
  cancelRequested: z.boolean(),
  leaseSeconds: z.number(),
});
const BacktestStatusReply = z.object({ status: z.string() });
/** N1003 `hourly_limit`: the Studio already runs its most hourly back tests. */
export type BacktestReleaseReason = 'outlook_window' | 'stopping' | 'hourly_limit';
/** A result can be tens of MB; it gets longer than an ordinary call. */
const RESULT_TIMEOUT_MS = 10 * 60_000;
const ErrorReply = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** Cloud codes that mean this pairing will never work again. */
const FINAL_CODES = new Set([
  'unauthorized',
  'connection_revoked',
  'connection_expired',
  'connection_closed',
]);

export class CompanionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'CompanionApiError';
  }

  /** The pairing is gone (unpaired, expired, account closed): stop and ask to pair again. */
  get final(): boolean {
    return this.status === 401 || FINAL_CODES.has(this.code);
  }
}

export interface CompanionClientOptions {
  apiBase: string;
  token: string;
  fetch?: typeof fetch;
  /** Per call; the cloud is never waited on for long. */
  timeoutMs?: number;
}

export class CompanionClient {
  private readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: CompanionClientOptions) {
    this.base = `${options.apiBase.replace(/\/+$/, '')}/api/companion/v1`;
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  hello(input: {
    version: string;
    platform: string;
    commit?: string;
    /** N909: Patterns › Setup's report; the app drops one that fails its check. */
    setup?: SetupReport;
  }): Promise<HelloReply> {
    return this.call('POST', '/hello', HelloReply, input);
  }

  instruments(after?: string): Promise<z.infer<typeof InstrumentsReply>> {
    const query = after ? `?after=${encodeURIComponent(after)}` : '';
    return this.call('GET', `/instruments${query}`, InstrumentsReply);
  }

  /** Every instrument, following the pages to the end. */
  async allInstruments(): Promise<Instrument[]> {
    const out: Instrument[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.instruments(after);
      out.push(...page.instruments);
      if (!page.next) return out;
      after = page.next;
    }
  }

  /** The held list, whose periods N880 corrected are as they were, or the corrected one. */
  async membership(list: 'held' | 'corrected' = 'held'): Promise<MembershipPeriod[]> {
    const path = list === 'corrected' ? '/membership?list=corrected' : '/membership';
    return (await this.call('GET', path, MembershipReply)).periods;
  }

  mlState(): Promise<z.infer<typeof MlStateReply>> {
    return this.call('GET', '/ml/state', MlStateReply);
  }

  async runPredictions(runId: string): Promise<[string, number][]> {
    const reply = await this.call(
      'GET',
      `/ml/runs/${encodeURIComponent(runId)}/predictions`,
      PredictionsReply,
    );
    return reply.predictions;
  }

  /** Queues one Frozen Output in the cloud; a repeated client key is the same push. */
  push(kind: PushKind, clientKey: string, payload: unknown): Promise<z.infer<typeof PushReply>> {
    return this.call('POST', '/pushes', PushReply, { kind, clientKey, payload });
  }

  /** Asks the cloud for data (ADR 0118); the answer comes later from `fetchState`. */
  async fetch(kind: FetchKind, request: unknown): Promise<string> {
    return (await this.call('POST', '/fetches', FetchReply, { kind, request })).fetchId;
  }

  /** A data request's state; a final answer is handed over once. */
  fetchState(fetchId: string): Promise<FetchState> {
    return this.call('GET', `/fetches/${encodeURIComponent(fetchId)}`, FetchState);
  }

  /** N817: renews the lease on a back test this computer holds; says whether a cancel was asked. */
  backtestHeartbeat(
    runId: string,
    progress: {
      stage: 'loading' | 'simulating' | 'saving' | 'waiting_update';
      done: number;
      total: number;
      symbols?: string[];
    },
  ): Promise<z.infer<typeof BacktestHeartbeatReply>> {
    return this.call(
      'POST',
      this.backtestPath(runId, 'heartbeat'),
      BacktestHeartbeatReply,
      progress,
    );
  }

  /** N817: stores a back test's result: `resultJson` is `encodeValue(result)` as JSON text. */
  backtestComplete(
    runId: string,
    resultJson: string,
    store: { version: string; dataThrough: string | null; fetched?: string | null },
  ): Promise<z.infer<typeof BacktestStatusReply>> {
    return this.call('POST', this.backtestPath(runId, 'complete'), BacktestStatusReply, undefined, {
      raw: `{"result":${resultJson},"store":${JSON.stringify(store)}}`,
      timeoutMs: RESULT_TIMEOUT_MS,
    });
  }

  /** N817: ends a back test as failed with words for the person. */
  backtestFail(runId: string, message: string): Promise<z.infer<typeof BacktestStatusReply>> {
    return this.call('POST', this.backtestPath(runId, 'fail'), BacktestStatusReply, {
      message: message.slice(0, 2_000),
    });
  }

  /** N817: hands a back test back to the queue, its attempt not counted. */
  backtestRelease(
    runId: string,
    reason: BacktestReleaseReason,
  ): Promise<z.infer<typeof BacktestStatusReply>> {
    return this.call('POST', this.backtestPath(runId, 'release'), BacktestStatusReply, { reason });
  }

  /** N817: ends a back test whose cancel was asked. */
  backtestCanceled(runId: string): Promise<z.infer<typeof BacktestStatusReply>> {
    return this.call('POST', this.backtestPath(runId, 'canceled'), BacktestStatusReply, {});
  }

  private backtestPath(runId: string, action: string): string {
    return `/backtests/${encodeURIComponent(runId)}/${action}`;
  }

  /** Pushes not applied yet, or refused. */
  async openPushes(): Promise<PushSummary[]> {
    return (await this.call('GET', '/pushes?open=1', PushesReply)).pushes;
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    options: { raw?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.token}`,
      accept: 'application/json',
    };
    const text = options.raw ?? (body !== undefined ? JSON.stringify(body) : undefined);
    if (text !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, {
        method,
        headers,
        ...(text !== undefined ? { body: text } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
      });
    } catch (error) {
      throw new CompanionApiError(
        0,
        'offline',
        `Could not reach Trading Magician: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const reply = await response.text();
    let parsed: unknown = null;
    try {
      parsed = reply ? JSON.parse(reply) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const err = ErrorReply.safeParse(parsed);
      const retry = Number(response.headers.get('retry-after'));
      throw new CompanionApiError(
        response.status,
        err.success ? err.data.error.code : `http_${response.status}`,
        err.success ? err.data.error.message : `Trading Magician answered ${response.status}`,
        Number.isFinite(retry) && retry > 0 ? retry : null,
      );
    }
    const ok = schema.safeParse(parsed);
    if (!ok.success) {
      throw new CompanionApiError(
        response.status,
        'bad_reply',
        `Unexpected reply from ${path}; the companion may need updating`,
      );
    }
    return ok.data;
  }
}
