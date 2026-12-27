'use client';

import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import {
  type AppTab,
  DEFAULT_TAB_PATH,
  MAX_TABS,
  TABS_STORAGE_KEY,
  opensNewTab,
  readStoredTabs,
  homeTab,
  TAB_HOME_ATTR,
  tabPath,
  tabTitle,
} from '@/lib/app-tabs';
import { isPhone } from '@/lib/phone';

let nextId = 0;
const newTab = (url: string): AppTab => ({ id: `t${++nextId}`, src: url, url, title: 'Loading…' });

function initialTabs(open: string | null): { tabs: AppTab[]; active: string } {
  const origin = window.location.origin;
  let stored = null;
  try {
    stored = readStoredTabs(window.localStorage.getItem(TABS_STORAGE_KEY), origin);
  } catch {
    // Storage blocked: start fresh.
  }
  const tabs = (stored?.urls ?? []).map(newTab);
  let active = tabs[stored?.active ?? 0]?.id;
  const wanted = open ? tabPath(open, origin) : null;
  if (wanted) {
    const existing = tabs.find((t) => t.url === wanted);
    if (existing) active = existing.id;
    else {
      const t = newTab(wanted);
      if (tabs.length >= MAX_TABS) tabs.shift();
      tabs.push(t);
      active = t.id;
    }
  }
  if (tabs.length === 0) {
    const t = newTab(DEFAULT_TAB_PATH);
    tabs.push(t);
    active = t.id;
  }
  return { tabs, active: active ?? tabs[0]?.id ?? '' };
}

/**
 * The installed app's tab bar (N253, ADR 0089). Each tab is a same-origin
 * frame running the normal app, so a tab keeps its page and state while
 * another is shown, as browser tabs do. Cmd/Ctrl-click, middle-click and
 * target="_blank" on in-app links open new tabs; so does right-click (N258).
 * Sidebar links bring back a tab already on their section's main page (N466).
 */
