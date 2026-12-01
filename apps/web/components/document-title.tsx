'use client';

import { useEffect } from 'react';

/**
 * Puts a page's own title on the browser tab once it is on screen (N461).
 *
 * Pages whose title needs a database lookup (a strategy's S number and name,
 * N444) can't use an async `generateMetadata`: Next streams that title after
 * the page, so for a moment after each navigation or refresh the document has
 * no `<title>` at all. Those pages export a fixed default title instead, which
 * arrives with the first paint, and render this to replace it. Next may apply
 * that default again after this has run (on a navigation or refresh), so the
 * page's title is put back whenever the document's title changes while the
 * page is shown, and the document gets Next's title back when the page goes
 * (N474).
 */
export function DocumentTitle({ title }: { title: string }) {
  useEffect(() => {
    const wanted = `${title} · Trading Magician`;
    const path = window.location.pathname;
    // The last title Next put on the document while this page was shown.
    let latest: string | null = null;
    const apply = () => {
      if (document.title === wanted) return;
      latest = document.title;
      // Once the address has moved on, the title belongs to the next page.
      if (window.location.pathname !== path) return;
      document.title = wanted;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      // Leaving the page: Next may already have put the next page's title on
      // the document, and this page may have put its own back over it. Hand
      // the document back the title Next gave it, so the browser tab and the
      // desktop app's tab follow the page shown (N474).
      if (latest !== null && document.title === wanted) document.title = latest;
    };
  }, [title]);
  return null;
}
