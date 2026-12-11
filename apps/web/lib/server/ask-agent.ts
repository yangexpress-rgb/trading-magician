import { getAiAssistant, isLinkProvider, listAgentConnections, type Transaction } from '@tm/db';
import type { AskAgent } from '@/components/ask-ai/ask-ai-panel';
import { agentProfile } from '@/lib/agents/profiles';
import { ASK_AI_PROVIDERS } from '@/lib/ask-ai';
import { serverEnv } from '@/lib/server/env';

/** The one agent Ask AI talks to (N274), or opens in its own tab (N275). */
export async function loadAskAgent(tx: Transaction, userId: string): Promise<AskAgent> {
  const assistant = await getAiAssistant(tx, userId);
  if (!assistant) return { kind: 'none' };
  const name = ASK_AI_PROVIDERS.find((p) => p.id === assistant.provider)?.name ?? 'AI';
  if (isLinkProvider(assistant.provider)) {
    const profileId = assistant.provider === 'muse' ? 'muse' : 'claude';
    const connected =
      serverEnv().AGENT_API_ENABLED &&
      (await listAgentConnections(tx)).some(
        (c) => c.status === 'active' && c.profileId === profileId,
      );
    return { kind: 'link', name, askUrl: agentProfile(profileId)?.askUrl ?? '', connected };
  }
  return { kind: 'chat', label: name };
}
