import { redirect } from 'next/navigation';

/** Help moved into Admin (N769, Yong 2026-12-17); old links land on its tab there. */
export default function HelpPage() {
  redirect('/admin/help');
}
