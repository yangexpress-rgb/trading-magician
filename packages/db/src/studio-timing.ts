import {
  readStudioTiming,
  STUDIO_TIMING_DEFAULTS,
  StudioTiming,
  timingProblems,
  type StudioTiming as Timing,
} from '@tm/domain';
import { eq, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { studioTiming } from './schema';
import { recordSetupChange } from './setup';

/**
 * The Studio's job times (N949, ADR 0239): read for Patterns › Setup and for the companion's hello,
 * set by the owner on the Setup tab. A missing row, or one that no longer passes the limits, reads
 * as the defaults.
 */

export interface StudioTimingState {
  timing: Timing;
  /** When the owner last saved it; null while the defaults stand. */
  changedAt: string | null;
}

export async function readStudioTimingRow(tx: Transaction): Promise<StudioTimingState> {
  const [row] = await tx
    .select({ timing: studioTiming.timing, changedAt: studioTiming.changedAt })
    .from(studioTiming)
    .where(eq(studioTiming.id, 1));
  return {
    timing: row ? readStudioTiming(row.timing) : STUDIO_TIMING_DEFAULTS,
    changedAt: row ? row.changedAt.toISOString() : null,
  };
}

export class StudioTimingRefused extends Error {
  override name = 'StudioTimingRefused';
  constructor(readonly problems: string[]) {
    super(problems.join(' '));
  }
}

const NAMES: Record<keyof Timing, string> = {
  eveningAt: 'timing.evening',
  nightAt: 'timing.night',
  intradayUntil: 'timing.intraday_until',
  discoverySlots: 'timing.discovery_slots',
};

/**
 * The owner's save (a platform admin). Refused, with the reasons, when it breaks a limit; each
 * changed time is noted in the audit log and in Setup's recent changes.
 */
export async function setStudioTiming(
  tx: Transaction,
  userId: string,
  input: unknown,
  now: Date = new Date(),
): Promise<Timing> {
  const parsed = StudioTiming.safeParse(input);
  if (!parsed.success)
    throw new StudioTimingRefused(['Each time is HH:MM; discovery runs 1 to 4.']);
  const next = parsed.data;
  const problems = timingProblems(next);
  if (problems.length) throw new StudioTimingRefused(problems);
  const before = (await readStudioTimingRow(tx)).timing;
  await tx.execute(sql`select set_studio_timing(${JSON.stringify(next)}::jsonb)`);
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'setup.studio_timing_changed',
    resourceType: 'studio_timing',
    context: { from: before, to: next },
  });
  for (const key of Object.keys(NAMES) as (keyof Timing)[]) {
    if (before[key] === next[key]) continue;
    await recordSetupChange(tx, {
      at: now.toISOString(),
      kind: 'switch',
      what: NAMES[key],
      from: String(before[key]),
      to: String(next[key]),
    });
  }
  return next;
}
