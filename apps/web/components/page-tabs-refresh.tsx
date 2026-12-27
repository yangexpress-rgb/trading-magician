'use client';

import { useEffect } from 'react';

/**
 * A plain click on the tab that is already open in a page's tab row
 * (`PageTabs`, marked `data-page-tabs`) reloads the page, as Cmd+R does
 * (N908, owner 2026-12-27). The address stays as it is, filters included.
 * A click on another tab goes there as before, and every page is drawn from
 * fresh data on arrival. Cmd/Ctrl/Shift/Alt and middle clicks are left alone,
 * so opening a tab in a new window or app tab still works.
 */
export function PageTabsRefresh() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!(a instanceof HTMLAnchorElement) || !a.closest('[data-page-tabs]')) return;
      if (a.target && a.target !== '_self') return;
      const to = new URL(a.href, window.location.href);
      if (to.origin !== window.location.origin || to.pathname !== window.location.pathname) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      window.location.reload();
    };
    // Capture, so this runs before Next's link takes the click.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);
  return null;
}
