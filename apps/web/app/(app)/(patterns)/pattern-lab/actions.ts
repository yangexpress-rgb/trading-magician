'use server';

import { randomInt } from 'node:crypto';
import { labEventStrategy } from '@tm/backtest';
import {
  cancelLabRun,
  createStrategy,
  instrumentForSymbol,
  labRunByNo,
  preferredLegAccountId,
  chooseLabHost,
  labHostCandidates,
  labRunResult,
  openLabEventLockbox,
  openLabLockbox,
  OutlookCallRefused,
  saveLabEvent,
  recordOutlookCall,
  requestLabBenchmark,
  requestLabRun,
  sharedFeedOwner,
  withTenant,
} from '@tm/db';
import {
  LAB_LOCKBOX_FIRST_DAY,
  LAB_MAX_CONDITIONS,
  LAB_TRIAL_CAP,
  isLabEventResult,
  LabObjective,
  labEventFamily,
  labEventOnWords,
  labEventWatchWords,
  labWinBars,
  labHostState,
  lastClosedDay,
  OUTLOOK_CALL_REASON_MAX,
  OUTLOOK_INDEXES,
  OUTLOOK_INDEX_NAMES,
  OutlookCallInput,
  outlookCallWindow,
} from '@tm/domain';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { requireAdmin } from '@/lib/server/admin';
import { readResearch } from '@/components/research/research-unavailable';
import { appDb, researchFor } from '@/lib/server/db';

export type ChooseHostState = { error?: string; done?: boolean };

/**
 * Patterns › Discovery › Advanced: make another paired computer the ML host
 * (requirements v0.1 §9 M1, N740). Admins only; the database function checks
 * again that the computer is the research producer's live companion pairing.
 */
export async function chooseHostAction(
  _prev: ChooseHostState,
  form: FormData,
): Promise<ChooseHostState> {
  const tenant = await requireAdmin();
  const id = z.uuid().safeParse(form.get('connectionId'));
  if (!id.success) return { error: 'Pick one of the paired computers.' };
  try {
    await withTenant(appDb(), tenant, async (tx) => {
      const producer = await sharedFeedOwner(tx);
      if (!producer) throw new Error('No research producer is set up.');
      await chooseLabHost(tx, {
        producerUserId: producer,
        connectionId: id.data,
        byUserId: tenant.userId,
      });
    });
  } catch {
    return { error: 'That computer could not be made the ML host. Is it still paired?' };
  }
  revalidatePath('/pattern-lab');
  revalidatePath('/pattern-lab/discovery');
  return { done: true };
}

export type RequestRunState = { error?: string; fields?: Record<string, string> };

const num = (v: FormDataEntryValue | null) => (v === null || v === '' ? NaN : Number(v));

const hostOnline = (tenant: Awaited<ReturnType<typeof requireAdmin>>): Promise<boolean> =>
  withTenant(appDb(), tenant, async (tx) => {
    const host = (await labHostCandidates(tx, await sharedFeedOwner(tx))).find((h) => h.chosen);
    return labHostState(host ? new Date(host.seenAt) : null, new Date()) === 'online';
  });

/**
 * Starts a discovery run (P1, N744, ADR 0208): admins only (O318). The
 * objective and its lockbox are committed on Railway with the server's time
 * before the ML host can see the run (Yong's condition, 2026-12-17); the
 * lockbox runs from the first session after the search period to the last
 * closed session now.
 */
/** The form's type of run as the objective's `source` (N898, N899). */
function sourceFrom(form: FormData, window: number): unknown {
  const kind = String(form.get('sourceKind') ?? 'search');
  if (kind === 'event') {
    // The builder's event (N968); the cooldown follows from where it is looked for (v3 §3.4).
    let event: Record<string, unknown> = {};
    try {
      event = JSON.parse(String(form.get('eventSource') ?? '{}')) as Record<string, unknown>;
    } catch {
      // Left empty: the objective's check names what is missing.
    }
    const named = (event.on as { kind?: string } | undefined)?.kind === 'named';
    return { ...event, kind, cooldown: named ? window : 0 };
  }
  if (kind === 'precursor') return { kind, keep: num(form.get('keep')) };
  if (kind !== 'named') return { kind };
  let rules: unknown = [];
  try {
    rules = JSON.parse(String(form.get('namedRules') ?? '[]'));
  } catch {
    // Left empty: the objective's check names what is missing.
  }
  return { kind, rules };
}

