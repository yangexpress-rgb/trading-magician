'use client';

import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { useState } from 'react';
import { OrderDrawer } from '@/components/orders/order-drawer';
import { RunDetailDialog, type RunDetailRequest } from '@/components/orders/run-detail';
import type { RuntimeSummaryDto } from '@tm/contracts';

export interface RejectedTodayRun {
  runtimeId: string;
  rejectedToday: number;
}

/**
 * Attempts are not orders (N649): what a run's strategy refused today stays
 * out of Orders, so its own page carries the same "Rejected today" figure as
 * its row in Execution › Strategies, opening the same list (Yong, Dec 7).
 */
export function RejectedToday({
  runs,
  strategyName,
  strategyNumber,
  prefs,
}: {
  runs: readonly RejectedTodayRun[];
  strategyName: string;
  strategyNumber: string | null;
  prefs: DisplayPreferences;
}) {
  const [request, setRequest] = useState<RunDetailRequest | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const when = (iso: string | null) =>
    iso
      ? formatDateTime(iso, prefs, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        })
      : '—';
  if (runs.length === 0) return null;
  return (
    <>
      <p className="mb-4 text-sm">
        <span className="font-medium">Rejected today:</span>{' '}
        {runs.map((r, i) => (
          <span key={r.runtimeId}>
            {i > 0 ? ' · ' : ''}
            {r.rejectedToday > 0 ? (
              <button
                type="button"
                className="font-semibold text-danger underline tabular-nums"
                onClick={() =>
                  setRequest({
                    // The dialog reads the run's id and its strategy's name.
                    runtime: {
                      id: r.runtimeId,
                      strategyName,
                      strategyNumber,
                    } as RuntimeSummaryDto,
                    kind: 'rejected_today',
                    column: 'Rejected today',
                  })
                }
              >
                {r.rejectedToday}
              </button>
            ) : (
              <span className="tabular-nums text-ink-muted">0</span>
            )}
          </span>
        ))}
        <span className="text-ink-muted">
          {' '}
          cycles ended today with nothing filled, as on Execution › Strategies. Refused attempts are
          not orders, so they are listed here rather than under Orders.
        </span>
      </p>
      <RunDetailDialog
        request={request}
        when={when}
        onClose={() => setRequest(null)}
        onOpenOrder={setOpenId}
      />
      <OrderDrawer
        orderId={openId}
        version={0}
        prefs={prefs}
        symbols={new Map()}
        onClose={() => setOpenId(null)}
        onChanged={() => undefined}
      />
    </>
  );
}
