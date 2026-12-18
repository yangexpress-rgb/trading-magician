import {
  isPlatformAdmin,
  companionHello,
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
    'This companion was unpaired. Pair it again in Trading Magician › Settings › Local research companion.',
  expired:
    'This companion pairing has expired. Pair it again in Trading Magician › Settings › Local research companion.',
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
    const seen = await asUser((tx) =>
      companionHello(tx, { connectionId: cred.connectionId, userId: cred.userId }, parsed.data),
    );
    return json({
      connectionId: cred.connectionId,
      seenAt: seen.seenAt,
      serverTime: (deps.now ?? (() => new Date()))().toISOString(),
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

/** GET /api/companion/v1/membership: point-in-time group membership periods. */
export function handleMembership(request: Request, deps: CompanionDeps): Promise<Response> {
  return withCompanion(request, deps, async ({ asUser }) =>
    json({ periods: await asUser((tx) => companionMembership(tx)) }),
  );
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