export async function requestRunAction(
  _prev: RequestRunState,
  form: FormData,
): Promise<RequestRunState> {
  const tenant = await requireAdmin();
  const asked = form.get('winKind');
  const kind = asked === 'forward_return' || asked === 'spike' ? asked : 'triple_barrier';
  const sessions = num(form.get('sessions'));
  const candidate = {
    universe: 'sp500',
    side: 'long',
    win:
      kind === 'triple_barrier'
        ? {
            kind,
            targetPct: num(form.get('targetPct')),
            stopPct: num(form.get('stopPct')),
            sessions,
          }
        : kind === 'spike'
          ? { kind, movePct: num(form.get('movePct')), bars: num(form.get('bars')) }
          : { kind, sessions },
    costs: { slippageBps: num(form.get('slippageBps')) },
    searchFrom: String(form.get('searchFrom') ?? ''),
    searchTo: String(form.get('searchTo') ?? ''),
    // The run record carries its bar and its type (N898).
    period: String(form.get('period') ?? 'day'),
    source: sourceFrom(form, kind === 'spike' ? num(form.get('bars')) : sessions),
  };
  const parsed = LabObjective.safeParse(candidate);
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      // A named rule's problem is shown above the rules, with the rule it is in.
      const r = issue.path.indexOf('rules');
      // An event's problem is shown under the event builder (N968).
      const ev =
        issue.path[0] === 'source' && String(form.get('sourceKind')) === 'event'
          ? issue.path.includes('cooldown')
            ? 'cooldown'
            : 'event'
          : undefined;
      const key = ev ?? (r >= 0 ? 'rules' : String(issue.path.at(-1) ?? 'form'));
      const at = r >= 0 && typeof issue.path[r + 1] === 'number' ? Number(issue.path[r + 1]) : -1;
      fields[key] ??= at >= 0 ? `Rule ${at + 1}: ${issue.message}` : issue.message;
    }
    return { error: 'Some values need fixing.', fields };
  }
  if (!(await hostOnline(tenant)))
    return { error: 'The ML host is offline, so a run can’t start now.' };
  const lockboxTo = lastClosedDay(Date.now());
  let runNo: number;
  try {
    const run = await withTenant(appDb(), tenant, (tx) =>
      requestLabRun(tx, {
        objective: parsed.data,
        lockbox: { from: LAB_LOCKBOX_FIRST_DAY, to: lockboxTo },
        seed: randomInt(0, 2_147_483_647),
        trialCap: LAB_TRIAL_CAP,
        maxConditions: LAB_MAX_CONDITIONS,
      }),
    );
    runNo = run.runNo;
  } catch {
    return { error: 'The run could not be queued. Please try again.' };
  }
  revalidatePath('/pattern-lab/discovery');
  // The run's own page, under the Discovery tab (tabs spec v1).
  redirect(`/pattern-lab/runs/${runNo}`);
}

export type BenchmarkRunState = { error?: string };

/**
 * Repeats a finished run as a benchmark (N807, ADR 0220): admins only. The same objective,
 * seed and saved labels, kept out of the discovery record, and never near the lockbox.
 */
