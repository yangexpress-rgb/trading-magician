import type { Metadata } from 'next';
import { RulesView } from '@/components/settings/rules-view';

export const metadata: Metadata = { title: 'Errors and notifications' };

// Error and notification rules: plain-language list, edit, built-ins (N612).
export default function RulesPage() {
  return <RulesView />;
}
