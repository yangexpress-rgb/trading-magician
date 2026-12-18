import { Card } from '@tm/ui';
import type { Metadata } from 'next';
import { GuideVideo } from '@/components/guide/guide-video';

export const metadata: Metadata = { title: 'Help' };

/**
 * The guide's permanent home (N248), an Admin tab since N763; the welcome card
 * on Strategy Lab can be dismissed.
 */
export default function HelpPage() {
  return (
    <Card aria-labelledby="guide-title">
      <h2 id="guide-title" className="mb-4 section-title">
        New-user guide
      </h2>
      <GuideVideo />
    </Card>
  );
}
