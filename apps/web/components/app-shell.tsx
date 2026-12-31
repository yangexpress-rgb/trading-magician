import {
  AdminIcon,
  Badge,
  ChartIcon,
  LabIcon,
  ModeBadge,
  OrdersIcon,
  PatternLabIcon,
  ResearchIcon,
  SettingsIcon,
} from '@tm/ui';
import Link from 'next/link';
import { LivePasswordHost } from './live-password';
import type { ReactNode } from 'react';
import { EscapeCloses } from './escape-closes';
import { PageTabsRefresh } from './page-tabs-refresh';
import { InstallAppButton } from './install-app-button';
import { SidebarIndexBanner } from './indices/index-ticker';
import { NavLink } from './nav-link';
import { NotificationsLink } from './notifications-link';
import { PhoneShell } from './phone/phone-shell';
import { SignOutButton } from './sign-out-button';
import { TickerPopupProvider } from './ticker/ticker-popup';
import { AppWindowRedirect } from './tabs/app-window-redirect';
import { EXECUTION_TABS, executionPath } from '@/lib/execution-tabs';

/**
 * Primary navigation, in the order fixed by Design v1.0 §5. Patterns holds
 * Pattern Lab and the Theory Library as tabs (N755); Trading Strategy (shown as
 * Strategies, N753) holds Strategy Lab and Sharing (N156, N194).
 */
interface NavItem {
  href: string;
  label: string;
  icon: ReactNode;
  also?: readonly string[];
  /**
   * The section's main pages (N466): a sidebar click in the desktop app brings
   * back a tab on one of them. Exact paths, or `/x/*` for a path and all below.
   * Defaults to the link's own path.
   */
  tabHome?: readonly string[];
}

export const PRIMARY_NAV: readonly NavItem[] = [
  {
    // Reopens the last Research tab, or the Watch list after a break (N295).
    href: '/research/open',
    label: 'Market',
    icon: <ResearchIcon />,
    also: ['/research'],
    // Research's own tabs (ResearchNav).
    tabHome: [
      '/research',
      '/research/watch-list',
      '/research/options',
      '/research/screener',
      '/research/deals',
      '/research/sentiment',
    ],
  },
  {
    // Discovery learning on the ML host (Pattern Lab requirements v0.1, N740).
    href: '/pattern-lab',
    // Sidebar says Patterns; the page keeps its Pattern Lab title (N753).
    label: 'Patterns',
    icon: <PatternLabIcon />,
    // The Theory Library is a Patterns tab (N755); Discovery has its own tab (tabs spec v1).
    also: ['/library'],
    tabHome: ['/pattern-lab', '/pattern-lab/discovery', '/library'],
  },
  {
    href: '/strategy-lab',
    // Sidebar says Strategies; the section's title stays Trading Strategy (N753).
    label: 'Strategies',
    icon: <LabIcon />,
    also: ['/sharing'],
    // The lists, not one strategy or share.
    tabHome: ['/strategy-lab', '/sharing'],
  },
  {
    // Orders became Execution (brief v0.3 §3.1); its three tabs are its main pages.
    // Straight to the default tab: no redirect, which an app tab's frame may refuse.
    href: '/execution/strategies',
    label: 'Execution',
    icon: <OrdersIcon />,
    also: ['/execution', '/orders'],
    // Its tabs, not one strategy's execution page (N615), as for Strategy Lab (N313).
    tabHome: ['/execution', ...EXECUTION_TABS.map((t) => executionPath(t.id))],
  },
  {
    href: '/performance',
    label: 'Performance',
    icon: <ChartIcon />,
    // Its two tabs, Results and Accounts (N483), not the methodology page.
    tabHome: ['/performance', '/performance/accounts'],
  },
  { href: '/settings', label: 'Settings', icon: <SettingsIcon />, tabHome: ['/settings/*'] },
  // No Help: its Help and Ask AI tabs are under Admin (N769).
];

/** Shown only to admins (ADR 0037), after the primary tabs. */
const ADMIN_NAV: NavItem = {
  href: '/admin',
  label: 'Admin',
  icon: <AdminIcon />,
  tabHome: ['/admin/*'],
};

