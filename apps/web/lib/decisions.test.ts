import type { ExecutionStatusDto, IncidentDto, RuntimeSummaryDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { decisions, FEED_GRACE_MS } from './decisions';

const NOW = Date.parse('2026-12-02T15:00:00Z');

const run = (id: string, extra: Partial<RuntimeSummaryDto> = {}) =>
  ({
    id,
    strategyId: `s-${id}`,
    strategyName: `Run ${id}`,
    strategyNumber: null,
    status: 'running',
    pauseReason: null,
    awaitingConfirmation: false,
    ...extra,
  }) as RuntimeSummaryDto;

const incident = (id: string, extra: Partial<IncidentDto>) =>
  ({
    id,
    kind: 'repeated_rejects',
    runtimeId: null,
    accountId: null,
    summary: `Summary ${id}`,
    details: {},
    pausedRuntimes: 0,
    openedAt: new Date(NOW - 60_000).toISOString(),
    ...extra,
  }) as IncidentDto;

const status = (runtimes: RuntimeSummaryDto[], incidents: IncidentDto[]) =>
  ({
    todaySession: '2026-12-02',
    halted: null,
    runtimes,
    incidents,
    recentlyClosed: [],
  }) as ExecutionStatusDto;

describe('decisions', () => {
  it('is empty when nothing waits', () => {
    expect(decisions(status([run('a')], []), NOW)).toEqual([]);
  });

  it('makes one row for an incident that paused three runs', () => {
    const summary = 'Orders or positions do not match the broker.';
    const rows = decisions(
      status(
        [
          run('a', { status: 'paused', pauseReason: summary }),
          run('b', { status: 'paused', pauseReason: summary }),
          run('c', { status: 'paused', pauseReason: summary }),
          run('d'),
        ],
        [incident('i1', { kind: 'reconciliation_mismatch', summary, pausedRuntimes: 3 })],
      ),
      NOW,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('incident');
    expect(rows[0]!.kind === 'incident' && rows[0]!.paused.map((r) => r.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('lists a paused run no incident explains, and a run awaiting Confirm Start', () => {
    const rows = decisions(
      status(
        [
          run('a', { status: 'paused', pauseReason: 'Paused by you' }),
          run('b', { awaitingConfirmation: true }),
          run('c', { status: 'stopped', awaitingConfirmation: true }),
        ],
        [],
      ),
      NOW,
    );
    expect(rows.map((r) => r.key)).toEqual(['paused:a', 'confirm:b']);
  });

  it('leaves out account warnings and fresh feed incidents, keeps long ones', () => {
    const rows = decisions(
      status(
        [],
        [
          incident('w', { kind: 'account_shortfall' }),
          incident('d', { kind: 'account_drift' }),
          incident('fresh', { kind: 'stale_data' }),
          incident('long', {
            kind: 'feed_loss',
            openedAt: new Date(NOW - FEED_GRACE_MS - 1000).toISOString(),
          }),
          incident('loss', { kind: 'account_daily_loss' }),
        ],
      ),
      NOW,
    );
    expect(rows.map((r) => r.key)).toEqual(['incident:long', 'incident:loss']);
  });

  it('makes all trading paused one row, not one per run', () => {
    const rows = decisions(
      {
        ...status(
          [
            run('a', { status: 'paused', pauseReason: 'Kill switch engaged' }),
            run('b', { status: 'paused', pauseReason: 'Kill switch engaged' }),
          ],
          [],
        ),
        halted: { at: new Date(NOW).toISOString(), reason: 'Checking the news' },
      },
      NOW,
    );
    expect(rows).toEqual([
      {
        kind: 'halted',
        key: 'halted',
        at: new Date(NOW).toISOString(),
        reason: 'Checking the news',
        paused: 2,
      },
    ]);
  });
});