export async function requestBenchmarkAction(
  _prev: BenchmarkRunState,
  form: FormData,
): Promise<BenchmarkRunState> {
  const tenant = await requireAdmin();
  const id = z.uuid().safeParse(form.get('runId'));
  if (!id.success) return { error: 'That run could not be found.' };
  if (!(await hostOnline(tenant)))
    return { error: 'The ML host is offline, so a benchmark can’t start now.' };
  let runNo: number;
  try {
    runNo = (await withTenant(appDb(), tenant, (tx) => requestLabBenchmark(tx, id.data))).runNo;
  } catch {
    return {
      error: 'The benchmark could not be queued. Is one of this run already waiting or running?',
    };
  }
  revalidatePath('/pattern-lab/discovery');
  redirect(`/pattern-lab/runs/${runNo}`);
}

export type CancelRunState = { error?: string; done?: boolean };

/** An admin cancels a run that hasn't finished (N744); the host stops at its next check. */
export async function cancelRunAction(
  _prev: CancelRunState,
  form: FormData,
): Promise<CancelRunState> {
  const tenant = await requireAdmin();
  const id = z.uuid().safeParse(form.get('runId'));
  const runNo = z.coerce.number().int().min(1).safeParse(form.get('runNo'));
  if (!id.success || !runNo.success) return { error: 'That run could not be found.' };
  const ok = await withTenant(appDb(), tenant, (tx) => cancelLabRun(tx, id.data)).catch(
    () => false,
  );
  if (!ok) return { error: 'The run has already finished.' };
  revalidatePath('/pattern-lab/discovery');
  revalidatePath(`/pattern-lab/runs/${runNo.data}`);
  return { done: true };
}

export type OpenLockboxState = { error?: string; done?: boolean };

/**
 * An admin opens the lockbox for one frozen candidate of a finished run
 * (V2, N748): Railway records who and when, once per candidate; the candidate
 * comes from the stored result, never from the form.
 */
export async function openLockboxAction(
  _prev: OpenLockboxState,
  form: FormData,
): Promise<OpenLockboxState> {
  const tenant = await requireAdmin();
  const id = z.uuid().safeParse(form.get('runId'));
  const runNo = z.coerce.number().int().min(1).safeParse(form.get('runNo'));
  const key = z.string().min(1).max(200).safeParse(form.get('candidateKey'));
  if (!id.success || !runNo.success || !key.success)
    return { error: 'That candidate could not be found.' };
  const stored = await readResearch(() => researchFor(tenant)((tx) => labRunResult(tx, id.data)));
  const result = stored?.result;
  const candidate =
    result && !isLabEventResult(result)
      ? result.candidates.find((c) => c.key === key.data)
      : undefined;
  if (!candidate) return { error: 'That candidate could not be found.' };
  try {
    await withTenant(appDb(), tenant, (tx) => openLabLockbox(tx, { runId: id.data, candidate }));
  } catch (e) {
    const message = (e as { cause?: { message?: string } }).cause?.message ?? '';
    return {
      error: /already been opened/.test(message)
        ? 'This candidate’s lockbox has already been opened.'
        : 'The lockbox could not be opened.',
    };
  }
  revalidatePath(`/pattern-lab/runs/${runNo.data}`);
  return { done: true };
}

export type OutlookCallState = { error?: string; done?: boolean };

/**
 * The owner's pre-open call on the index outlook (ML spec v1.4 §6b, N793,
 * ADR 0214): direction and confidence for SPX, NDX or both, for the next
 * session to open, taken from the prior close until 09:30 New York. Admins
 * only. The database stamps the time and refuses a call at or after the open.
 * An entry never changes; a later one replaces it until the open, every entry
 * is kept, and the last is the call scored (N794).
 */
