'use client';

import { PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { NavLink } from '@/components/nav-link';

/**
 * The Patterns section's tabs (N755; tabs spec v1, 2026-12-19): Daily outlook,
 * Discovery and the Theory Library, under the title "Patterns", the sidebar's
 * name for the section (N753). Daily outlook keeps /pattern-lab so existing
 * links and the default landing still work; Discovery is /pattern-lab/discovery
 * and also lights up on a run's page and on New discovery run.
 */
export const PATTERNS_SECTIONS: readonly {
  href: string;
  label: string;
  exact?: boolean;
  also?: readonly string[];
}[] = [
  { href: '/pattern-lab', label: 'Daily outlook', exact: true },
  {
    href: '/pattern-lab/discovery',
    label: 'Discovery',
    also: ['/pattern-lab/new', '/pattern-lab/runs'],
  },
  { href: '/library', label: 'Theory Library' },
  // N909: what is set up in the system, where and when (owner only; spec patterns_setup_tab_spec_v1).
  { href: '/pattern-lab/setup', label: 'Setup' },
];

/**
 * Wraps every Patterns page. A section's own page (Daily outlook, Discovery or
 * the Library list) draws the tabs itself, as its heading (N484); pages below a section
 * (a run, a theory) keep the tabs above their own heading.
 */
export function PatternsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const sectionPage = PATTERNS_SECTIONS.some((s) => s.href === pathname);
  return (
    <>
      {!sectionPage && <PatternsNav />}
      {children}
    </>
  );
}

/**
 * The Patterns tabs. On a section's own page they are its heading
 * (`heading`, N484), with the page's buttons at the right end of the row.
 */
export function PatternsNav({
  heading = false,
  actions,
}: {
  heading?: boolean;
  actions?: ReactNode;
} = {}) {
  return (
    <PageTabs title={heading ? 'Patterns' : undefined} label="Patterns" actions={actions}>
      {PATTERNS_SECTIONS.map((s) => (
        <li key={s.href}>
          <NavLink
            href={s.href}
            exact={s.exact}
            also={s.also}
            className={pageTabClass}
            activeClassName={pageTabActiveClass}
          >
            {s.label}
          </NavLink>
        </li>
      ))}
    </PageTabs>
  );
}
