import { decodeValue, ENGINE_FAILURE_TEXT, type BacktestResult } from '@tm/backtest';
import { readsEarlierShare, SetupReport, storeWasBusy } from '@tm/domain';
import {
  completeRun,
  failRun,
  finishCanceled,
  heartbeatRun,
  recordStudioStore,
  releaseRun,
  EARLIER_SHARE_NOTE,
  STUDIO_LEASE_SECONDS,
  STUDIO_RESULT_MAX_BYTES,
  StudioBacktestProgress,
  StudioBacktestResult,
  studioRunOwner,
  studioWorkerId,
  type ResearchTx,
  isPlatformAdmin,
  companionHello,
  readStudioTimingRow,
  companionInstruments,
  companionMembership,
  companionMlState,
  companionRunPredictions,
  COMPANION_FETCH_KINDS,
  COMPANION_PUSH_KINDS,
  FETCH_REQUESTS,
  FetchRefused,
  queueCompanionFetch,
  takeCompanionFetch,
  listCompanionPushes,
  PUSH_SCHEMAS,
  queueCompanionPush,
  sharedFeedOwner,
  rateLimitHit,
  resolveAgentCredential,
  touchAgentConnection,
  withTenant,
  type Database,
  type ResolvedAgentCredential,
  type Transaction,
} from '@tm/db';
import { z } from 'zod';

/**
 * The Local Companion API (storage separation S2, ADR 0116). A companion
 * authenticates with its pairing token (`Authorization: Bearer tma_…`, scope
 * `research_sync`) and acts as the person who paired it. It can say hello,
 * pull read-only reference data, and (later steps) push Frozen Outputs. It
 * can never trade, read credentials or call an AI agent tool; AI agent tokens
 * are refused here.
 */

/** Calls per companion per minute. */
export const COMPANION_CALLS_PER_MINUTE = 120;
/**
 * Calls per minute for a platform admin's companion, which runs the study
 * downloads through the admin's Alpaca key (N706, ADR 0195). Alpaca itself
 * paces that key by its plan (ADR 0178), so the app's own cap stays out of
 * the way.
 */
export const COMPANION_ADMIN_CALLS_PER_MINUTE = 1_200;
/** Instruments per page. */
export const COMPANION_PAGE_SIZE = 1000;

export interface CompanionDeps {
  db: Database;
  now?: () => Date;
  /**
   * N817: where a Studio back test's trades go (the Research Store, ADR 0115), for a tenant;
   * absent, beside the run in Core.
   */
  research?: (userId: string) => ResearchTx | undefined;
}

export interface CompanionContext {
  cred: ResolvedAgentCredential;
  asUser: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const refuse = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

const STATE_MESSAGES: Record<Exclude<ResolvedAgentCredential['state'], 'ok'>, string> = {
  revoked:
    'This companion was unpaired. Pair it again in Trading Magician › Settings › Local research storage.',
  expired:
    'This companion pairing has expired. Pair it again in Trading Magician › Settings › Local research storage.',
  closed: 'This Trading Magician account is closed or locked.',
};

/** Authenticates a companion call, then runs `fn` as the person who paired it. */
export async function withCompanion(
  request: Request,
  deps: CompanionDeps,
  fn: (ctx: CompanionContext) => Promise<Response>,
): Promise<Response> {
  const secret = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!secret) return refuse(401, 'unauthorized', 'Send the pairing token as a Bearer token');
  const cred = await resolveAgentCredential(deps.db, secret);
  if (!cred || cred.kind !== 'token' || cred.scope !== 'research_sync') {
    return refuse(401, 'unauthorized', 'The token is not a companion pairing');
  }
  if (cred.state !== 'ok')
    return refuse(401, `connection_${cred.state}`, STATE_MESSAGES[cred.state]);
  const asUser = <T>(f: (tx: Transaction) => Promise<T>) =>
    withTenant(deps.db, { userId: cred.userId }, f);
  const admin = await asUser((tx) => isPlatformAdmin(tx));
  const wait = await rateLimitHit(
    deps.db,
    `companion:${cred.connectionId}`,
    admin ? COMPANION_ADMIN_CALLS_PER_MINUTE : COMPANION_CALLS_PER_MINUTE,
    60,
  );
  if (wait > 0) {
    return Response.json(
      { error: { code: 'rate_limited', message: 'Too many calls; try again shortly' } },
      { status: 429, headers: { 'retry-after': String(wait), 'cache-control': 'no-store' } },
    );
  }
  await asUser((tx) => touchAgentConnection(tx, cred.connectionId));
  return fn({ cred, asUser });
}

