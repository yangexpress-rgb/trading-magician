'use client';

import { cx, PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { researchTabCookie, researchTabOf } from '@/lib/research-tab';

/** Quantitative Research's tools; the phone's More lists them one by one (N553). */
export const RESEARCH_TOOLS = [
  { href: '/research/watch-list', label: 'Watch list' },
  { href: '/research', label: 'Price charts' },
  // The two-sided option chain (N563, ADR 0155).
  { href: '/research/options', label: 'Option chain' },
  { href: '/research/screener', label: 'Stock screener' },
  // Alpaca's most active and top movers lists (N665, ADR 0181).
  { href: '/research/movers', label: 'Movers' },
  { href: '/research/deals', label: 'Deals' },
  { href: '/research/patterns', label: 'Patterns' },
  // Sentiment series, CNN's Fear & Greed Index first (N498, ADR 0140).
  { href: '/research/sentiment', label: 'Sentiment' },
] as const;

/**
 * The tools of Quantitative Research (§11), one page each. The tabs are the
 * page's heading (N484): no title or description above them.
 */
export function ResearchNav() {
  const pathname = usePathname();
  // Remember the tab being viewed, renewed each minute while it stays open (N295).
  useEffect(() => {
    const tab = researchTabOf(pathname);
    if (!tab) return;
    const remember = () => {
      document.cookie = researchTabCookie(tab, Date.now());
    };
    remember();
    const timer = setInterval(remember, 60_000);
    return () => clearInterval(timer);
  }, [pathname]);
  return (
    // On phones, no tab strip: the bottom bar and More name each tool (N553).
    <PageTabs title="Quantitative Research" label="Tools" phoneHideTabs>
      {RESEARCH_TOOLS.map((t) => {
        const active = pathname === t.href;
        return (
          <li key={t.href}>
            <Link
              href={t.href}
              aria-current={active ? 'page' : undefined}
              className={cx(pageTabClass, active && pageTabActiveClass)}
            >
              {t.label}
            </Link>
          </li>
        );
      })}
    </PageTabs>
  );
}
