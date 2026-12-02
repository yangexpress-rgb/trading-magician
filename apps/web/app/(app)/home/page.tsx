import type { Metadata } from 'next';
import { Cockpit } from '@/components/home/cockpit';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Home' };

/**
 * Home, the cockpit (mobile cockpit brief v0.2 §2.3): where phones open. On a
 * desktop it is the same summary page.
 */
export default async function HomePage() {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  return <Cockpit prefs={{ timeZone: profile.timezone, locale: profile.locale }} />;
}
