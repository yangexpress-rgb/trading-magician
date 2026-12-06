'use client';

import {
  AdminIcon,
  AskAiIcon,
  Badge,
  ChartIcon,
  cx,
  HelpIcon,
  HomeIcon,
  InfoIcon,
  LabIcon,
  LibraryIcon,
  MoreIcon,
  OrdersIcon,
  ResearchIcon,
  RunsIcon,
  SentimentIcon,
  SettingsIcon,
} from '@tm/ui';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { ASK_AI_EVENT } from '../ask-ai/ask-ai-panel';
import { RESEARCH_TOOLS } from '../research/research-nav';
import { authClient } from '@/lib/auth-client';
import { decisions } from '@/lib/decisions';
import { usePhone } from '@/lib/phone';
import { Sheet } from './sheet';
import { useExecutionStatus } from './use-decisions';

/**
 * The phone's bottom tab bar (mobile cockpit brief v0.2 §2.2): Home · Sentiment ·
 * Orders · Performance · More. Sentiment took Runs' place (N553, Yong 2026-12-03);
 * running strategies are under More. It mounts only while the phone variant matches,
 * so on the desktop it is absent: no markup, no fetch, no live connection.
 */
export function PhoneShell({
  isAdmin = false,
  research = true,
  pendingShares = 0,
}: {
  isAdmin?: boolean;
  pendingShares?: number;
  /** False on the production profile (N636): no research tools. */
  research?: boolean;
}) {
  const phone = usePhone();
  if (!phone) return null;
  return <PhoneBar isAdmin={isAdmin} pendingShares={pendingShares} research={research} />;
}

const under = (pathname: string, p: string) => pathname === p || pathname.startsWith(`${p}/`);

const TABS: readonly {
  href: string;
  label: string;
  icon: ReactNode;
  current: (p: string) => boolean;
}[] = [
  { href: '/home', label: 'Home', icon: <HomeIcon />, current: (p) => under(p, '/home') },
  {
    href: '/research/sentiment',
    label: 'Sentiment',
    icon: <SentimentIcon />,
    current: (p) => under(p, '/research/sentiment'),
  },
  {
    href: '/execution/orders',
    label: 'Orders',
    icon: <OrdersIcon />,
    current: (p) => under(p, '/execution/orders') || under(p, '/orders'),
  },
  {
    href: '/performance',
    label: 'Performance',
    icon: <ChartIcon />,
    current: (p) => under(p, '/performance'),
  },
];

// A floating pill (Yong, 2026-12-02): rounded, raised clear of the home indicator,
// the current place shown as a darker pill of its own.
// Size, colour and distance from the bottom edge are the person's phone settings
// (N547): --tm-bar-size, --tm-bar-ink and --tm-bar-bottom, unset for the normal bar.
const tabClass =
  'relative flex min-h-[calc(52px*var(--tm-bar-size,1))] w-full min-w-11 flex-col items-center justify-center gap-0.5 rounded-full px-1 text-[calc(11px*var(--tm-bar-size,1))] leading-tight font-medium text-[var(--tm-bar-ink,var(--tm-ink-muted))]';
const currentClass = 'bg-ink/10 font-semibold !text-[var(--tm-bar-ink,var(--tm-ink))]';

// Production has no Sentiment page (N636): its bar slot goes to the running strategies.
const PRODUCTION_SLOT = {
  href: '/execution/strategies',
  label: 'Strategies',
  icon: <RunsIcon />,
  current: (p: string) => under(p, '/execution/strategies'),
};

