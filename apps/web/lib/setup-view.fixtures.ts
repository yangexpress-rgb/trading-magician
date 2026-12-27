import type { SetupState } from '@tm/db';
import type { SetupInputs } from './setup-view';

/** Fixtures for Patterns › Setup's tests (N909). */
// Monday Dec 28, 2026, 10:00 New York.
export const now = new Date('2026-12-28T15:00:00Z');

export const state = (over: Partial<SetupState> = {}): SetupState => ({
  studio: {
    name: 'Mac Studio',
    seenAt: '2026-12-28T14:55:00.000Z',
    usedAt: '2026-12-28T14:59:00.000Z',
    version: '0.4.0',
    platform: 'darwin-arm64',
    commit: '83eb814086e021c053b3e80da6bea1ddd48f239c',
    report: null,
    reportAt: null,
  },
  store: {
    receivedAt: '2026-12-28T04:10:00.000Z',
    storeVersion: '42',
    dataThrough: '2026-12-24',
    payload: {
      madeAt: '2026-12-28T04:09:00.000Z',
      storeVersion: '42',
      dataThrough: '2026-12-24',
      datasets: [
        {
          id: 'daily_bars',
          label: 'Daily bars',
          vendor: 'alpaca',
          feed: 'sip',
          symbols: 700,
          rows: 1_500_000,
          firstDay: '2016-01-04',
          lastDay: '2026-12-24',
          dataThrough: '2026-12-24',
          updatedAt: '2026-12-28T04:00:00.000Z',
          gapCount: 0,
          gapSample: [],
        },
        {
          id: 'surprise',
          label: 'Something new',
          vendor: 'alpaca',
          feed: null,
          symbols: 1,
          rows: 2,
          firstDay: null,
          lastDay: null,
          dataThrough: null,
          updatedAt: null,
          gapCount: 0,
          gapSample: [],
        },
      ],
      prices: {
        checkedAt: '2026-12-28T04:05:00.000Z',
        daily: { stocks: 50, bars: 12_000, reproduced: 12_000, adjustedBars: 300 },
        fiveMinute: null,
        differing: 0,
        differences: [],
        failed: null,
      },
    },
  },
  outlook: {
    snapshots: [
      {
        snapshot: 'preopen',
        day: '2026-12-24',
        frozenAt: '2026-12-24T14:10:20.000Z',
        receivedAt: '2026-12-24T14:10:40.000Z',
      },
    ],
    outcome: { day: '2026-12-24', receivedAt: '2026-12-24T18:31:00.000Z' },
    record: { firstDay: '2026-12-18', lastDay: '2026-12-28', rows: 20 },
  },
  heartbeats: [{ service: 'worker', beatAt: '2026-12-28T14:59:40.000Z' }],
  alerts: {},
  runs: {},
  changes: [],
  ...over,
});

export const input = (over: Partial<SetupInputs> = {}): SetupInputs => ({
  state: state(),
  lab: null,
  railway: { commit: 'cbe8d6d0000000' },
  runner: { runsOn: 'studio', changedAt: '2026-12-24T20:00:00.000Z' },
  code: { studioBars: ['1d', '1h', '5m'], minutesFrom: '2016-01-04', optionsOnStudio: true },
  now,
  ...over,
});