export async function recordOutlookCallAction(
  _prev: OutlookCallState,
  form: FormData,
): Promise<OutlookCallState> {
  const tenant = await requireAdmin();
  const callWindow = outlookCallWindow(new Date());
  if (!callWindow?.open)
    return { error: 'Calls are taken from the prior close until the 09:30 open (New York).' };
  if (form.get('day') !== callWindow.day)
    return { error: 'That session has opened. Reload the page for the next one.' };
  const reason = String(form.get('reason') ?? '').trim();
  if (reason.length > OUTLOOK_CALL_REASON_MAX)
    return { error: `Keep the reason within ${OUTLOOK_CALL_REASON_MAX} characters.` };
  const calls: OutlookCallInput[] = [];
  for (const index of OUTLOOK_INDEXES) {
    const direction = form.get(`${index}-direction`);
    if (direction === null || direction === '') continue;
    const call = OutlookCallInput.safeParse({
      index,
      direction,
      confidence: Number(form.get(`${index}-confidence`)),
    });
    if (!call.success)
      return { error: `Pick a direction and a confidence for ${OUTLOOK_INDEX_NAMES[index]}.` };
    calls.push(call.data);
  }
  if (calls.length === 0) return { error: 'Pick Up or Down for at least one index.' };
  try {
    await withTenant(appDb(), tenant, async (tx) => {
      for (const call of calls)
        await recordOutlookCall(tx, { day: callWindow.day, reason: reason || null, ...call });
    });
  } catch (error) {
    if (error instanceof OutlookCallRefused) return { error: error.message };
    return { error: 'The call could not be saved. Try again.' };
  }
  revalidatePath('/pattern-lab');
  return { done: true };
}

export type EventStrategyState = { error?: string };

/**
 * "Make this a strategy" (design v3 §7, step 4, N973): a draft Lab strategy with the run's event
 * as the Entry, held for the window's length. Admins only, as the run page is; the event and the
 * window come from the stored run, never from the form. Nothing starts: the owner opens the new
 * strategy and decides.
 */
export async function makeEventStrategyAction(
  _prev: EventStrategyState,
  form: FormData,
): Promise<EventStrategyState> {
  const tenant = await requireAdmin();
  const runNo = z.coerce.number().int().min(1).safeParse(form.get('runNo'));
  if (!runNo.success) return { error: 'That run could not be found.' };
  let id: string;
  try {
    id = await withTenant(appDb(), tenant, async (tx) => {
      const run = await labRunByNo(tx, runNo.data);
      const o = run?.objective;
      const source = o?.source;
      if (!run || !o || source?.kind !== 'event') throw new Error('not an event run');
      const accountId = await preferredLegAccountId(tx);
      if (!accountId) throw new Error('no account');
      const ids: Record<string, string> = {};
      for (const s of [source.on, source.watch])
        if (s.kind === 'named') {
          const inst = await instrumentForSymbol(tx, s.symbol);
          if (inst) ids[s.symbol] = inst.id;
        }
      const definition = labEventStrategy({
        source,
        window: labWinBars(o.win),
        period: o.period ?? 'day',
        accountId,
        ids,
      });
      const created = await createStrategy(tx, tenant.userId, {
        name: `Run ${runNo.data}: event on ${labEventOnWords(source.on)}`.slice(0, 120),
        description: `Made from Pattern Lab run ${runNo.data}: the event as the Entry, ${labEventWatchWords(source.on, source.watch)}, held ${labWinBars(o.win)} ${({ day: 'sessions', '1h': 'hours', '5m': '5-minute bars', '1m': 'minutes' } as const)[o.period ?? 'day']}.`,
        definition,
      });
      return created.id;
    });
  } catch (e) {
    const m = e instanceof Error ? e.message : '';
    if (m === 'no account')
      return { error: 'Add a paper account first: a strategy’s legs need one.' };
    if (m === 'not an event run') return { error: 'That run could not be found.' };
    return { error: 'The strategy could not be made.' };
  }
  redirect(`/strategy-lab/${id}`);
}

export type SavedEventState = { error?: string; done?: boolean };

/**
 * Saves a finished event run's event (design v3 §7, step 4, N974): frozen with the server's time,
 * its definition and the code version that judged it, once. The definition comes from the run,
 * never from the form.
 */
