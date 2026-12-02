import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { isPhoneAgent } from '@/lib/server/phone-agent';

/** Phones open on Home, the cockpit (mobile cockpit brief v0.2 §2.1); desktops on the Lab. */
export default async function HomePage() {
  redirect(isPhoneAgent(await headers()) ? '/home' : '/strategy-lab');
}
