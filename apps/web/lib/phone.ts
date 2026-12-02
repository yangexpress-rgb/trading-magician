'use client';

import { useSyncExternalStore } from 'react';

/**
 * The phone variant (mobile cockpit brief v0.2 §2.1), for code: the same
 * query as the `phone:` CSS variant in app/globals.css. Phone-only parts mount
 * only while it matches, so on the desktop they are absent, not hidden: they
 * fetch nothing and open no live connection.
 */
export const PHONE_QUERY = '(max-width: 767.98px), (pointer: coarse) and (max-height: 500px)';

/** True in a browser whose screen is a phone's now. */
export function isPhone(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches;
}

function subscribe(onChange: () => void): () => void {
  const list = window.matchMedia(PHONE_QUERY);
  list.addEventListener('change', onChange);
  return () => list.removeEventListener('change', onChange);
}

/** Whether the phone variant matches; false on the server and before hydration. */
export function usePhone(): boolean {
  return useSyncExternalStore(subscribe, isPhone, () => false);
}