export async function saveEventAction(
  _prev: SavedEventState,
  form: FormData,
): Promise<SavedEventState> {
  const tenant = await requireAdmin();
  const runNo = z.coerce.number().int().min(1).safeParse(form.get('runNo'));
  if (!runNo.success) return { error: 'That run could not be found.' };
  try {
    const run = await withTenant(appDb(), tenant, (tx) => labRunByNo(tx, runNo.data));
    const o = run?.objective;
    const source = o?.source;
    if (!run || !o || source?.kind !== 'event' || run.status !== 'done')
      return { error: 'Only a finished event run can be saved.' };
    const stored = await readResearch(() => researchFor(tenant)((tx) => labRunResult(tx, run.id)));
    const result = stored?.result;
    if (!result || !isLabEventResult(result))
      return { error: 'The run’s result could not be read.' };
    const period = o.period ?? 'day';
    await withTenant(appDb(), tenant, (tx) =>
      saveLabEvent(tx, {
        runId: run.id,
        family: labEventFamily(source, period),
        engine: result.engine,
        definition: {
          source,
          period,
          win: o.win,
          costs: o.costs,
          searchFrom: o.searchFrom,
          searchTo: o.searchTo,
          lockbox: { from: run.lockbox.from, to: run.lockbox.to },
        },
      }),
    );
  } catch {
    return { error: 'The event could not be saved.' };
  }
  revalidatePath(`/pattern-lab/runs/${runNo.data}`);
  return { done: true };
}

/**
 * Opens the lockbox for a saved event's family, once (v3 §6): the database refuses while the
 * lockbox holds fewer than 30 events, and a second opening for the same family.
 */
export async function openEventLockboxAction(
  _prev: SavedEventState,
  form: FormData,
): Promise<SavedEventState> {
  const tenant = await requireAdmin();
  const id = z.uuid().safeParse(form.get('savedEventId'));
  const runNo = z.coerce.number().int().min(1).safeParse(form.get('runNo'));
  if (!id.success || !runNo.success) return { error: 'That saved event could not be found.' };
  try {
    await withTenant(appDb(), tenant, (tx) => openLabEventLockbox(tx, id.data));
  } catch (e) {
    const message = (e as { cause?: { message?: string } }).cause?.message ?? '';
    return {
      error: /already been opened/.test(message)
        ? 'This family’s lockbox has already been opened.'
        : /fewer than 30/.test(message)
          ? 'The lockbox stays closed while it holds fewer than 30 events.'
          : 'The lockbox could not be opened.',
    };
  }
  revalidatePath(`/pattern-lab/runs/${runNo.data}`);
  return { done: true };
}

/**
 * The ladder (design v3 §7, step 4, N975): a new run of the same event that also works it out at
 * neighbouring settings, side by side; the tally counts it as a few tries.
 */
export async function requestLadderAction(
  _prev: SavedEventState,
  form: FormData,
): Promise<SavedEventState> {
  const tenant = await requireAdmin();
  const runNo = z.coerce.number().int().min(1).safeParse(form.get('runNo'));
  if (!runNo.success) return { error: 'That run could not be found.' };
  if (!(await hostOnline(tenant)))
    return { error: 'The ML host is offline, so a run can’t start now.' };
  let next: number;
  try {
    next = await withTenant(appDb(), tenant, async (tx) => {
      const run = await labRunByNo(tx, runNo.data);
      const source = run?.objective.source;
      if (!run || source?.kind !== 'event' || source.ladder) throw new Error('not an event run');
      const objective = LabObjective.parse({
        ...run.objective,
        source: { ...source, ladder: true },
      });
      const queued = await requestLabRun(tx, {
        objective,
        lockbox: { from: LAB_LOCKBOX_FIRST_DAY, to: lastClosedDay(Date.now()) },
        seed: randomInt(0, 2_147_483_647),
        trialCap: LAB_TRIAL_CAP,
        maxConditions: LAB_MAX_CONDITIONS,
      });
      return queued.runNo;
    });
  } catch {
    return { error: 'The ladder could not be queued. Please try again.' };
  }
  revalidatePath('/pattern-lab/discovery');
  redirect(`/pattern-lab/runs/${next}`);
}
