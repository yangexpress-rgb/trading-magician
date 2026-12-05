'use client';

import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Badge, Button } from '@tm/ui';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { dayIn, type ListColumn } from '@/lib/list-table';
import { authClient } from '@/lib/auth-client';

interface SessionRow {
  id: string;
  token: string;
  createdAt: Date;
  userAgent?: string | null;
}

export function SessionsPanel({
  currentSessionId,
  prefs,
}: {
  currentSessionId: string;
  prefs: DisplayPreferences;
}) {
  const [sessions, setSessions] = useState<SessionRow[]>();

  const load = useCallback(async () => {
    const { data } = await authClient.listSessions();
    setSessions((data as SessionRow[] | null) ?? []);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // Its own saved layouts (N600).
  const columns = useMemo<ListColumn<SessionRow>[]>(
    () => [
      {
        id: 'signedIn',
        label: `Signed in (${prefs.timeZone})`,
        cellClassName: 'text-content',
        sortValue: (s) => new Date(s.createdAt).getTime(),
        filter: { kind: 'date', value: (s) => dayIn(new Date(s.createdAt), prefs.timeZone) },
        cell: (s) => formatDateTime(s.createdAt, prefs),
      },
      textColumn<SessionRow>('device', 'Device', (s) => s.userAgent ?? 'Unknown device', {
        cellClassName: 'max-w-xs truncate',
      }),
      {
        id: 'action',
        label: 'Action',
        header: <span className="sr-only">Action</span>,
        cellClassName: 'text-right',
        cell: (s) =>
          s.id === currentSessionId ? (
            <Badge tone="info">This device</Badge>
          ) : (
            <Button
              size="sm"
              onClick={async () => {
                await authClient.revokeSession({ token: s.token });
                await load();
              }}
            >
              Sign out
            </Button>
          ),
      },
    ],
    [prefs, currentSessionId, load],
  );

  if (!sessions) return <p className="text-sm text-ink-muted">Loading sessions…</p>;
  const others = sessions.filter((s) => s.id !== currentSessionId);

  return (
    <div className="space-y-3">
      <LayoutList
        listId="settings.sessions"
        label="Active sessions"
        columns={columns}
        rows={sessions}
        rowKey={(s) => s.id}
        timeZone={prefs.timeZone}
      />
      {others.length > 0 && (
        <Button
          onClick={async () => {
            await authClient.revokeOtherSessions();
            await load();
          }}
        >
          Sign out all other devices
        </Button>
      )}
    </div>
  );
}
