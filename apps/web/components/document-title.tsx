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
 * page is shown.
 */
export function DocumentTitle({ title }: { title: string }) {
  useEffect(() => {
    const wanted = `${title} · Trading Magician`;
    const apply = () => {
      if (document.title !== wanted) document.title = wanted;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [title]);
  return null;
}
