import { adminListInvites, inviteState } from '@tm/db';
import { Card, EmptyState } from '@tm/ui';
import { MintInvitesForm } from '@/components/admin/admin-forms';
import { InvitesTable } from '@/components/admin/admin-tables';
import { asAdmin, requireAdmin } from '@/lib/server/admin';
import { inviteKey } from '@/lib/server/invite-key';
import { getProfile } from '@/lib/server/profile';
import { changeInvite, mintInvites } from '../actions';

export const dynamic = 'force-dynamic';

export default async function AdminInvitesPage() {
  const tenant = await requireAdmin();
  const invites = await asAdmin((tx) => adminListInvites(tx, inviteKey()));
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  const now = new Date();

  return (
    <div className="space-y-6">
      <Card aria-labelledby="mint-heading">
        <h2 id="mint-heading" className="section-title">
          Create invite codes
        </h2>
        <p className="mt-1 mb-4 text-sm text-ink-muted">
          Each code lets one person sign up. Codes are kept encrypted, so the list below shows each
          one in full. Older codes show only their first four characters.
        </p>
        <MintInvitesForm action={mintInvites} />
      </Card>
      <Card aria-labelledby="invites-heading">
        <h2 id="invites-heading" className="mb-3 section-title">
          Invite codes
        </h2>
        {invites.length === 0 ? (
          <EmptyState title="No invite codes yet">Create one above.</EmptyState>
        ) : (
          <InvitesTable
            invites={invites.map((i) => ({ ...i, state: inviteState(i, now) }))}
            prefs={prefs}
            changeInvite={changeInvite}
          />
        )}
      </Card>
    </div>
  );
}
