import type { Database } from './client';
import { notify } from './notifications';
import { platformAdmins } from './schema';
import { withTenant } from './tenant';

/**
 * The local install's evening auto-update (N638, ADR 0170 B1) leaves one
 * notification per platform admin: the commits it moved between and whether
 * it worked. A failed update says which step failed and that the previous
 * version is still running. Written with the owner connection by `tm`.
 */
export interface InstallUpdateResult {
  from: string;
  to: string;
  ok: boolean;
  /** Which step failed: fetch, build, start or the app's health check. */
  step?: string | undefined;
  /** How the update was started. */
  trigger: 'auto' | 'manual';
  at?: Date;
}

const short = (sha: string) => sha.slice(0, 12);

export function installUpdateText(r: InstallUpdateResult): { title: string; body: string } {
  const how = r.trigger === 'auto' ? 'Evening auto-update' : 'Update';
  if (r.ok)
    return {
      title: `${how}: now on ${short(r.to)}`,
      body: `The local install updated from ${short(r.from)} to ${short(r.to)} and is running.`,
    };
  return {
    title: `${how} failed at ${r.step ?? 'an unknown step'}`,
    body:
      `The local install tried ${short(r.from)} → ${short(r.to)} and stopped at ${r.step ?? 'an unknown step'}. ` +
      `It is still running ${short(r.from)}. See deploy/local/update.log, or run ./tm update by hand.`,
  };
}

/** Notifies every platform admin; returns how many were told. */
export async function notifyInstallUpdate(
  owner: Database,
  r: InstallUpdateResult,
): Promise<number> {
  const admins = await owner.select({ userId: platformAdmins.userId }).from(platformAdmins);
  const { title, body } = installUpdateText(r);
  const at = (r.at ?? new Date()).toISOString();
  for (const { userId } of admins)
    await withTenant(owner, { userId }, (tx) =>
      notify(tx, {
        userId,
        kind: 'install_update',
        title,
        body,
        dedupeKey: `install-update:${short(r.to)}:${r.ok ? 'ok' : 'failed'}:${at.slice(0, 16)}`,
      }),
    );
  return admins.length;
}
