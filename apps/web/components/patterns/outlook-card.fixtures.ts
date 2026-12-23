import {
  OutlookSnapshotPush,
  type OutlookCall,
  type OutlookCallWindow,
  type OutlookStoredSnapshot,
} from '@tm/domain';
import type { OutlookResult } from './outlook-results-matrix';

/**
 * Card fixtures for the component test (card wording spec v1, 2026-12-19): the session of Mon
 * 2026-12-21 with the real evening freeze time (Fri 17:48 New York) and a 09:10 pre-open run.
 * Numbers are made up; each series' headline and no-model status follow the pre-commit.
 */
type Push = Parameters<typeof OutlookSnapshotPush.parse>[0];

const ix = (over: Record<string, unknown>) => ({
  setups: [],
  vix: 17.39,
  impliedMove: null,
  coverage: null,
  rebuiltClose: false,
  ...over,
});

const stored = (push: Push, receivedAt: string): OutlookStoredSnapshot => ({
  ...OutlookSnapshotPush.parse(push),
  receivedAt,
});

/** The overnight number into Mon Dec 21, made Fri 15:50 New York and in the app at 15:51. */
export const PRECLOSE = stored(
  {
    day: '2026-12-21',
    snapshot: 'preclose',
    frozenAt: '2026-12-18T20:50:06.000Z',
    version: 'preclose-1-0123456789ab',
    codeVersion: 'index-outlook-preclose 1',
    indexes: [
      ix({
        index: 'spx',
        vix: null,
        predictions: [
          { label: 'co', source: 'base', pUp: 0.56 },
          { label: 'co', source: 'vix', pUp: 0.59 },
        ],
        headline: [{ label: 'co', source: 'vix' }],
        fallbacks: [],
      }),
      ix({
        index: 'ndx',
        vix: null,
        predictions: [
          { label: 'co', source: 'base', pUp: 0.57 },
          { label: 'co', source: 'vix', pUp: 0.6 },
        ],
        headline: [{ label: 'co', source: 'base' }],
        fallbacks: [],
      }),
    ],
  },
  '2026-12-18T20:51:20.000Z',
);

export const EVENING = stored(
  {
    day: '2026-12-21',
    snapshot: 'close',
    frozenAt: '2026-12-18T22:48:13.000Z',
    version: 'baselines-2026-12-c12',
    codeVersion: 'index-outlook 12',
    indexes: [
      ix({
        index: 'spx',
        predictions: [
          { label: 'cc', source: 'base', pUp: 0.54 },
          { label: 'cc', source: 'yesterday', pUp: 0.55 },
          { label: 'cc', source: 'vix', pUp: 0.53 },
          { label: 'cc', source: 'model', pUp: 0.54 },
          { label: 'oc', source: 'base', pUp: 0.53 },
          { label: 'oc', source: 'model', pUp: 0.53 },
          { label: 'co', source: 'base', pUp: 0.56 },
          { label: 'co', source: 'vix', pUp: 0.58 },
          { label: 'co', source: 'model', pUp: 0.57 },
        ],
        headline: [
          { label: 'cc', source: 'base' },
          { label: 'oc', source: 'base' },
          { label: 'co', source: 'vix' },
        ],
        model: {
          status: 'not_passed',
          labels: [
            { label: 'cc', noModel: true, passed: false },
            { label: 'oc', noModel: true, passed: false },
            { label: 'co', noModel: false, passed: false },
          ],
          withheld: null,
          fitThrough: '2024-12-31',
        },
        expectedRange: { move: 0.010955, source: 'vix', level: 17.39 },
      }),
      ix({
        index: 'ndx',
        predictions: [
          { label: 'cc', source: 'base', pUp: 0.55 },
          { label: 'cc', source: 'model', pUp: 0.52 },
          { label: 'oc', source: 'base', pUp: 0.55 },
          { label: 'oc', source: 'model', pUp: 0.55 },
          { label: 'co', source: 'base', pUp: 0.57 },
          { label: 'co', source: 'model', pUp: 0.56 },
        ],
        headline: [
          { label: 'cc', source: 'base' },
          { label: 'oc', source: 'base' },
          { label: 'co', source: 'base' },
        ],
        model: {
          status: 'not_passed',
          labels: [
            { label: 'cc', noModel: false, passed: false },
            { label: 'oc', noModel: true, passed: false },
            { label: 'co', noModel: false, passed: false },
          ],
          withheld: null,
          fitThrough: '2024-12-31',
        },
        weightsEstimated: { members: ['SPCX'], weight: 0.0412 },
        expectedRange: { move: 0.014823, source: 'vxn', level: 23.53 },
      }),
    ],
  },
  '2026-12-18T22:50:32.000Z',
);

