import type { StrategyDefinition } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { runStateLine, type RunStateInput } from './run-state-line';

const base: RunStateInput = {
  status: 'running',
  awaitingConfirmation: false,
  startedAt: '2026-12-01T14:30:00.000Z',
  stoppedAt: null,
  definition: null,
  machine: undefined,
  process: undefined,
  latestCycle: null,
};

describe('runStateLine', () => {
  it('says paused, awaiting confirmation or stopped first', () => {
    expect(runStateLine({ ...base, status: 'paused' })).toEqual({ label: 'Paused', since: null });
    expect(runStateLine({ ...base, awaitingConfirmation: true }).label).toBe(
      'Waiting for you to confirm Start',
    );
    expect(runStateLine({ ...base, status: 'stopped', stoppedAt: 'x' })).toEqual({
      label: 'Stopped',
      since: 'x',
    });
  });

  it('follows the latest cycle of an Entry/Exit run', () => {
    expect(runStateLine(base)).toEqual({ label: 'Waiting for Entry', since: base.startedAt });
    const cycle = {
      status: 'open',
      entryTriggeredAt: '2026-12-01T14:31:00.000Z',
      positionOpenedAt: '2026-12-01T14:32:00.000Z',
      closedAt: null,
    };
    expect(runStateLine({ ...base, latestCycle: cycle })).toEqual({
      label: 'Holding',
      since: '2026-12-01T14:32:00.000Z',
    });
    expect(
      runStateLine({ ...base, latestCycle: { ...cycle, status: 'entry_working' } }).label,
    ).toBe('Entering');
    expect(
      runStateLine({ ...base, latestCycle: { ...cycle, status: 'closed', closedAt: 'c' } }),
    ).toEqual({ label: 'Waiting for Entry', since: 'c' });
  });

  it('names a state machine run’s state and the day it switched', () => {
    const definition = {
      machine: {
        states: [
          { id: 'inv', name: 'Invested', targets: [] },
          { id: 'cash', name: 'Cash', targets: [] },
        ],
      },
    } as unknown as StrategyDefinition;
    const machine = {
      start: { stateId: 'inv', on: '2026-11-02' },
      switches: [{ on: '2026-11-20', fromStateId: 'inv', toStateId: 'cash' }],
      nextSeq: 2,
    };
    expect(runStateLine({ ...base, definition, machine })).toEqual({
      label: 'In Cash',
      since: '2026-11-20',
    });
    expect(runStateLine({ ...base, definition, machine: { ...machine, switches: [] } })).toEqual({
      label: 'In Invested',
      since: '2026-11-02',
    });
  });
});
