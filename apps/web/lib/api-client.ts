import { createApiClient } from '@tm/contracts';
import { CLIENT_HEADER, DISPLAY_HEADER } from '@tm/domain';

/**
 * Whether the page runs in the installed app's window. Pages inside the
 * installed app's tab host are frames of it, so its top window decides.
 */
function installed(): boolean {
  if (typeof window === 'undefined') return false;
  const standalone = (w: Window) =>
    w.matchMedia?.('(display-mode: standalone)').matches ||
    w.matchMedia?.('(display-mode: tabbed)').matches ||
    (w.navigator as Navigator & { standalone?: boolean }).standalone === true;
  try {
    return standalone(window.top ?? window);
  } catch {
    return standalone(window);
  }
}

/**
 * Browser client for /api/v1; the session cookie travels with same-origin
 * requests. Every call says it comes from the app's own pages, and whether in
 * the installed app, so a person's run actions record their surface (N672).
 */
export const apiClient = createApiClient({
  headers: () => ({
    [CLIENT_HEADER]: 'web',
    [DISPLAY_HEADER]: installed() ? 'installed' : 'browser',
  }),
});
