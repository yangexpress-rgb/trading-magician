'use client';

import type { HeldSendDto } from '@tm/contracts';
import { Alert, Button, TextField } from '@tm/ui';
import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { subscribeLive } from '@/lib/live-events';

/**
 * N960 (ADR 0243): TradeStation orders whose answer was lost and that no order
 * at TradeStation matched. The account's runs stay paused until the owner looks
 * at TradeStation and says whether the order was placed. Nothing is guessed.
 */
export function HeldSends() {
  const [held, setHeld] = useState<HeldSendDto[]>([]);
  const [orderIds, setOrderIds] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setHeld((await apiClient.brokers.heldSends()).held);
    } catch {
      // The list is a helper; the paused runs and the incident already say what is wrong.
    }
  }, []);
  useEffect(() => {
    void load();
    return subscribeLive({ onChange: () => void load() });
  }, [load]);

  if (held.length === 0) return null;

  const settle = async (send: HeldSendDto, outcome: 'placed' | 'not_placed') => {
    setBusy(send.id);
    setError(null);
    try {
      const brokerOrderId = orderIds[send.id]?.trim();
      await apiClient.brokers.releaseSend(send.id, {
        outcome,
        ...(outcome === 'placed' && brokerOrderId ? { brokerOrderId } : {}),
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not settle the order.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="held-sends-heading" className="space-y-2">
      <h3 id="held-sends-heading" className="font-medium">
        Orders to check at TradeStation
      </h3>
      <p className="text-sm text-ink-muted">
        The app sent these orders but lost TradeStation&rsquo;s answer, and no order there matched.
        The account&rsquo;s runs are paused. Look in TradeStation, then say whether each was placed.
      </p>
      {error && <Alert>{error}</Alert>}
      <ul className="space-y-2">
        {held.map((s) => (
          <li key={s.id} className="flex flex-wrap items-end gap-2 rounded border p-2 text-sm">
            <span className="text-content">
              {s.account}: {s.side} {s.quantity} {s.symbol}, sent{' '}
              {new Date(s.createdAt).toLocaleString()}
            </span>
            <TextField
              name={`order-${s.id}`}
              label="TradeStation order number (if placed)"
              value={orderIds[s.id] ?? ''}
              onChange={(e) => setOrderIds({ ...orderIds, [s.id]: e.target.value })}
            />
            <Button
              disabled={busy === s.id || !orderIds[s.id]?.trim()}
              onClick={() => void settle(s, 'placed')}
            >
              It was placed
            </Button>
            <Button disabled={busy === s.id} onClick={() => void settle(s, 'not_placed')}>
              It was not placed
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
