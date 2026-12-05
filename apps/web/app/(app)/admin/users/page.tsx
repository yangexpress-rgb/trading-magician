import { adminListUsers } from '@tm/db';
import { Card } from '@tm/ui';
import { UsersTable } from '@/components/admin/admin-tables';
import { asAdmin, requireAdmin } from '@/lib/server/admin';
import { getProfile } from '@/lib/server/profile';
import { resetPassword, setUserLocked } from '../actions';

export const dynamic = 'force-dynamic';

export default async function AdminUsersPage() {
  const tenant = await requireAdmin();
  const me = tenant.userId;
  const users = await asAdmin(adminListUsers);
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };

  return (
    <Card aria-labelledby="users-heading">
      <h2 id="users-heading" className="section-title">
        Users
      </h2>
      <p className="mt-1 mb-4 text-sm text-ink-muted">
        Locking someone signs them out everywhere and stops them signing in until you unlock them.
        Their paper strategies keep running; they are not deleted. Times are in {prefs.timeZone}.
      </p>
      <UsersTable
        users={users}
        me={me}
        prefs={prefs}
        setUserLocked={setUserLocked}
        resetPassword={resetPassword}
      />
    </Card>
  );
}
