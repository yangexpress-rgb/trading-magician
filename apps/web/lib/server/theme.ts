import 'server-only';
import { cache } from 'react';
import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { asPhoneAppearance, type PhoneAppearance } from '../phone-appearance';
import { asTextStyle, type TextStyle } from '../text-style';
import { asTheme, type Theme } from '../theme';
import { auth } from './auth';
import { getProfile } from './profile';
import { requireTenant } from './session';

export interface Appearance {
  theme: Theme;
  textStyle: TextStyle;
  /** The phone's own theme and text settings (N546). */
  phone: PhoneAppearance;
}

const NORMAL: Appearance = { theme: 'system', textStyle: {}, phone: { textStyle: {} } };

/**
 * The signed-in person's colour theme (N454), fonts, text sizes and colours
 * (N455, N545) and the phone's own appearance (N546),
 * or the normal look when nobody is signed in. Read by the root layout so
 * every page, the desktop app's tab bar included, opens in them without a flash.
 */
export const currentAppearance = cache(async (): Promise<Appearance> => {
  try {
    const session = await auth().api.getSession({ headers: await headers() });
    if (!session) return NORMAL;
    const profile = await getProfile(await requireTenant());
    return {
      theme: asTheme(profile.theme),
      textStyle: asTextStyle(profile.textStyle),
      phone: asPhoneAppearance(profile.phoneAppearance),
    };
  } catch (error) {
    unstable_rethrow(error);
    // Appearance must never stop a page from rendering.
    return NORMAL;
  }
});

export async function currentTheme(): Promise<Theme> {
  return (await currentAppearance()).theme;
}
