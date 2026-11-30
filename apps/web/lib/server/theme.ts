import 'server-only';
import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { asTheme, type Theme } from '../theme';
import { auth } from './auth';
import { getProfile } from './profile';
import { requireTenant } from './session';

/**
 * The signed-in person's colour theme (N454), or following the computer when
 * nobody is signed in. Read by the root layout so every page, the desktop
 * app's tab bar included, opens in the chosen theme without a flash.
 */
export async function currentTheme(): Promise<Theme> {
  try {
    const session = await auth().api.getSession({ headers: await headers() });
    if (!session) return 'system';
    return asTheme((await getProfile(await requireTenant())).theme);
  } catch (error) {
    unstable_rethrow(error);
    // A theme must never stop a page from rendering.
    return 'system';
  }
}
