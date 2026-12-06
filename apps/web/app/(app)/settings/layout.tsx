import { PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import { isProductionProfile } from '@tm/domain';
import type { ReactNode } from 'react';
import { NavLink } from '@/components/nav-link';

const SECTIONS = [
  { href: '/settings/profile', label: 'Profile' },
  { href: '/settings/data-feeds', label: 'Data feeds' },
  { href: '/settings/accounts', label: 'Trading platforms and accounts' },
  { href: '/settings/rules', label: 'Errors and notifications' },
  { href: '/settings/billing', label: 'Subscription and billing' },
  { href: '/settings/ai-agents', label: 'AI agents' },
  { href: '/settings/research-storage', label: 'Local research storage' },
  { href: '/settings/security', label: 'Notifications and security' },
];

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {/* The tabs are the page heading (N484). */}
      <PageTabs title="Settings" label="Settings sections">
        {/* Production has no Local research storage (N636, ADR 0170 A2). */}
        {SECTIONS.filter(
          (s) => !(isProductionProfile() && s.href === '/settings/research-storage'),
        ).map((s) => (
          <li key={s.href}>
            <NavLink href={s.href} className={pageTabClass} activeClassName={pageTabActiveClass}>
              {s.label}
            </NavLink>
          </li>
        ))}
      </PageTabs>
      {children}
    </>
  );
}
