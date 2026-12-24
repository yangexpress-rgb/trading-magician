import type { BacktestRunnerStatus } from '@tm/db';

/**
 * N817: the Mac Studio's last contact and commit, in one plain line, for Settings. The Studio
 * is the ML host's pairing; it reads offline after 35 minutes without contact.
 */
export function studioContactText(
  status: BacktestRunnerStatus,
  when: (iso: string) => string,
): string {
  const studio = status.studio;
  if (!studio) return 'Mac Studio: no computer is the ML host yet.';
  const contact = studio.contactAt
    ? `last contact ${when(studio.contactAt)}`
    : 'not in contact yet';
  // A pairing nobody named yet keeps the default name (COMPANION_CONNECTION_NAME).
  const plain = ['Local research companion', 'Mac Studio'].includes(studio.name);
  const name = plain ? '' : ` (${studio.name})`;
  const commit = studio.commit ? `commit ${studio.commit.slice(0, 8)}` : 'commit not known';
  return `Mac Studio${name}: ${studio.online ? 'online' : 'offline'}, ${contact}, ${commit}.`;
}
