import { withTenant } from '@tm/db';
import type { Metadata } from 'next';
import { AskAiPanel } from '@/components/ask-ai/ask-ai-panel';
import { loadAskAgent } from '@/lib/server/ask-agent';
import { appDb } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Ask AI' };

/**
 * Ask AI as a tab (N701, Yong 2026-12-10), under Admin since N769, in place of
 * the sidebar button and side panel: the same chat with the agent chosen in Settings ›
 * AI agents (N274, N275).
 */
export default async function AskAiPage() {
  const tenant = await requireTenant();
  const agent = await withTenant(appDb(), tenant, (tx) => loadAskAgent(tx, tenant.userId));
  return <AskAiPanel agent={agent} embedded />;
}