const HelloBody = z.object({
  version: z.string().min(1).max(40),
  platform: z.string().min(1).max(40),
  /** N817: the code commit the companion runs; older companions leave it out. */
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  /**
   * N909: what the Studio runs and holds, for Patterns › Setup; older companions leave it out. Checked
   * apart, so a report that fails its check is dropped and never refuses the hello.
   */
  setup: z.unknown().optional(),
});

/** POST /api/companion/v1/hello: the companion is alive; returns who it acts for. */
export function handleHello(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ cred, asUser }) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return refuse(400, 'bad_request', 'The body must be JSON');
    }
    const parsed = HelloBody.safeParse(body);
    if (!parsed.success) {
      return refuse(400, 'bad_request', 'Send version and platform, each 1 to 40 characters');
    }
    const { setup, ...hello } = parsed.data;
    const report = setup === undefined ? undefined : SetupReport.safeParse(setup);
    const { seen, timing } = await asUser(async (tx) => ({
      seen: await companionHello(
        tx,
        { connectionId: cred.connectionId, userId: cred.userId },
        { ...hello, ...(report?.success ? { setup: report.data } : {}) },
      ),
      // N949: the owner's job times; the Studio keeps the last ones it was given.
      timing: (await readStudioTimingRow(tx)).timing,
    }));
    return json({
      connectionId: cred.connectionId,
      seenAt: seen.seenAt,
      serverTime: (deps.now ?? (() => new Date()))().toISOString(),
      timing,
    });
  });
}

/** GET /api/companion/v1/instruments?after=<id>: one page of instruments, in id order. */
export function handleInstruments(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ asUser }) => {
    const after = new URL(request.url).searchParams.get('after') ?? undefined;
    if (after !== undefined && !z.uuid().safeParse(after).success) {
      return refuse(400, 'bad_request', 'after must be an instrument id');
    }
    const rows = await asUser((tx) =>
      companionInstruments(tx, { after, limit: COMPANION_PAGE_SIZE }),
    );
    const last = rows.at(-1);
    return json({
      instruments: rows,
      next: rows.length === COMPANION_PAGE_SIZE && last ? last.id : null,
    });
  });
}

/**
 * GET /api/companion/v1/membership: point-in-time group membership periods. The market store asks
 * with `?list=corrected`; without it the answer keeps the periods N880 corrected as they were.
 */
export function handleMembership(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ asUser }) => {
    const list = new URL(request.url).searchParams.get('list') ?? 'held';
    if (list !== 'held' && list !== 'corrected') return refuse(400, 'bad_request', 'Unknown list');
    return json({ periods: await asUser((tx) => companionMembership(tx, list)) });
  });
}

/** GET /api/companion/v1/ml/state: the model registry and every active run, for the local mirror. */
export function handleMlState(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ asUser }) =>
    json(await asUser((tx) => companionMlState(tx))),
  );
}

/** GET /api/companion/v1/ml/runs/<id>/predictions: one run's scores. */
export function handleRunPredictions(
  request: Request,
  deps: CompanionDeps,
  runId: string,
): Promise<Response> {
  return withCompanion(request, deps, async ({ asUser }) => {
    if (!z.uuid().safeParse(runId).success) return refuse(400, 'bad_request', 'Not a run id');
    return json({ predictions: await asUser((tx) => companionRunPredictions(tx, runId)) });
  });
}

/** Largest push body accepted (a run's predictions or a report). */
export const COMPANION_PUSH_MAX_BYTES = 4_000_000;

const PushBody = z.object({
  kind: z.enum(COMPANION_PUSH_KINDS),
  clientKey: z.string().min(1).max(120),
  payload: z.unknown(),
});

/**
 * POST /api/companion/v1/pushes: queue one Frozen Output (ADR 0117). Only the
 * research producer's companion (O216) may publish; the worker applies it.
 */
