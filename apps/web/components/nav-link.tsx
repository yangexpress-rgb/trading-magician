'use client';

import { cx } from '@tm/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { TAB_HOME_ATTR } from '@/lib/app-tabs';

export function NavLink({
  href,
  children,
  className,
  activeClassName,
  exact = false,
  also,
  tabHome,
}: {
  href: string;
  /** Active only on this exact path, not on paths below it. */
  exact?: boolean | undefined;
  /** Other paths (and the paths below them) that also mark this link current. */
  also?: readonly string[] | undefined;
  /**
   * A sidebar link's main pages (N466, `TAB_HOME_ATTR`): in the desktop app's
   * tabs, a click brings back a tab already on one of them.
   */
  tabHome?: readonly string[] | undefined;
  children: ReactNode;
  className?: string;
  activeClassName?: string;
}) {
  const pathname = usePathname();
  const under = (p: string) => pathname === p || pathname.startsWith(`${p}/`);
  const active =
    pathname === href || (!exact && pathname.startsWith(`${href}/`)) || (also ?? []).some(under);
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      {...(tabHome?.length ? { [TAB_HOME_ATTR]: tabHome.join(' ') } : {})}
      className={cx(className, active && activeClassName)}
    >
      {children}
    </Link>
  );
}
