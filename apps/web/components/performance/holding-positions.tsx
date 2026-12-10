'use client';

import type { AccountHoldingRowDto, PositionDto } from '@tm/contracts';
import { ApiError } from '@tm/contracts';
import { Alert, Dialog } from '@tm/ui';
import { useEffect, useState } from 'react';
import { DataTable } from '@/components/list/data-table';
import { PositionCards } from '@/components/orders/phone-cards';
import { positionColumns } from '@/components/orders/position-columns';
import { apiClient } from '@/lib/api-client';
import { describeHolding } from '@/lib/order-text';
import { usePhone } from '@/lib/phone';

/** What a click on the row itself leaves alone: the ticker, links and buttons keep their own action. */
export const HOLDING_ROW_INTERACTIVE = 'a, button, input, select, textarea, [role="button"]';

/** Columns of Execution › Positions the pop-up shows; the account is the card's, and closing stays there. */
const HIDDEN = new Set(['account', 'actions']);

/** The runs' positions that make up one holding: same account, same instrument. */
export function positionsOfHolding(
  positions: readonly PositionDto[],
  accountId: string,
  holding: Pick<AccountHoldingRowDto, 'instrumentId' | 'symbol'>,
): PositionDto[] {
  return positions.filter(
    (p) =>
      p.accountId === accountId &&
      (holding.instrumentId
        ? p.instrumentId === holding.instrumentId
        : p.symbol === holding.symbol),
  );
}

/**
 * Pop-up from a Holdings row on Performance › Accounts (N679): which strategy
 * runs hold the instrument on this account, each with its quantity, average
 * cost, price and gain, as Execution › Positions shows them.
 */
export function HoldingPositionsDialog({
  accountId,
  holding,
  source,
  onClose,
  when,
}: {
  accountId: string;
  holding: AccountHoldingRowDto | null;
  source: 'broker' | 'app';
  onClose: () => void;
  when: (iso: string) => string;
}) {
  const [positions, setPositions] = useState<PositionDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = holding !== null;
  // On phones the positions are the cards of Execution › Positions (N681).
  const phone = usePhone();

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPositions(null);
    setError(null);
    apiClient.positions
      .list()
      .then((r) => live && setPositions(r.positions))
      .catch(
        (e: unknown) =>
          live && setError(e instanceof ApiError ? e.message : 'Positions could not be loaded.'),
      );
    return () => {
      live = false;
    };
  }, [open, holding?.instrumentId, holding?.symbol]);

  const rows = holding && positions ? positionsOfHolding(positions, accountId, holding) : [];
  const runsHold = rows.reduce((sum, p) => sum + Number(p.quantity), 0);
  const brokerHolds = holding ? Number(holding.quantity) : 0;
  const columns = positionColumns({
    when: (iso) => (iso ? when(iso) : '—'),
    onClose: () => undefined,
  }).filter((c) => !HIDDEN.has(c.id));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="xl"
      title={holding ? `${holding.words} positions` : 'Positions'}
      description={
        holding
          ? `${source === 'broker' ? 'The broker holds' : 'The account holds'} ${describeHolding(holding.quantity).toLowerCase()}. These are the strategy runs whose own fills hold it.`
          : undefined
      }
    >
      {error ? (
        <Alert>{error}</Alert>
      ) : positions === null ? (
        <p className="text-sm text-ink-muted">Loading positions…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm">
          No strategy run holds this on the account: it was bought or sold outside the app, or
          before the app&apos;s fills began.
        </p>
      ) : (
        <>
          {phone ? (
            <PositionCards
              positions={rows}
              when={(iso) => (iso ? when(iso) : '—')}
              showAccount={false}
            />
          ) : (
            <DataTable
              label={holding ? `${holding.symbol} positions` : 'Positions'}
              columns={columns}
              rows={rows}
              rowKey={(p) => `${p.runtimeId}:${p.instrumentId}`}
            />
          )}
          {source === 'broker' && runsHold !== brokerHolds && (
            <p className="mt-2 text-xs text-ink-muted">
              The runs hold {describeHolding(String(runsHold)).toLowerCase()} in all; the broker
              reports {describeHolding(holding?.quantity ?? '0').toLowerCase()}. The broker&apos;s
              figure is the one that counts.
            </p>
          )}
        </>
      )}
    </Dialog>
  );
}
