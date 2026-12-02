'use client';

import { cx, PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { researchTabCookie, researchTabOf } from '@/lib/research-tab';

const TOOLS = [
  { href: '/research/watch-list', label: 'Watch list' },
  { href: '/research', label: 'Price charts' },
  { href: '/research/screener', label: 'Stock screener' },
  { href: '/research/deals', label: 'Deals' },
  { href: '/research/patterns', label: 'Patterns' },
  // Sentiment series, CNN's Fear & Greed Index first (N498, ADR 0140).
  { href: '/research/sentiment', label: 'Sentiment' },
];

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
    <PageTabs title="Quantitative Research" label="Tools">
      {TOOLS.map((t) => {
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
