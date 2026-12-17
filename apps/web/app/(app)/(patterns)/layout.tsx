import type { ReactNode } from 'react';
import { PatternsShell } from '@/components/patterns/patterns-nav';

/** The Patterns section (N755): Pattern Lab and the Theory Library as tabs. */
export default function PatternsLayout({ children }: { children: ReactNode }) {
  return <PatternsShell>{children}</PatternsShell>;
}