export function AppShell({
  email,
  isAdmin = false,
  pendingShares = 0,
  children,
}: {
  email: string;
  isAdmin?: boolean;
  /** Shares waiting for the person's answer (ADR 0056). */
  pendingShares?: number;
  children: ReactNode;
}) {
  const nav: readonly NavItem[] = isAdmin ? [...PRIMARY_NAV, ADMIN_NAV] : PRIMARY_NAV;
  return (
    // On phones (mobile cockpit brief v0.2 §2.2) the sidebar shrinks to a header
    // with the Paper badge and a bottom bar takes the navigation; `phone:` classes
    // apply only there, so the desktop is unchanged.
    <TickerPopupProvider>
      <div className="min-h-screen md:grid md:grid-cols-[calc(232px*var(--tm-size-sidebar,1))_1fr] phone:block phone:min-h-dvh phone:pr-[env(safe-area-inset-right)] phone:pb-[calc(5.5rem+env(safe-area-inset-bottom)+var(--tm-bar-bottom,15px)-15px+(var(--tm-bar-size,1)-1)*4rem)] phone:pl-[env(safe-area-inset-left)]">
        <EscapeCloses />
        <LivePasswordHost />
        <PageTabsRefresh />
        <AppWindowRedirect />
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-10 focus:rounded focus:bg-surface focus:px-3 focus:py-2"
        >
          Skip to content
        </a>
        <aside className="sidebar-text border-b border-line bg-surface md:sticky md:top-0 md:h-screen md:border-r md:border-b-0 phone:sticky phone:top-0 phone:z-20 phone:h-auto phone:border-r-0 phone:border-b phone:pt-[env(safe-area-inset-top)]">
          <div className="flex items-center justify-between gap-2 px-4 py-4 phone:py-2.5">
            <span className="font-semibold">Trading Magician</span>
            <ModeBadge mode="paper" />
          </div>
          <nav aria-label="Primary" className="overflow-x-auto px-2 pb-2 md:pb-0 phone:hidden">
            <ul className="flex gap-1 md:flex-col">
              {nav.map((item) => (
                <li key={item.href}>
                  <NavLink
                    href={item.href}
                    also={item.also}
                    tabHome={item.tabHome ?? [item.href]}
                    className="flex items-center gap-3 rounded-md px-3 py-2 text-sm whitespace-nowrap text-ink-muted hover:bg-surface-2 hover:text-ink"
                    activeClassName="bg-surface-2 font-semibold !text-ink"
                  >
                    {item.icon}
                    {item.label}
                    {item.href === '/strategy-lab' && pendingShares > 0 && (
                      <Badge tone="info" icon={false}>
                        {pendingShares}
                        <span className="sr-only"> shares waiting for your answer</span>
                      </Badge>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>
          <div className="flex flex-wrap px-2 pb-2 md:flex-col phone:hidden">
            <NotificationsLink />
            <InstallAppButton />
          </div>
          {/* SPX and NDX in the sidebar's free space (N688), desktop only. */}
          <div className="hidden md:block phone:hidden">
            <SidebarIndexBanner />
          </div>
          <div className="hidden px-4 py-4 text-xs text-ink-muted md:absolute md:bottom-0 md:block md:w-full phone:hidden">
            <p className="truncate" title={email}>
              {email}
            </p>
            <div className="mt-2">
              <SignOutButton />
            </div>
          </div>
        </aside>
        <div className="ask-ai-shift min-w-0">
          <div className="flex justify-end px-4 pt-3 md:hidden phone:hidden">
            <SignOutButton />
          </div>
          <main id="main" className="px-4 py-6 md:px-8 md:py-8 2xl:px-12">
            {children}
          </main>
          <footer className="px-4 pb-8 text-xs text-ink-muted md:px-8 2xl:px-12">
            <p>
              Paper trading only: simulated orders, no real money. Back tests and paper results do
              not predict real results and are not financial advice (§16.4).
            </p>
            <p className="mt-1">
              <Link href="/terms">Terms</Link> · <Link href="/privacy">Privacy</Link>
            </p>
          </footer>
        </div>
        <PhoneShell isAdmin={isAdmin} pendingShares={pendingShares} />
      </div>
    </TickerPopupProvider>
  );
}
