'use client';

import { cx } from '@tm/ui';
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
  // Sentiment series, CNN's Fear & Greed Index first (N474, ADR 0140).
  { href: '/research/sentiment', label: 'Sentiment' },
];

/** The tools of Quantitative Research (§11), one page each. */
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
    <nav aria-label="Tools" className="mb-6 overflow-x-auto border-b border-line">
      <ul className="flex gap-1">
        {TOOLS.map((t) => {
          const active = pathname === t.href;
          return (
            <li key={t.href}>
              <Link
                href={t.href}
                aria-current={active ? 'page' : undefined}
                className={cx(
                  'block border-b-2 border-transparent px-3 py-2 text-sm whitespace-nowrap text-ink-muted hover:text-ink',
                  active && '!border-accent font-semibold !text-ink',
                )}
              >
                {t.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
