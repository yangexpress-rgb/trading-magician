import { describe, expect, it } from 'vitest';
import { describeClient, personText, runSurfaceOf, surfaceText } from './run-surface';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
const LINUX_CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

describe('run surface (N672)', () => {
  it('names the browser and system', () => {
    expect(describeClient(IPHONE)).toBe('Safari on iPhone');
    expect(describeClient(LINUX_CHROME)).toBe('Chrome on Linux');
    expect(describeClient('curl/8.5.0')).toBe('curl/8.5.0');
    expect(describeClient(null)).toBe('unknown client');
  });

  it('tells the web app, the installed app and other clients apart', () => {
    expect(runSurfaceOf({ userAgent: LINUX_CHROME, client: 'web', display: 'browser' })).toEqual({
      surface: 'web',
      device: 'desktop',
      client: 'Chrome on Linux',
    });
    expect(runSurfaceOf({ userAgent: IPHONE, client: 'web', display: 'installed' })).toEqual({
      surface: 'installed_app',
      device: 'phone',
      client: 'Safari on iPhone',
    });
    // A browser agent without the app's header is still another client.
    expect(runSurfaceOf({ userAgent: LINUX_CHROME, client: null, display: null }).surface).toBe(
      'other_client',
    );
  });

  it('words it for people', () => {
    expect(
      surfaceText({ surface: 'installed_app', device: 'phone', client: 'Safari on iPhone' }),
    ).toBe('Installed app on phone (Safari on iPhone)');
    expect(surfaceText({ surface: 'other_client', device: null, client: 'curl/8.5.0' })).toBe(
      'Another client (curl/8.5.0)',
    );
    expect(surfaceText(null)).toBe('surface not recorded');
    expect(personText('Yong', 'U0001')).toBe('Yong (U0001)');
    expect(personText(null, 'U0002')).toBe('member U0002');
  });
});