export const PREOPEN = stored(
  {
    day: '2026-12-21',
    snapshot: 'preopen',
    frozenAt: '2026-12-21T14:10:05.000Z',
    version: 'baselines-2026-12-c12',
    codeVersion: 'index-outlook 12',
    indexes: [
      ix({
        index: 'spx',
        impliedMove: -0.0021,
        coverage: 0.93,
        predictions: [
          { label: 'cc', source: 'base', pUp: 0.54 },
          { label: 'cc', source: 'premarket', pUp: 0.41 },
          { label: 'cc', source: 'model', pUp: 0.43 },
          { label: 'oc', source: 'base', pUp: 0.53 },
          { label: 'oc', source: 'model', pUp: 0.53 },
        ],
        headline: [
          { label: 'cc', source: 'premarket' },
          { label: 'oc', source: 'base' },
        ],
        model: {
          status: 'not_passed',
          labels: [
            { label: 'cc', noModel: false, passed: false },
            { label: 'oc', noModel: true, passed: false },
          ],
          withheld: null,
          fitThrough: '2024-12-31',
        },
        expectedRange: { move: 0.010955, source: 'vix', level: 17.39 },
      }),
      ix({
        index: 'ndx',
        impliedMove: -0.0034,
        coverage: 0.95,
        predictions: [
          { label: 'cc', source: 'base', pUp: 0.55 },
          { label: 'cc', source: 'premarket', pUp: 0.38 },
          { label: 'cc', source: 'model', pUp: 0.4 },
          { label: 'oc', source: 'base', pUp: 0.55 },
          { label: 'oc', source: 'model', pUp: 0.55 },
        ],
        headline: [
          { label: 'cc', source: 'premarket' },
          { label: 'oc', source: 'base' },
        ],
        model: {
          status: 'not_passed',
          labels: [
            { label: 'cc', noModel: false, passed: false },
            { label: 'oc', noModel: true, passed: false },
          ],
          withheld: null,
          fitThrough: '2024-12-31',
        },
        weightsEstimated: { members: ['SPCX'], weight: 0.0412 },
        expectedRange: { move: 0.014823, source: 'vxn', level: 23.53 },
      }),
    ],
  },
  '2026-12-21T14:10:41.000Z',
);

/** The same pre-open snapshot with S&P 500 "up for the day" marked as passed. */
export const PREOPEN_PASSED: OutlookStoredSnapshot = {
  ...PREOPEN,
  indexes: PREOPEN.indexes.map((i) =>
    i.index === 'spx' && i.model
      ? {
          ...i,
          model: {
            ...i.model,
            labels: i.model.labels.map((l) => (l.label === 'cc' ? { ...l, passed: true } : l)),
          },
        }
      : i,
  ),
};

export const WINDOW: OutlookCallWindow = {
  day: '2026-12-21',
  opensAt: '2026-12-18T21:00:00.000Z',
  closesAt: '2026-12-21T14:30:00.000Z',
  open: true,
};

export const CALL: OutlookCall = {
  day: '2026-12-21',
  index: 'spx',
  direction: 'up',
  confidence: 70,
  reason: 'Strong week, pre-market only a little lower',
  enteredAt: '2026-12-21T13:42:00.000Z',
  revisions: 0,
};

/** Fri 2026-12-18, scored. */
export const RESULT: OutlookResult = {
  day: '2026-12-18',
  outcomes: [
    { day: '2026-12-18', index: 'spx', cc: 0.0042, co: 0.0011, oc: 0.0031, rebuiltClose: false },
    { day: '2026-12-18', index: 'ndx', cc: -0.0023, co: 0.0018, oc: -0.0041, rebuiltClose: false },
  ],
  snapshots: [
    {
      ...EVENING,
      day: '2026-12-18',
      frozenAt: '2026-12-17T22:47:00.000Z',
      receivedAt: '2026-12-17T22:49:00.000Z',
    },
    {
      ...PREOPEN,
      day: '2026-12-18',
      frozenAt: '2026-12-18T14:10:02.000Z',
      receivedAt: '2026-12-18T14:10:30.000Z',
    },
  ],
  calls: [{ ...CALL, day: '2026-12-18', enteredAt: '2026-12-18T13:55:00.000Z', confidence: 60 }],
};
