import type {
  LabCandidate,
  LabEventRunResult,
  LabRunResult,
  OutlookOutcome,
  StudyRegisterUpload,
  StudyResultsUpload,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { CALL, EVENING, PREOPEN } from '@/components/patterns/outlook-card.fixtures';
import {
  agentCandidate,
  agentEventResult,
  agentLabRun,
  agentModelReport,
  agentOutlookDay,
  agentOutlookScores,
  agentOutlookSnapshot,
  agentSavedEvent,
  agentSearchResult,
  agentStudy,
  eventLockboxState,
  labRunKind,
  resultHead,
} from './pattern-shapes';
import { PATTERN_TOOLS } from './pattern-tools';

/** N979 (ADR 0249): Patterns tools give verdicts, settings, counts and percentages only (N964). */

const label = (k: string) => `Label of ${k}`;

const candidate: LabCandidate = {
  key: 'rsi2|le|0.2',
  atoms: [{ col: 3, column: 'rsi_2', side: 'le', q: 0.2, level: 13.579246 }],
  foldsChosen: 4,
  firstChosen: 2020,
  years: [
    {
      year: 2021,
      events: 50,
      days: 40,
      sessions: 252,
      mean: 0.0012,
      sharpe: 0.8,
      t: 1.9,
      hitRate: 0.55,
      levels: [24.681357],
      outOfSample: true,
    },
  ],
  events: 300,
  days: 220,
  mean: 0.001,
  sharpe: 0.7,
  t: 2.1,
  dsrRaw: 0.9,
  dsrEffective: 0.6,
  yearsPositive: 5,
  oosYears: 6,
  bias: {
    missingEvents: 0.01,
    worstExcess: 0.0004,
    worstMean: 0.0003,
    worstDsrEffective: 0.4,
    departedExcess: 0.0002,
    averageMean: 0.0009,
  },
  verdict: { code: 'not_significant', text: 'Not significant once the tries are counted.' },
};

const searchResult: LabRunResult = {
  runId: 'r1',
  engine: 'lab 1.4',
  seed: 7,
  fingerprint: 'abc',
  seconds: { load: 1, total: 2 },
  folds: [2020, 2021],
  trials: { total: 10, search: 8, control: 2, effective: 5, effectiveRatio: 0.5, perFold: 4 },
  features: [],
  screens: [],
  candidates: [candidate],
  control: { candidates: 3, p95: 2.4, best: 2.6 },
  method: { days: 100, mean: 0.001, t: 1.1, controlT: 0.9 },
  dataset: { rows: 1000, days: 200, features: 50, unpricedByYear: { '2016': 3 } },
};

const eventResult: LabEventRunResult = {
  kind: 'event',
  runId: 'r2',
  engine: 'lab-event 3',
  seconds: { load: 1, total: 2 },
  count: {
    events: 120,
    apart: 110,
    years: 9,
    firstDay: '2016-02-01',
    lastDay: '2024-11-29',
    instruments: 1,
    bars: 2260,
    trueBars: 130,
    unknownBars: 0,
    minimum: { events: 30, years: 3 },
    enough: true,
  },
  list: [
    { symbol: 'QQQ', day: '2016-02-01', entryDay: '2016-02-02' },
    { symbol: 'QQQ', day: '2017-05-17', entryDay: '2017-05-18' },
  ],
  verdict: { code: 'none', text: 'No difference after the event.' },
  notes: ['A note.'],
  ladder: {
    tries: 2,
    rungs: [
      {
        setting: 'As run',
        events: 120,
        apart: 110,
        verdict: 'none',
        move: 0.004,
        yardsticks: [{ key: 'average', diff: 0.001, pass: false }],
        passRate: 0.05,
      },
    ],
  },
};

const objective = {
  universe: 'sp500' as const,
  side: 'long' as const,
  win: { kind: 'forward_return' as const, sessions: 5 },
  costs: { slippageBps: 5 },
  searchFrom: '2016-01-04',
  searchTo: '2024-12-31',
  period: 'day' as const,
  source: {
    kind: 'event' as const,
    event: { kind: 'group' as const, id: 'g', op: 'all' as const, items: [] },
    symbols: {},
    on: { kind: 'named' as const, symbol: 'QQQ' },
    watch: { kind: 'same' as const },
    count: 'first' as const,
    cooldown: 5,
    ladder: true,
  },
};

describe('discovery runs for AI tools', () => {
  it('names the type, ladder included', () => {
    expect(labRunKind({ source: { kind: 'search' } })).toBe('search');
    expect(labRunKind({})).toBe('search');
    expect(labRunKind(objective as never)).toBe('ladder');
  });

  it('keeps a candidate’s conditions as side and percentile, never the threshold', () => {
    const c = agentCandidate(candidate, label);
    expect(c.conditions).toEqual([
      {
        column: 'rsi_2',
        label: 'Label of rsi_2',
        side: 'le',
        percentile: 20,
        words: 'Label of rsi_2 at or below its 20th percentile',
      },
    ]);
    expect(c.failedBecause).toBe('Not significant once the tries are counted.');
    const text = JSON.stringify(agentSearchResult(searchResult, label));
    expect(text).not.toContain('13.579');
    expect(text).not.toContain('24.681');
    expect(text).not.toMatch(/"levels?"/);
  });

  it('gives an event run’s figures and lines without its list of events', () => {
    const r = agentEventResult(eventResult, { tested: 4, chance: 0.2 }, objective);
    const text = JSON.stringify(r);
    expect(text).not.toContain('2017-05-17');
    expect(text).not.toContain('"list"');
    expect(r.countLine).toContain('120 events, 110 kept apart by the window');
    expect(r.tallyLine).toBeNull(); // no screen, so no tally
    expect(r.ladder?.rungs[0]?.setting).toBe('As run');
    expect(resultHead(eventResult)).toMatchObject({ events: 120, verdict: { code: 'none' } });
    expect(resultHead(searchResult)).toMatchObject({ candidates: 1, heldUp: 0 });
  });

  it('lists a run with its objective and source in words', () => {
    const run = agentLabRun(
      {
        id: 'id1',
        runNo: 12,
        objective: objective as never,
        lockbox: { from: '2025-01-02', to: '2026-12-30', committedAt: '2026-12-31T12:00:00.000Z' },
        seed: 1,
        trialCap: 10,
        maxConditions: 3,
        status: 'done',
        stage: null,
        progress: null,
        message: null,
        error: null,
        hostConnectionId: 'c1',
        requestedAt: '2026-12-31T12:00:00.000Z',
        receivedAt: null,
        startedAt: null,
        finishedAt: null,
        stateAt: null,
        benchmarkOf: null,
      },
      'https://app.example',
      null,
      resultHead(eventResult),
    );
    expect(run).toMatchObject({
      type: 'ladder',
      barSize: 'day',
      events: 120,
      ranOn: { connectionId: 'c1' },
      url: 'https://app.example/pattern-lab/runs/12',
      objective: {
        lockbox: { from: '2025-01-02', to: '2026-12-30' },
        source: {
          kind: 'event',
          lookedFor: { words: 'QQQ' },
          watched: { words: 'watched on QQQ' },
          counts: 'the first bar it becomes true',
          side: 'rise',
          sideWords: 'a rise',
          tries: 1,
          window: { bars: 5 },
        },
      },
    });
    // The side a run tests is shown so a reviewer can check it (N986).
    const either = agentLabRun(
      {
        id: 'id2',
        runNo: 13,
        objective: { ...objective, source: { ...objective.source, side: 'either' } } as never,
        lockbox: { from: '2025-01-02', to: '2026-12-30', committedAt: '2026-12-31T12:00:00.000Z' },
        seed: 1,
        trialCap: 10,
        maxConditions: 3,
        status: 'done',
        stage: null,
        progress: null,
        message: null,
        error: null,
        hostConnectionId: 'c1',
        requestedAt: '2026-12-31T12:00:00.000Z',
        receivedAt: null,
        startedAt: null,
        finishedAt: null,
        stateAt: null,
        benchmarkOf: null,
      },
      'https://app.example',
      null,
      resultHead(eventResult),
    );
    expect(run.reviewNote).toBeNull();
    expect(either.reviewNote).toBeNull();
    expect(either.objective.source).toMatchObject({
      side: 'either',
      sideWords: 'a rise or a fall (2 tries)',
      tries: 2,
    });
  });
});

describe('saved events for AI tools', () => {
  const saved = {
    id: 's1',
    runNo: 12,
    savedAt: '2026-12-31T12:00:00.000Z',
    engine: 'lab-event 3',
    family: '{}',
    definition: { lockbox: { from: '2025-01-02', to: '2026-12-30' } },
    lockboxCount: { events: 31, at: '2026-12-31T13:00:00.000Z' },
    opening: null,
    openings: 0,
    forward: {
      rows: [
        {
          symbol: 'QQQ',
          day: '2026-12-29',
          kind: 'outcome' as const,
          move: 0.0213579,
          engine: 'lab-event 3',
        },
        {
          symbol: 'QQQ',
          day: '2026-12-30',
          kind: 'outcome' as const,
          move: -0.01,
          engine: 'lab-event 3',
        },
        {
          symbol: 'QQQ',
          day: '2026-12-31',
          kind: 'seen' as const,
          move: null,
          engine: 'lab-event 4',
        },
      ],
      lastPass: null,
    },
  };

  it('gives the forward record as counts and percentages, never its rows', () => {
    const s = agentSavedEvent(saved, 'https://app.example');
    expect(s.forward).toMatchObject({
      events: 3,
      seen: 1,
      windowComplete: 2,
      sharePositive: 0.5,
      codeChanged: true,
    });
    expect(s.forward.averageMove).toBeCloseTo(0.00567895, 8);
    expect(s.lockbox.state).toBe('ready_to_open');
    const text = JSON.stringify(s);
    expect(text).not.toContain('2026-12-29');
    expect(text).not.toContain('0.0213579');
  });

  it('names the lockbox state', () => {
    expect(eventLockboxState({ lockboxCount: null, opening: null })).toBe('not_counted');
    expect(eventLockboxState({ lockboxCount: { events: 3, at: '' }, opening: null })).toBe(
      'closed',
    );
  });
});

describe('the index outlook record for AI tools', () => {
  it('gives probabilities and the model’s test state, never VIX, ranges or implied moves', () => {
    const text = JSON.stringify([EVENING, PREOPEN].map(agentOutlookSnapshot));
    expect(text).not.toMatch(/"vix":|impliedMove|expectedRange|coverage/);
    expect(text).not.toContain('17.39');
    expect(text).toContain('"pUp"');
  });

  it('scores a finished session without the size of the move', () => {
    const outcome: OutlookOutcome = {
      day: '2026-12-21',
      index: 'spx',
      cc: 0.0123456,
      co: -0.0045678,
      oc: 0.0169134,
      rebuiltClose: false,
    };
    const day = agentOutlookDay(
      { day: '2026-12-21', outcomes: [outcome], snapshots: [EVENING, PREOPEN], calls: [CALL] },
      null,
    );
    const text = JSON.stringify(day);
    expect(text).not.toMatch(/0\.0123|0\.00456|0\.0169|"ret"/);
    const cc = day.indexes[0]?.series.find((s) => s.label === 'cc');
    expect(cc?.wentUp).toBe(true);
    const scores = agentOutlookScores([day]);
    expect(scores.length).toBeGreaterThan(0);
    for (const s of scores) expect(s.sessions).toBeGreaterThan(0);
  });
});

describe('model and study reports for AI tools', () => {
  it('keeps a report’s verdict and pass tests as yes/no only', () => {
    const r = agentModelReport({
      verdict: { promoted: false, why: 'failed §5 on 2022-2024', annual: 0.12 },
      pass: {
        passed: false,
        ic: { passed: true, model: 0.031 },
        portfolio: { passed: false, model: { annual_return: 0.09 } },
      },
      periods: { walk: { portfolio: { top: { equity: [10000, 10100] } } } },
    });
    expect(r).toEqual({
      verdict: { promoted: false, why: 'failed §5 on 2022-2024' },
      passTests: { passed: false, ic: true, portfolio: false },
    });
  });

  it('shares a study’s bar figures only in percentages, ratios, t values and counts', () => {
    const registration = {
      key: 'study-x',
      title: 'X',
      universe: 'S&P 500',
      window: '2016-2024',
      hypothesis: { claim: 'Gaps fill.', mechanism: '', source: '' },
      test: { event: '', rule: '', horizons: '', controls: '', costs: '', significance: '' },
      bar: {} as never,
    } as StudyRegisterUpload;
    const bar = {
      scopes: [{ id: 'd10', label: '10 days' }],
      conditions: [
        {
          id: 'gap',
          label: 'Raw gap ≥ 0.10%',
          type: 'threshold',
          actual: 'raw_gap',
          op: '>=',
          bound: 0.001,
          unit: 'pct',
        },
        {
          id: 'px',
          label: 'Level ≥ 400',
          type: 'threshold',
          actual: 'level',
          op: '>=',
          bound: 400,
          unit: 'number',
        },
      ],
      within: 'all',
      across: 'any',
      statement: 'Both.',
    };
    const result = {
      key: 'study-x',
      outcome: 'completed',
      verdict: 'met',
      actuals: { d10: { raw_gap: 0.0018, level: 432.1987 } },
      ranAt: '2026-12-01',
      completedAt: '2026-12-02',
      keyData: { facts: [{ label: 'Close', value: '432.20' }] },
      execution: { where: 'companion', summary: '', phases: [], deviations: [] },
      tables: [],
      additions: [],
    } as unknown as StudyResultsUpload;
    const s = agentStudy({
      number: 4,
      title: 'X',
      status: 'completed',
      registration,
      bar,
      registeredAt: new Date('2026-12-01T00:00:00Z'),
      result,
    });
    expect(s.study).toBe('STUDY-4');
    expect(s.verdict).toBe('met');
    expect(s.scopes?.[0]?.conditions).toEqual([
      { id: 'gap', state: 'met', value: 0.0018 },
      { id: 'px', state: 'met', value: null },
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain('432.1987');
    expect(text).not.toContain('432.20');
  });
});

describe('the Patterns tools', () => {
  it('are read only and say what they leave out', () => {
    for (const t of PATTERN_TOOLS) {
      expect(t.scope, t.name).toBe('read');
      expect(t.description, t.name).toMatch(/Read only|Left out|owner/);
    }
  });
});
