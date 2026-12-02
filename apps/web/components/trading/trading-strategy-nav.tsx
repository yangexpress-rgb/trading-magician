'use client';

import { Badge, PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import { usePathname } from 'next/navigation';
import { createContext, useContext, type ReactNode } from 'react';
import { NavLink } from '@/components/nav-link';

/**
 * The Trading Strategy tab's three sections (N156), styled like Quantitative
 * Research's tools (N194): the page title "Trading Strategy", then these tabs.
 * The URLs stay as they were.
 */
export const TRADING_SECTIONS = [
  { href: '/strategy-lab', label: 'Strategy Lab' },
  { href: '/library', label: 'Theory Library' },
  { href: '/sharing', label: 'Sharing' },
] as const;

/** Shares waiting for the member's answer, counted once by the layout. */
const PendingShares = createContext(0);

/**
 * Wraps every Trading Strategy page. A section's own page (the Lab, Library
 * or Sharing list) draws the tabs itself, as its heading (N484),
 * as Quantitative Research does; pages below a section (a strategy, a
 * theory, a share) keep the tabs above their own heading.
 */
export function TradingStrategyShell({
  pendingShares,
  children,
}: {
  pendingShares: number;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const sectionPage = TRADING_SECTIONS.some((s) => s.href === pathname);
  return (
    <PendingShares.Provider value={pendingShares}>
      {!sectionPage && <TradingStrategyNav />}
      {children}
    </PendingShares.Provider>
  );
}

/**
 * The Trading Strategy tabs. On a section's own page they are its heading
 * (`heading`, N484), with the page's buttons at the right end of the row.
 */
export function TradingStrategyNav({
  heading = false,
  actions,
}: {
  heading?: boolean;
  actions?: ReactNode;
} = {}) {
  const pending = useContext(PendingShares);
  return (
    <PageTabs
      title={heading ? 'Trading Strategy' : undefined}
      label="Trading Strategy"
      actions={actions}
    >
      {TRADING_SECTIONS.map((s) => (
        <li key={s.href}>
          <NavLink href={s.href} className={pageTabClass} activeClassName={pageTabActiveClass}>
            {s.label}
            {s.href === '/sharing' && pending > 0 && (
              <Badge tone="info" icon={false}>
                {pending}
                <span className="sr-only"> waiting for your answer</span>
              </Badge>
            )}
          </NavLink>
        </li>
      ))}
    </PageTabs>
  );
}
