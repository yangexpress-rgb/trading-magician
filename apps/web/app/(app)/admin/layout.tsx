import { PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { NavLink } from '@/components/nav-link';
import { requireAdmin } from '@/lib/server/admin';

export const metadata: Metadata = { title: 'Admin' };

const SECTIONS = [
  { href: '/admin', label: 'Overview', exact: true },
  { href: '/admin/users', label: 'Users' },
  { href: '/admin/invites', label: 'Invite codes' },
  { href: '/admin/audit', label: 'Audit log' },
  // Help's two tabs moved here; the sidebar has no Help (N769, Yong 2026-12-17).
  { href: '/admin/help', label: 'Help' },
  { href: '/admin/ask-ai', label: 'Ask AI' },
  // Moved from Settings (N792, Yong 2026-12-18).
  { href: '/admin/ai-agents', label: 'AI agents' },
  // The Mac Studio's market-data store, read-only (ADR 0223, N816).
  { href: '/admin/market-data-store', label: 'Market data store' },
];

/** The admin page (ADR 0037). Anyone who is not an admin gets a 404. */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  await requireAdmin();
  return (
    <>
      {/* The tabs are the page heading (N484). */}
      <PageTabs title="Admin" label="Admin sections">
        {SECTIONS.map((s) => (
          <li key={s.href}>
            <NavLink
              href={s.href}
              exact={s.exact}
              className={pageTabClass}
              activeClassName={pageTabActiveClass}
            >
              {s.label}
            </NavLink>
          </li>
        ))}
      </PageTabs>
      {children}
    </>
  );
}
