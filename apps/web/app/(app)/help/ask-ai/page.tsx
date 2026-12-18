import { redirect } from 'next/navigation';

/** Ask AI moved into Admin (N763, Yong 2026-12-17); old links land on its tab there. */
export default function AskAiPage() {
  redirect('/admin/ask-ai');
}