export function TabHost({ open }: { open: string | null }) {
  const [state, setState] = useState<{ tabs: AppTab[]; active: string } | null>(null);
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  // Read by the frames' click listeners, which are wired once per frame.
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    // Phones skip the tab host (mobile cockpit §2.1): the page itself, or Home.
    if (isPhone()) {
      const target = open ? tabPath(open, window.location.origin) : null;
      window.location.replace(target ?? '/home');
      return;
    }
    setState(initialTabs(open));
  }, [open]);

  const openTab = useCallback((url: string, activate: boolean) => {
    setState((s) => {
      if (!s || s.tabs.length >= MAX_TABS) return s;
      const t = newTab(url);
      const i = s.tabs.findIndex((x) => x.id === s.active);
      const tabs = [...s.tabs.slice(0, i + 1), t, ...s.tabs.slice(i + 1)];
      return { tabs, active: activate ? t.id : s.active };
    });
  }, []);

  /**
   * For a sidebar link (N466): the id of the open tab on one of its main pages,
   * or null when none is (or the link is not a sidebar link). Reads each
   * frame's address now, as the tab list only catches up every 700 ms.
   */
  const tabForSection = useCallback((a: HTMLAnchorElement): string | null => {
    const s = stateRef.current;
    const home = a.getAttribute(TAB_HOME_ATTR)?.split(' ').filter(Boolean);
    if (!s || !home?.length) return null;
    const live = s.tabs.map((t) => {
      try {
        const href = frames.current.get(t.id)?.contentWindow?.location.href;
        return { id: t.id, url: (href && tabPath(href, window.location.origin)) || t.url };
      } catch {
        return t;
      }
    });
    return homeTab(live, home, s.active);
  }, []);

  const activateTab = useCallback((id: string) => {
    setState((s) => (s && s.tabs.some((t) => t.id === id) ? { ...s, active: id } : s));
  }, []);

  const closeTab = useCallback((id: string) => {
    setState((s) => {
      if (!s) return s;
      const i = s.tabs.findIndex((t) => t.id === id);
      const tabs = s.tabs.filter((t) => t.id !== id);
      if (tabs.length === 0) {
        const t = newTab(DEFAULT_TAB_PATH);
        return { tabs: [t], active: t.id };
      }
      const active =
        s.active === id ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? s.active) : s.active;
      return { tabs, active };
    });
  }, []);

  // Remember the open tabs for the next launch.
  useEffect(() => {
    if (!state) return;
    try {
      window.localStorage.setItem(
        TABS_STORAGE_KEY,
        JSON.stringify({
          urls: state.tabs.map((t) => t.url),
          active: state.tabs.findIndex((t) => t.id === state.active),
        }),
      );
    } catch {
      // Storage blocked: tabs just are not remembered.
    }
  }, [state]);

  // Follow each frame's address and title, including client-side navigation.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setState((s) => {
        if (!s) return s;
        let changed = false;
        const tabs = s.tabs.map((t) => {
          const w = frames.current.get(t.id)?.contentWindow;
          if (!w) return t;
          try {
            const url = tabPath(w.location.href, window.location.origin) ?? t.url;
            const title = tabTitle(w.document.title);
            if (url === t.url && title === t.title) return t;
            changed = true;
            return { ...t, url, title };
          } catch {
            return t;
          }
        });
        return changed ? { ...s, tabs } : s;
      });
    }, 700);
    return () => window.clearInterval(timer);
  }, []);

  const activeTab = state?.tabs.find((t) => t.id === state.active);
  useEffect(() => {
    document.title = activeTab ? `${activeTab.title} · Trading Magician` : 'Trading Magician';
  }, [activeTab]);

  /** Opens in-app links as tabs when asked to (modifier keys, middle button, target=_blank). */
  const wireFrame = useCallback(
    (frame: HTMLIFrameElement) => {
      const win = frame.contentWindow as (Window & { __tmWired?: boolean }) | null;
      if (!win || win.__tmWired) return;
      win.__tmWired = true;
      /** The in-app link under the pointer, or null (other sites keep the browser's handling). */
      const linkPath = (
        e: globalThis.MouseEvent,
      ): { a: HTMLAnchorElement; path: string } | null => {
        const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
        if (!a || a.hasAttribute('download')) return null;
        const path = tabPath(a.href, window.location.origin);
        return path ? { a, path } : null;
      };
      // Listeners sit on the frame's window in the capture phase, the first place a
      // page can see an event, so browser add-ons that act on link clicks further
      // down (such as one that opens right-clicked links in a browser tab) never
      // get them (N259).
      const onClick = (e: globalThis.MouseEvent) => {
        if (e.button !== 0 && e.button !== 1) return;
        const hit = linkPath(e);
        if (!hit) return;
        const { a, path } = hit;
        const target = a.target || null;
        const forced = e.metaKey || e.ctrlKey || e.button === 1;
        // A sidebar link brings back the tab already on one of its section's
        // main pages (N466) instead of opening another or loading the page a
        // second time. With none open, the link works as usual. Cmd/Ctrl and
        // middle-click still open a new tab.
        const existing = forced ? null : tabForSection(a);
        if (existing && existing !== stateRef.current?.active) {
          e.preventDefault();
          e.stopImmediatePropagation();
          activateTab(existing);
          return;
        }
        if (!opensNewTab({ metaKey: e.metaKey, ctrlKey: e.ctrlKey, button: e.button, target }))
          return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (existing) return;
        // Like a browser: a plain new-window link opens in front; Cmd/Ctrl-click behind.
        openTab(path, target === '_blank' && !e.metaKey && !e.ctrlKey && e.button === 0);
      };
      // Right-click on an in-app link opens it in a new tab in front (N258), as
      // Yong uses right-click in the browser; Shift-right-click keeps the menu.
      const onContextMenu = (e: globalThis.MouseEvent) => {
        if (e.shiftKey) return;
        const hit = linkPath(e);
        if (!hit) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        // A sidebar link brings back the tab on its section's main page (N466).
        const existing = tabForSection(hit.a);
        if (existing) activateTab(existing);
        else openTab(hit.path, true);
      };
      // Middle and right button presses on in-app links stay with the app too.
      const onButton = (e: globalThis.MouseEvent) => {
        if (e.button === 0 || (e.button === 2 && e.shiftKey)) return;
        if (linkPath(e)) e.stopImmediatePropagation();
      };
      win.addEventListener('click', onClick, true);
      win.addEventListener('auxclick', onClick, true);
      win.addEventListener('contextmenu', onContextMenu, true);
      win.addEventListener('auxclick', onButton, true);
      win.addEventListener('mousedown', onButton, true);
      win.addEventListener('mouseup', onButton, true);
      win.addEventListener('pointerdown', onButton, true);
      win.addEventListener('pointerup', onButton, true);
    },
    [openTab, tabForSection, activateTab],
  );

  if (!state) return <div className="h-screen bg-canvas" />;

  const full = state.tabs.length >= MAX_TABS;
  const onTabMouseUp = (e: MouseEvent, id: string) => {
    if (e.button === 1) closeTab(id);
  };

  return (
    <div className="flex h-screen flex-col bg-canvas">
      <div className="flex shrink-0 items-end gap-1 overflow-x-auto border-b border-line bg-surface-2 px-2 pt-1.5">
        <div role="tablist" aria-label="Open tabs" className="flex min-w-0 items-end gap-1">
          {state.tabs.map((t) => {
            const selected = t.id === state.active;
            return (
              <div
                key={t.id}
                className={`group flex max-w-[220px] min-w-[120px] items-center rounded-t-md border border-b-0 text-sm ${
                  selected
                    ? 'border-line bg-canvas font-medium text-ink'
                    : 'border-transparent text-ink-muted hover:bg-surface hover:text-ink'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`tabpanel-${t.id}`}
                  title={t.title}
                  // A click on the tab already in front reloads it, as Cmd+R does (N908).
                  onClick={() =>
                    selected
                      ? frames.current.get(t.id)?.contentWindow?.location.reload()
                      : setState({ ...state, active: t.id })
                  }
                  onMouseUp={(e) => onTabMouseUp(e, t.id)}
                  className="min-w-0 flex-1 truncate py-1.5 pr-1 pl-3 text-left"
                >
                  {t.title}
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${t.title}`}
                  title="Close tab"
                  onClick={() => closeTab(t.id)}
                  className="mr-1 rounded px-1.5 text-ink-muted hover:bg-surface-2 hover:text-ink"
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          aria-label="New tab"
          title={full ? `Up to ${MAX_TABS} tabs` : 'New tab'}
          disabled={full}
          onClick={() => openTab(DEFAULT_TAB_PATH, true)}
          className="mb-1 rounded px-2 py-0.5 text-lg leading-none text-ink-muted hover:bg-surface hover:text-ink disabled:opacity-40"
        >
          +
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        {state.tabs.map((t) => {
          const selected = t.id === state.active;
          return (
            <iframe
              key={t.id}
              id={`tabpanel-${t.id}`}
              role="tabpanel"
              title={t.title}
              // The first address only; later navigation happens inside the frame.
              src={t.src}
              ref={(el) => {
                if (el) frames.current.set(t.id, el);
                else frames.current.delete(t.id);
              }}
              onLoad={(e) => wireFrame(e.currentTarget)}
              // Hidden tabs keep their size so charts need no re-layout when shown.
              className={`absolute inset-0 h-full w-full border-0 ${selected ? '' : 'invisible'}`}
              aria-hidden={!selected}
              inert={!selected}
              tabIndex={selected ? 0 : -1}
            />
          );
        })}
      </div>
    </div>
  );
}
