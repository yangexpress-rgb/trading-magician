import { PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import type { ReactNode } from 'react';
import { NavLink } from '@/components/nav-link';

/** Help's tabs (N701, Yong 2026-12-10): the guide, and Ask AI, which left the sidebar. */
const TABS = [
  { href: '/help', label: 'Help' },
  { href: '/help/ask-ai', label: 'Ask AI' },
];

export default function HelpLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {/* The tabs are the page heading (N484). */}
      <PageTabs title="Help" label="Help sections">
        {TABS.map((t) => (
          <li key={t.href}>
            <NavLink href={t.href} className={pageTabClass} activeClassName={pageTabActiveClass}>
              {t.label}
            </NavLink>
          </li>
        ))}
      </PageTabs>
      {children}
    </>
  );
}