function PhoneBar({
  isAdmin,
  pendingShares,
  research,
}: {
  isAdmin: boolean;
  pendingShares: number;
  research: boolean;
}) {
  const tabs = research
    ? TABS
    : TABS.map((t) => (t.href === '/research/sentiment' ? PRODUCTION_SLOT : t));
  const pathname = usePathname();
  const [more, setMore] = useState(false);
  const { status } = useExecutionStatus();
  const waiting = status ? decisions(status).length : 0;
  // Close the sheet when a link in it changes the page.
  useEffect(() => setMore(false), [pathname]);
  return (
    <>
      {/* About 15 pt from the screen's edge (Yong, 2026-12-02), or the distance chosen in the
          phone's Appearance (N547): on an iPhone with a home indicator (a 34 pt inset) the bar
          dips into that strip, as native floating tab bars do. The pill is 94.5% of the width (10% narrower, then 5% wider) between the
          0.75rem side margins, centred (Yong, 2026-12-05). */}
      <nav
        aria-label="Phone"
        data-phone=""
        data-phone-bar=""
        className="fixed right-[calc(0.75rem+env(safe-area-inset-right)+(100vw-1.5rem-env(safe-area-inset-left)-env(safe-area-inset-right))*0.0275)] bottom-[max(var(--tm-bar-bottom,15px),calc(env(safe-area-inset-bottom)-34px+var(--tm-bar-bottom,15px)))] left-[calc(0.75rem+env(safe-area-inset-left)+(100vw-1.5rem-env(safe-area-inset-left)-env(safe-area-inset-right))*0.0275)] z-30 rounded-full border border-line bg-surface/85 p-1.5 shadow-lg backdrop-blur-md"
      >
        <ul className="grid grid-cols-5 gap-1">
          {tabs.map((t) => {
            const current = t.current(pathname);
            return (
              <li key={t.href}>
                <Link
                  href={t.href}
                  aria-current={current ? 'page' : undefined}
                  className={cx(tabClass, current && currentClass)}
                >
                  <span className="text-[calc(1.25rem*var(--tm-bar-size,1))]" aria-hidden>
                    {t.icon}
                  </span>
                  {t.label}
                  {t.href === '/home' && waiting > 0 && (
                    <span className="absolute top-1 left-1/2 ml-2 min-w-5 rounded-full bg-danger px-1 text-center text-[11px] leading-5 font-semibold text-white">
                      {waiting}
                      <span className="sr-only"> waiting for your decision</span>
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
          <li>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={more}
              onClick={() => setMore(true)}
              className={cx(tabClass, 'w-full')}
            >
              <span className="text-[calc(1.25rem*var(--tm-bar-size,1))]" aria-hidden>
                <MoreIcon />
              </span>
              More
            </button>
          </li>
        </ul>
      </nav>
      <Sheet open={more} onClose={() => setMore(false)} title="More">
        <MoreList
          isAdmin={isAdmin}
          pendingShares={pendingShares}
          research={research}
          close={() => setMore(false)}
        />
      </Sheet>
    </>
  );
}

const rowClass =
  'flex min-h-11 w-full items-center gap-3 rounded-md px-2 text-left text-base text-ink hover:bg-surface-2';

function MoreList({
  isAdmin,
  research,
  pendingShares,
  close,
}: {
  isAdmin: boolean;
  pendingShares: number;
  research: boolean;
  close: () => void;
}) {
  const router = useRouter();
  const links: { href: string; label: string; icon: ReactNode; badge?: number }[] = [
    // Runs left the bar for Sentiment (N553).
    { href: '/execution/strategies', label: 'Running strategies', icon: <RunsIcon /> },
    // One record per cycle, Entry to Exit (cycle-records brief v0.2 §3.3); after Strategies, as on desktop (N615).
    { href: '/execution/cycles', label: 'Cycles', icon: <OrdersIcon /> },
    { href: '/execution/positions', label: 'Positions', icon: <OrdersIcon /> },
    // Every incident with its history (error rules brief v0.2 §7, N610).
    { href: '/execution/incidents', label: 'Incidents', icon: <InfoIcon /> },
    // Performance has no tab strip on phones, so its Accounts tab is reached here.
    { href: '/performance/accounts', label: 'Accounts', icon: <ChartIcon /> },
    { href: '/notifications', label: 'Notifications', icon: <InfoIcon /> },
    // Each Quantitative Research tool on its own row, not grouped (N553); Sentiment is on the bar.
    ...RESEARCH_TOOLS.filter((t) => research && t.href !== '/research/sentiment').map((t) => ({
      href: t.href,
      label: t.label,
      icon: <ResearchIcon />,
    })),
    { href: '/strategy-lab', label: 'Strategy Lab', icon: <LabIcon /> },
    { href: '/library', label: 'Theory Library', icon: <LibraryIcon /> },
    { href: '/sharing', label: 'Sharing', icon: <LibraryIcon />, badge: pendingShares },
    { href: '/settings', label: 'Settings', icon: <SettingsIcon /> },
    { href: '/help', label: 'Help', icon: <HelpIcon /> },
    ...(isAdmin ? [{ href: '/admin', label: 'Admin', icon: <AdminIcon /> }] : []),
  ];
  return (
    <ul className="divide-y divide-line">
      {links.map((l) => (
        <li key={l.href}>
          <Link href={l.href} onClick={close} className={rowClass}>
            <span aria-hidden className="text-ink-muted">
              {l.icon}
            </span>
            {l.label}
            {l.badge ? (
              <Badge tone="info" icon={false}>
                {l.badge}
              </Badge>
            ) : null}
          </Link>
        </li>
      ))}
      <li>
        <button
          type="button"
          className={rowClass}
          onClick={() => {
            close();
            window.dispatchEvent(new CustomEvent(ASK_AI_EVENT));
          }}
        >
          <span aria-hidden className="text-ink-muted">
            <AskAiIcon />
          </span>
          Ask AI
        </button>
      </li>
      <li>
        <button
          type="button"
          className={rowClass}
          onClick={async () => {
            close();
            await authClient.signOut();
            router.push('/sign-in');
            router.refresh();
          }}
        >
          Sign out
        </button>
      </li>
    </ul>
  );
}
