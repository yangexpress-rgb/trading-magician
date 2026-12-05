'use client';

import type { AdminInvite, AdminUser, InviteState } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Badge, type Tone } from '@tm/ui';
import Link from 'next/link';
import { useMemo } from 'react';
import { AdminButton, type AdminAction } from '@/components/admin/admin-forms';
import { numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { dayIn, type ListColumn } from '@/lib/list-table';

/** Admin › Users and Admin › Invite codes, each with its own saved layouts (N600). */

function whenColumn<R>(
  id: string,
  label: string,
  at: (row: R) => Date | string | null,
  prefs: DisplayPreferences,
  blank = '—',
): ListColumn<R> {
  const day = (r: R) => {
    const v = at(r);
    return v ? dayIn(new Date(v), prefs.timeZone) : null;
  };
  return {
    id,
    label,
    cellClassName: 'text-content',
    sortValue: (r) => {
      const v = at(r);
      return v ? new Date(v).getTime() : null;
    },
    filter: { kind: 'date', value: day },
    cell: (r) => {
      const v = at(r);
      return v ? formatDateTime(v, prefs) : blank;
    },
  };
}

const userStatus = (u: AdminUser): 'Deleted' | 'Locked' | 'Active' =>
  u.deletedAt ? 'Deleted' : u.lockedAt ? 'Locked' : 'Active';
const USER_TONE: Record<'Deleted' | 'Locked' | 'Active', Tone> = {
  Deleted: 'neutral',
  Locked: 'danger',
  Active: 'ok',
};

export function UsersTable({
  users,
  me,
  prefs,
  setUserLocked,
  resetPassword,
}: {
  users: AdminUser[];
  me: string;
  prefs: DisplayPreferences;
  setUserLocked: AdminAction;
  resetPassword: AdminAction;
}) {
  const columns = useMemo<ListColumn<AdminUser>[]>(
    () => [
      textColumn<AdminUser>('person', 'Person', (u) => u.name, {
        // Same names order by email (test sign-ups share names).
        sortValue: (u) => `${u.name} ${u.email}`.toLowerCase(),
        cell: (u) => (
          <>
            <p className="font-medium">
              {u.name} {u.isAdmin && <Badge tone="info">Admin</Badge>}
            </p>
            <p className="text-xs text-ink-muted">{u.email}</p>
            {u.inviteNote && <p className="text-xs text-ink-muted">Invite: {u.inviteNote}</p>}
          </>
        ),
      }),
      textColumn<AdminUser>('status', 'Status', userStatus, {
        cell: (u) => <Badge tone={USER_TONE[userStatus(u)]}>{userStatus(u)}</Badge>,
      }),
      textColumn<AdminUser>('plan', 'Plan', (u) => u.planCode ?? null),
      numberColumn<AdminUser>('strategies', 'Strategies', (u) => u.strategies, {
        cell: (u) => (
          <>
            {u.strategies}
            {u.runningStrategies > 0 && ` (${u.runningStrategies} running)`}
          </>
        ),
      }),
      whenColumn<AdminUser>('joined', 'Joined', (u) => u.createdAt, prefs),
      whenColumn<AdminUser>('lastActive', 'Last active', (u) => u.lastSeenAt, prefs),
      {
        id: 'actions',
        label: 'Actions',
        header: <span className="sr-only">Actions</span>,
        cellClassName: 'min-w-56',
        cell: (u) =>
          u.id === me ? (
            <span className="text-xs text-ink-muted">This is you</span>
          ) : u.deletedAt ? null : (
            <div className="flex flex-wrap items-start gap-2">
              {!u.isAdmin &&
                (u.lockedAt ? (
                  <AdminButton action={setUserLocked} fields={{ userId: u.id, locked: 'false' }}>
                    Unlock
                  </AdminButton>
                ) : (
                  <AdminButton
                    action={setUserLocked}
                    fields={{ userId: u.id, locked: 'true' }}
                    variant="danger"
                    confirm={`Lock ${u.email}? They are signed out at once and cannot sign in until you unlock them.`}
                  >
                    Lock
                  </AdminButton>
                ))}
              <AdminButton
                action={resetPassword}
                fields={{ userId: u.id }}
                confirm={`Reset the password for ${u.email}? They are signed out and need the temporary password to sign in.`}
                secretsLabel="Temporary password"
              >
                Reset password
              </AdminButton>
              <Link href={`/admin/audit?user=${u.id}`} className="self-center text-xs">
                Audit trail
              </Link>
            </div>
          ),
      },
    ],
    [me, prefs, setUserLocked, resetPassword],
  );
  return (
    <LayoutList
      listId="admin.users"
      label="Users"
      columns={columns}
      rows={users}
      rowKey={(u) => u.id}
      timeZone={prefs.timeZone}
    />
  );
}

const STATE: Record<InviteState, { label: string; tone: Tone }> = {
  open: { label: 'Open', tone: 'ok' },
  used: { label: 'Used', tone: 'neutral' },
  stuck: { label: 'Sign-up unfinished', tone: 'warn' },
  expired: { label: 'Expired or revoked', tone: 'neutral' },
};

export type InviteRow = AdminInvite & { state: InviteState };

export function InvitesTable({
  invites,
  prefs,
  changeInvite,
}: {
  invites: InviteRow[];
  prefs: DisplayPreferences;
  changeInvite: AdminAction;
}) {
  const columns = useMemo<ListColumn<InviteRow>[]>(
    () => [
      textColumn<InviteRow>('code', 'Code', (i) => i.code ?? i.codeHint ?? null, {
        cellClassName: 'font-mono whitespace-nowrap text-content',
        cell: (i) =>
          i.code ? (
            <span className="select-all">{i.code}</span>
          ) : i.codeHint ? (
            <span title="Only the first four characters were kept for this code">
              {i.codeHint}
              <span className="text-ink-muted">-····-····-····</span>
            </span>
          ) : (
            <span className="font-sans text-ink-muted" title="Created before codes were kept">
              Not kept
            </span>
          ),
      }),
      textColumn<InviteRow>('note', 'Note', (i) => i.note, {
        cell: (i) => i.note ?? <span className="text-ink-muted">No note</span>,
      }),
      textColumn<InviteRow>('status', 'Status', (i) => STATE[i.state].label, {
        cell: (i) => <Badge tone={STATE[i.state].tone}>{STATE[i.state].label}</Badge>,
      }),
      whenColumn<InviteRow>('created', `Created (${prefs.timeZone})`, (i) => i.createdAt, prefs),
      textColumn<InviteRow>(
        'createdBy',
        'Created by',
        (i) => i.createdByEmail ?? (i.createdBy ? 'Deleted account' : 'Command line'),
      ),
      whenColumn<InviteRow>('expires', 'Expires', (i) => i.expiresAt, prefs, 'Never'),
      textColumn<InviteRow>(
        'usedBy',
        'Used by',
        (i) => i.claimedByEmail ?? (i.claimedBy ? 'Deleted account' : null),
      ),
      {
        id: 'actions',
        label: 'Actions',
        header: <span className="sr-only">Actions</span>,
        cellClassName: 'min-w-40',
        cell: (i) => (
          <>
            {i.state === 'open' && (
              <AdminButton
                action={changeInvite}
                fields={{ inviteId: i.id, change: 'revoke' }}
                variant="danger"
                confirm="Revoke this invite code? Nobody can sign up with it afterwards."
              >
                Revoke
              </AdminButton>
            )}
            {i.state === 'stuck' && (
              <AdminButton action={changeInvite} fields={{ inviteId: i.id, change: 'release' }}>
                Release
              </AdminButton>
            )}
          </>
        ),
      },
    ],
    [prefs, changeInvite],
  );
  return (
    <LayoutList
      listId="admin.invites"
      label="Invite codes"
      columns={columns}
      rows={invites}
      rowKey={(i) => i.id}
      timeZone={prefs.timeZone}
    />
  );
}
