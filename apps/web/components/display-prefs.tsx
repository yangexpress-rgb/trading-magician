'use client';

import type { DisplayPreferences } from '@tm/domain';
import { createContext, useContext, type ReactNode } from 'react';

/** Until a page passes the signed-in person's own, times read in the profile default. */
export const DEFAULT_DISPLAY_PREFS: DisplayPreferences = {
  timeZone: 'America/New_York',
  locale: 'en-US',
};

const DisplayPrefsContext = createContext<DisplayPreferences>(DEFAULT_DISPLAY_PREFS);

/**
 * The person's Profile time zone and locale for every client component (N676,
 * Yong 2026-12-10): a time on screen is always in the Profile zone, never the
 * computer's or New York's.
 */
export function DisplayPrefsProvider({
  prefs,
  children,
}: {
  prefs: DisplayPreferences;
  children: ReactNode;
}) {
  return <DisplayPrefsContext.Provider value={prefs}>{children}</DisplayPrefsContext.Provider>;
}

export function useDisplayPrefs(): DisplayPreferences {
  return useContext(DisplayPrefsContext);
}