export function handlePush(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ cred, asUser }) => {
    const length = Number(request.headers.get('content-length') ?? '0');
    if (length > COMPANION_PUSH_MAX_BYTES) {
      return refuse(413, 'too_large', 'The push is too large');
    }
    let text: string;
    try {
      text = await request.text();
    } catch {
      return refuse(400, 'bad_request', 'The body could not be read');
    }
    if (text.length > COMPANION_PUSH_MAX_BYTES)
      return refuse(413, 'too_large', 'The push is too large');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refuse(400, 'bad_request', 'The body must be JSON');
    }
    const parsed = PushBody.safeParse(body);
    if (!parsed.success) return refuse(400, 'bad_request', 'Send kind, clientKey and payload');
    const payload = PUSH_SCHEMAS[parsed.data.kind].safeParse(parsed.data.payload);
    if (!payload.success) {
      return refuse(400, 'bad_payload', `The ${parsed.data.kind} payload is malformed`);
    }
    const outcome = await asUser(async (tx) => {
      if ((await sharedFeedOwner(tx)) !== cred.userId) return null;
      return queueCompanionPush(
        tx,
        { connectionId: cred.connectionId, userId: cred.userId },
        { kind: parsed.data.kind, clientKey: parsed.data.clientKey, payload: payload.data },
      );
    });
    if (!outcome) {
      return refuse(
        403,
        'not_producer',
        "Only the platform admin's companion publishes shared research (O216)",
      );
    }
    return json(
      { pushId: outcome.id, duplicate: outcome.duplicate },
      outcome.duplicate ? 200 : 202,
    );
  });
}

/** GET /api/companion/v1/pushes[?open=1]: this companion's pushes and how applying went. */
export function handlePushes(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ cred, asUser }) => {
    const open = new URL(request.url).searchParams.get('open') === '1';
    const pushes = await asUser((tx) =>
      listCompanionPushes(tx, cred.connectionId, { pendingOrFailed: open, limit: 200 }),
    );
    return json({ pushes });
  });
}

/** Largest data request accepted (200 bar series with their symbols). */
export const COMPANION_FETCH_MAX_BYTES = 200_000;

const FetchBody = z.object({ kind: z.enum(COMPANION_FETCH_KINDS), request: z.unknown() });

const NOT_PRODUCER =
  "Only the platform admin's companion builds shared research data for now (O217)";

/**
 * POST /api/companion/v1/fetches: ask for members, bars, filings or earnings
 * (ADR 0118). The worker answers through the person's feeds; poll
 * `GET …/fetches/<id>` for the answer.
 */
export function handleFetch(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ cred, asUser }) => {
    const length = Number(request.headers.get('content-length') ?? '0');
    if (length > COMPANION_FETCH_MAX_BYTES) {
      return refuse(413, 'too_large', 'The request is too large');
    }
    let body: unknown;
    try {
      const text = await request.text();
      if (text.length > COMPANION_FETCH_MAX_BYTES) {
        return refuse(413, 'too_large', 'The request is too large');
      }
      body = JSON.parse(text);
    } catch {
      return refuse(400, 'bad_request', 'The body must be JSON');
    }
    const parsed = FetchBody.safeParse(body);
    if (!parsed.success) return refuse(400, 'bad_request', 'Send kind and request');
    const { kind } = parsed.data;
    const input = FETCH_REQUESTS[kind].safeParse(parsed.data.request);
    if (!input.success) return refuse(400, 'bad_request', `The ${kind} request is malformed`);
    try {
      const queued = await asUser(async (tx) => {
        if ((await sharedFeedOwner(tx)) !== cred.userId) return null;
        return queueCompanionFetch(
          tx,
          { connectionId: cred.connectionId, userId: cred.userId },
          kind,
          input.data as never,
        );
      });
      if (!queued) return refuse(403, 'not_producer', NOT_PRODUCER);
      return json({ fetchId: queued.id }, 202);
    } catch (error) {
      if (error instanceof FetchRefused) return refuse(429, 'too_many_open', error.message);
      throw error;
    }
  });
}

