'use client';

import { PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { NavLink } from '@/components/nav-link';

/**
 * The Patterns section's tabs (N755): Pattern Lab and the Theory Library,
 * under the title "Patterns", the sidebar's name for the section (N753).
 * The URLs stay as they were.
 */
export const PATTERNS_SECTIONS = [
  { href: '/pattern-lab', label: 'Pattern Lab' },
  { href: '/library', label: 'Theory Library' },
] as const;

/**
 * Wraps every Patterns page. A section's own page (Pattern Lab or the Library
 * list) draws the tabs itself, as its heading (N484); pages below a section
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
          <NavLink href={s.href} className={pageTabClass} activeClassName={pageTabActiveClass}>
            {s.label}
          </NavLink>
        </li>
      ))}
    </PageTabs>
  );
}
