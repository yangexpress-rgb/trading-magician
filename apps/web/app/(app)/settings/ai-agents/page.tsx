import { redirect } from 'next/navigation';

/** AI agents moved into Admin (N792, Yong 2026-12-18); old links land on its tab there. */
export default function SettingsAiAgentsPage() {
  redirect('/admin/ai-agents');
}
