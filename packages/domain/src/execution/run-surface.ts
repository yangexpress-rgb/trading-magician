/**
 * Where a person's run action came from (N672, ADR 0186): the web app in a
 * browser, the installed app, or another client, on which kind of device, and
 * a short client description such as "Safari on iPhone". Kept on the action's
 * audit record and shown in the status history and the Audit log. Coarse on
 * purpose: no IP address, no full user agent (§16.2).
 */
export type RunSurface = 'web' | 'installed_app' | 'other_client';
export type RunDevice = 'phone' | 'tablet' | 'desktop';

export interface RunSurfaceDetail {
  surface: RunSurface;
  device: RunDevice | null;
  /** "Chrome on Linux", "Safari on iPhone", or the first word of another client's agent. */
  client: string;
}

/** The header the app's own pages send with every /api/v1 call. */
export const CLIENT_HEADER = 'x-tm-client';
/** `installed` when the page runs in the installed app's window, else `browser`. */
export const DISPLAY_HEADER = 'x-tm-display';

function osOf(ua: string): string | null {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows NT/.test(ua)) return 'Windows';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return null;
}

function browserOf(ua: string): string | null {
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'Firefox';
  if (/Chrome\/|CriOS\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return null;
}

function deviceOf(ua: string): RunDevice | null {
  if (/iPad|Tablet/.test(ua)) return 'tablet';
  if (/iPhone|Mobile|Android/.test(ua)) return 'phone';
  if (/Windows NT|Macintosh|Linux|CrOS/.test(ua)) return 'desktop';
  return null;
}

/** "Chrome on Linux", "Safari on iPhone"; another client's first word, e.g. "curl/8.5.0". */
export function describeClient(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? '').trim();
  if (!ua) return 'unknown client';
  const browser = browserOf(ua);
  const os = osOf(ua);
  if (browser && os) return `${browser} on ${os}`;
  return (ua.split(/\s+/)[0] ?? ua).slice(0, 60);
}

/**
 * The surface of one request. Only the app's own pages send the client header,
 * so a request without it came through another client, whatever its agent says.
 */
export function runSurfaceOf(request: {
  userAgent: string | null | undefined;
  client: string | null | undefined;
  display: string | null | undefined;
}): RunSurfaceDetail {
  const ua = request.userAgent ?? '';
  const fromApp = request.client === 'web';
  return {
    surface: !fromApp ? 'other_client' : request.display === 'installed' ? 'installed_app' : 'web',
    device: deviceOf(ua),
    client: describeClient(ua),
  };
}

const SURFACE_WORDS: Record<RunSurface, string> = {
  web: 'Web app',
  installed_app: 'Installed app',
  other_client: 'Another client',
};

/** "Web app on desktop (Chrome on Linux)", "Installed app on phone (Safari on iPhone)". */
export function surfaceText(detail: Partial<RunSurfaceDetail> | null | undefined): string {
  if (!detail?.surface || !(detail.surface in SURFACE_WORDS)) return 'surface not recorded';
  const where = detail.device ? ` on ${detail.device}` : '';
  const client = detail.client ? ` (${detail.client})` : '';
  return `${SURFACE_WORDS[detail.surface]}${where}${client}`;
}

/** "Yong (U0001)"; a member the reader cannot see is named by ID alone. */
export function personText(name: string | null | undefined, code: string | null | undefined) {
  if (name && code) return `${name} (${code})`;
  if (name) return name;
  if (code) return `member ${code}`;
  return 'a member';
}
