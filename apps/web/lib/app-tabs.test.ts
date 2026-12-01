import { describe, expect, it } from 'vitest';
import {
  homeTab,
  MAX_TABS,
  opensNewTab,
  readStoredTabs,
  onHomePage,
  tabPath,
  tabTitle,
} from './app-tabs';

const ORIGIN = 'https://app.example';

describe('tabPath', () => {
  it('keeps in-app paths with query and hash', () => {
    expect(tabPath('/orders?status=open#x', ORIGIN)).toBe('/orders?status=open#x');
    expect(tabPath(`${ORIGIN}/research`, ORIGIN)).toBe('/research');
  });
  it('refuses other sites, the tab host and API routes', () => {
    expect(tabPath('https://evil.example/orders', ORIGIN)).toBeNull();
    expect(tabPath('//evil.example/x', ORIGIN)).toBeNull();
    expect(tabPath('/tabs', ORIGIN)).toBeNull();
    expect(tabPath('/tabs?open=/orders', ORIGIN)).toBeNull();
    expect(tabPath('/api/health', ORIGIN)).toBeNull();
    expect(tabPath('javascript:alert(1)', ORIGIN)).toBeNull();
  });
});

describe('tabTitle', () => {
  it('drops the app name suffix', () => {
    expect(tabTitle('Orders · Trading Magician')).toBe('Orders');
    expect(tabTitle('')).toBe('Trading Magician');
  });
});

describe('readStoredTabs', () => {
  it('restores valid tabs and drops bad ones', () => {
    const raw = JSON.stringify({
      urls: ['/orders', 'https://evil.example/', 7, '/research'],
      active: 1,
    });
    expect(readStoredTabs(raw, ORIGIN)).toEqual({ urls: ['/orders', '/research'], active: 1 });
  });
  it('falls back on bad input', () => {
    expect(readStoredTabs(null, ORIGIN)).toBeNull();
    expect(readStoredTabs('not json', ORIGIN)).toBeNull();
    expect(readStoredTabs(JSON.stringify({ urls: [] }), ORIGIN)).toBeNull();
    expect(readStoredTabs(JSON.stringify({ urls: ['/a'], active: 5 }), ORIGIN)).toEqual({
      urls: ['/a'],
      active: 0,
    });
  });
  it('keeps at most MAX_TABS', () => {
    const urls = Array.from({ length: MAX_TABS + 5 }, (_, i) => `/p${i}`);
    expect(readStoredTabs(JSON.stringify({ urls, active: 0 }), ORIGIN)?.urls).toHaveLength(
      MAX_TABS,
    );
  });
});

describe('opensNewTab', () => {
  const base = { metaKey: false, ctrlKey: false, button: 0, target: null };
  it('opens a tab on Cmd/Ctrl-click, middle-click or target=_blank', () => {
    expect(opensNewTab(base)).toBe(false);
    expect(opensNewTab({ ...base, metaKey: true })).toBe(true);
    expect(opensNewTab({ ...base, ctrlKey: true })).toBe(true);
    expect(opensNewTab({ ...base, button: 1 })).toBe(true);
    expect(opensNewTab({ ...base, target: '_blank' })).toBe(true);
  });
});

describe('onHomePage (N466)', () => {
  it('matches exact main pages, ignoring query and hash', () => {
    expect(onHomePage('/orders', ['/orders'])).toBe(true);
    expect(onHomePage('/orders?status=open#x', ['/orders'])).toBe(true);
    expect(onHomePage('/library', ['/strategy-lab', '/library', '/sharing'])).toBe(true);
  });
  it('does not count detail pages below an exact main page', () => {
    expect(onHomePage('/strategy-lab/abc', ['/strategy-lab', '/library'])).toBe(false);
    expect(onHomePage('/orders-archive', ['/orders'])).toBe(false);
    expect(onHomePage('/orders', [''])).toBe(false);
  });
  it('counts every page below a /* main page', () => {
    expect(onHomePage('/settings', ['/settings/*'])).toBe(true);
    expect(onHomePage('/settings/profile', ['/settings/*'])).toBe(true);
    expect(onHomePage('/settings-x', ['/settings/*'])).toBe(false);
    expect(onHomePage('/x', ['/*'])).toBe(false);
  });
});

describe('homeTab (N466)', () => {
  const tab = (id: string, url: string) => ({ id, url });
  const tabs = [tab('a', '/strategy-lab/123'), tab('b', '/orders'), tab('c', '/strategy-lab')];
  const lab = ['/strategy-lab', '/library', '/sharing'];
  it('brings back the Lab list tab from a strategy tab', () => {
    expect(homeTab(tabs, lab, 'a')).toBe('c');
  });
  it('prefers the active tab when it is on a main page', () => {
    expect(homeTab([...tabs, tab('d', '/library')], lab, 'd')).toBe('d');
  });
  it('returns null when only detail pages are open', () => {
    expect(homeTab([tab('a', '/strategy-lab/123')], lab, 'a')).toBeNull();
    expect(homeTab(tabs, ['/performance'], 'a')).toBeNull();
  });
});
