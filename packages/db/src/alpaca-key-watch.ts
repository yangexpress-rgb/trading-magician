import { createHash } from 'node:crypto';
import { evaluateRules } from './alert-rules';
import type { Database } from './client';
import { sharedFeedOwner } from './feed-sharing';
import { withTenant } from './tenant';

/**
 * The refused-key alert (N826): once a minute the worker hands over each Alpaca key's traffic,
 * and a key Alpaca refused (401 or 403) on most of its requests opens one incident with one
 * notification for the platform admin, in the app. On 2026-12-24 a regenerated key was
 * refused 1,714 times over two hours with nothing in the app saying so.
 */

export interface KeyMinute {
  /** The key id's last four characters (the full id is never passed). */
  key: string;
  requests: number;
  refused: number;
  /** The busiest routes this minute, for the detail. */
  routes: readonly { route: string; n: number }[];
}

/** One subject per key, from its last four characters. */
export function alpacaKeySubject(last4: string): string {
  const h = createHash('sha256').update(`alpaca-key:${last4}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Judges each key's minute; a key with no requests is judged only when `quiet` lists it. */
export async function checkAlpacaKeys(
  core: Database,
  minute: readonly KeyMinute[],
  now: Date,
  options: { appKey?: string | undefined } = {},
): Promise<{ key: string; band: string | undefined }[]> {
  const owner = await core.transaction((tx) => sharedFeedOwner(tx));
  if (!owner) return [];
  return withTenant(core, { userId: owner }, async (tx) => {
    const out: { key: string; band: string | undefined }[] = [];
    for (const k of minute) {
      const pct = k.requests > 0 ? (100 * k.refused) / k.requests : 0;
      const routes = k.routes
        .slice(0, 3)
        .map((r) => `${r.route} (${r.n})`)
        .join(', ');
      const [judged] = await evaluateRules(
        tx,
        {
          userId: owner,
          scope: 'system',
          subjectId: alpacaKeySubject(k.key),
          label:
            k.key === options.appKey
              ? `Alpaca key ••••${k.key} (the app key)`
              : `Alpaca key ••••${k.key}`,
          link: '/settings/accounts',
          readings: { alpaca_key_refused_pct: pct.toFixed(2) },
          detail:
            k.requests > 0
              ? `Alpaca refused ${k.refused} of ${k.requests} requests with this key in the last minute` +
                `${routes ? `: ${routes}` : ''}. A key regenerated at Alpaca stops working at once; save the new one in the app.`
              : 'No requests with this key in the last minute.',
        },
        'alpaca_traffic',
        now,
      );
      out.push({ key: k.key, band: judged?.band });
    }
    return out;
  });
}