/** GET /api/companion/v1/fetches/<id>: pending, or the answer (handed over once). */
export function handleFetchAnswer(
  request: Request,
  deps: CompanionDeps,
  fetchId: string,
): Promise<Response> {
  return withCompanion(request, deps, async ({ cred, asUser }) => {
    if (!z.uuid().safeParse(fetchId).success) return refuse(400, 'bad_request', 'Not a request id');
    const state = await asUser((tx) => takeCompanionFetch(tx, cred.connectionId, fetchId));
    if (!state) return refuse(404, 'not_found', 'No such request (answers are handed over once)');
    return json(state);
  });
}

/** What the Studio may do with a back test it holds (N817). */
export const STUDIO_BACKTEST_ACTIONS = [
  'heartbeat',
  'complete',
  'fail',
  'release',
  'canceled',
] as const;
export type StudioBacktestAction = (typeof STUDIO_BACKTEST_ACTIONS)[number];

/** Largest body of every action but `complete`. */
const STUDIO_ACTION_MAX_BYTES = 20_000;

const StoreBody = z.object({
  version: z.string().min(1).max(64),
  dataThrough: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  /** N836: what the store read for this run before it started; a companion from before has none. */
  fetched: z.string().max(500).nullable().optional(),
});
const STUDIO_BODIES = {
  heartbeat: StudioBacktestProgress,
  /** `result` is the result as `encodeValue` (@tm/backtest) writes it: nothing is lost. */
  complete: z.object({ result: z.unknown(), store: StoreBody }),
  fail: z.object({ message: z.string().min(1).max(2_000) }),
  release: z.object({ reason: z.enum(['outlook_window', 'stopping', 'hourly_limit']) }),
  canceled: z.object({}),
} as const;

const LEASE_LOST =
  'This computer no longer holds this back test (its lease ended or the run finished)';

/**
 * POST /api/companion/v1/backtests/<id>/<action> (N817): the Mac Studio's side of a back test
 * it claimed through the `backtest_claim` request. Only the pairing that holds the run's lease
 * (`studio:<connection id>`) is answered; the run is then read and written inside its owner's
 * tenant, by the same functions Railway's worker calls.
 *
 * - heartbeat `{stage, done, total}`: renews the lease, keeps the progress; says whether a
 *   cancel was asked.
 * - complete `{result, store}`: stores the result (checked, at most 64 MB) and the store version.
 * - fail `{message}`: ends the run as failed with that message.
 * - release `{reason}`: hands the run back to the queue, the attempt not counted (an outlook
 *   window is near, the companion is stopping, or N1003 `hourly_limit`: the Studio already runs
 *   its most hourly back tests, so the run is marked to wait for a claim without `shortOnly`).
 * - canceled `{}`: ends a run whose cancel was asked.
 */
