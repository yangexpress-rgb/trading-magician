'use client';

/**
 * This page, the desktop app's tab bar and every open tab (N253), so an
 * Appearance change shows everywhere at once, before its save finishes.
 */
export function appDocuments(): Document[] {
  const docs: Document[] = [];
  try {
    const top = window.top?.document ?? document;
    docs.push(top);
    for (const frame of top.querySelectorAll('iframe')) {
      if (frame.contentDocument) docs.push(frame.contentDocument);
    }
  } catch {
    // Another origin's frame: only this page changes now, the rest on their next load.
  }
  if (!docs.includes(document)) docs.push(document);
  return docs;
}