export function handleStudioBacktest(
  request: Request,
  deps: CompanionDeps,
  runId: string,
  action: string,
): Promise<Response> {
  return withCompanion(request, deps, async ({ cred }) => {
    if (!z.uuid().safeParse(runId).success) return refuse(400, 'bad_request', 'Not a run id');
    if (!(STUDIO_BACKTEST_ACTIONS as readonly string[]).includes(action))
      return refuse(404, 'not_found', 'No such back-test action');
    const act = action as StudioBacktestAction;
    const max = act === 'complete' ? STUDIO_RESULT_MAX_BYTES : STUDIO_ACTION_MAX_BYTES;
    // The same run would give the same result, so a refused result ends the run, saying why,
    // instead of its lease lapsing and the Studio running it again (N830).
    const endRefused = async (why: string) => {
      const owner = await studioRunOwner(deps.db, runId, cred.connectionId);
      if (!owner) return;
      const message = `${ENGINE_FAILURE_TEXT} The app refused the Mac Studio's result (${why})`;
      await withTenant(deps.db, { userId: owner }, (tx) =>
        failRun(tx, runId, studioWorkerId(cred.connectionId), message),
      );
    };
    const tooLarge = async () => {
      if (act === 'complete')
        await endRefused(`it is larger than ${Math.round(max / 1024 / 1024)} MB`);
      return refuse(413, 'too_large', 'The body is too large');
    };
    if (Number(request.headers.get('content-length') ?? '0') > max) return tooLarge();
    let body: unknown;
    try {
      const text = await request.text();
      if (Buffer.byteLength(text) > max) return tooLarge();
      body = text ? JSON.parse(text) : {};
    } catch {
      return refuse(400, 'bad_request', 'The body must be JSON');
    }
    const parsed = STUDIO_BODIES[act].safeParse(body);
    if (!parsed.success) return refuse(400, 'bad_request', `The ${act} body is malformed`);

    const owner = await studioRunOwner(deps.db, runId, cred.connectionId);
    if (!owner) return refuse(409, 'lease_lost', LEASE_LOST);
    const worker = studioWorkerId(cred.connectionId);
    const asOwner = <T>(f: (tx: Transaction) => Promise<T>) =>
      withTenant(deps.db, { userId: owner }, f);

    switch (act) {
      case 'heartbeat': {
        const progress = parsed.data as z.infer<typeof StudioBacktestProgress>;
        const lease = await asOwner((tx) =>
          heartbeatRun(tx, runId, worker, STUDIO_LEASE_SECONDS, progress),
        );
        if (!lease) return refuse(409, 'lease_lost', LEASE_LOST);
        return json({ cancelRequested: lease.cancelRequested, leaseSeconds: STUDIO_LEASE_SECONDS });
      }
      case 'complete': {
        const { result: encoded, store } = parsed.data as z.infer<typeof STUDIO_BODIES.complete>;
        let result: unknown;
        try {
          result = decodeValue(encoded);
        } catch {
          return refuse(400, 'bad_payload', 'The result could not be read');
        }
        // Checked for shape only; the result is stored exactly as decoded.
        const shape = StudioBacktestResult.safeParse(result);
        if (!shape.success) {
          const issue = shape.error.issues[0];
          const why = `${issue?.path.join('.') || 'result'}: ${issue?.message ?? 'malformed'}`;
          await endRefused(why);
          return refuse(400, 'bad_payload', `The result is malformed (${why})`);
        }
        const status = await asOwner(async (tx) => {
          if (!(await recordStudioStore(tx, runId, worker, store))) return null;
          return completeRun(
            tx,
            owner,
            runId,
            worker,
            result as BacktestResult,
            deps.research?.(owner),
          );
        });
        if (!status) return refuse(409, 'lease_lost', LEASE_LOST);
        return json({ status });
      }
      case 'fail': {
        const { message } = parsed.data as z.infer<typeof STUDIO_BODIES.fail>;
        // N851, N949: the store was busy, which is no fault of the run: it goes back to the queue
        // for the Studio, which takes it again (the owner: back tests stay on the Studio). N902: a run
        // on a share the store holds no daily bars of goes to Railway, and its page says why. A run
        // its owner canceled meanwhile ends as canceled.
        if (storeWasBusy(message)) {
          const status = await asOwner(async (tx) => {
            const canceled = await finishCanceled(tx, runId, worker);
            if (canceled) return canceled;
            return (await releaseRun(tx, runId, worker)) ? 'queued' : null;
          });
          if (!status) return refuse(409, 'lease_lost', LEASE_LOST);
          return json({ status });
        }
        const note = readsEarlierShare(message) ? EARLIER_SHARE_NOTE : null;
        if (note) {
          const status = await asOwner(async (tx) => {
            const canceled = await finishCanceled(tx, runId, worker);
            if (canceled) return canceled;
            const toRailway = { note };
            return (await releaseRun(tx, runId, worker, { toRailway })) ? 'queued' : null;
          });
          if (!status) return refuse(409, 'lease_lost', LEASE_LOST);
          return json({ status });
        }
        const failed = await asOwner((tx) => failRun(tx, runId, worker, message));
        if (!failed) return refuse(409, 'lease_lost', LEASE_LOST);
        return json({ status: 'failed' });
      }
      case 'release': {
        const { reason } = parsed.data as z.infer<typeof STUDIO_BODIES.release>;
        const released = await asOwner((tx) =>
          releaseRun(tx, runId, worker, reason === 'hourly_limit' ? { long: true } : {}),
        );
        if (!released) return refuse(409, 'lease_lost', LEASE_LOST);
        return json({ status: 'queued' });
      }
      case 'canceled': {
        const status = await asOwner((tx) => finishCanceled(tx, runId, worker));
        if (!status) return refuse(409, 'not_canceled', 'No cancel was asked for this back test');
        return json({ status });
      }
    }
  });
}
