import { describe, expect, it } from 'vitest';
import {
  OUTLOOK_SERIES,
  OutlookCallInput,
  OutlookOutcomePush,
  OutlookSnapshotPush,
  outlookCallPUp,
  outlookCallTier,
  outlookCallWindow,
  outlookExpectedRange,
  outlookLead,
  outlookModelNumber,
  outlookRuleWords,
  OUTLOOK_MODEL_NOT_PASSED,
  outlookResultLines,
  outlookResultRows,
  outlookNyDayTime,
  outlookNyTime,
  outlookSessionWords,
  OUTLOOK_CARD_LABELS,
  OUTLOOK_LABEL_TAGS,
  outlookLabelExplainer,
  outlookLabelWords,
  outlookLeftOutLine,
  outlookLeftOutWords,
  outlookPriorName,
  outlookPriorSession,
  outlookShortDay,
  OUTLOOK_SOURCE_NAMES,
  outlookRevisedWords,
  outlookScore,
  outlookShownDay,
  OUTLOOK_RELEASED_BY,
  outlookMissingWords,
  outlookNextOvernight,
  outlookReleaseAt,
  outlookRunName,
  outlookShownNumbers,
  outlookShownRange,
  outlookSnapshotCounts,
  outlookTier,
} from './index-outlook';

/** A pre-close snapshot for `day`: the overnight number alone, SPX only. */
const preclose = (day: string, receivedAt: string) => ({
  ...OutlookSnapshotPush.parse({
    day,
    snapshot: 'preclose',
    frozenAt: '2026-12-17T20:50:04.000Z',
    version: 'preclose-1-0123456789ab',
    codeVersion: 'index-outlook-preclose 1',
    indexes: [
      {
        index: 'spx',
        predictions: [
          { label: 'co', source: 'base', pUp: 0.55 },
          { label: 'co', source: 'vix', pUp: 0.61 },
        ],
        headline: [{ label: 'co', source: 'vix' }],
        setups: [],
        vix: null,
        impliedMove: null,
        coverage: null,
        rebuiltClose: false,
      },
    ],
  }),
  receivedAt,
});

describe('daily index outlook (N793)', () => {
  it('has six series; the overnight ones are made before the close and in the evening (reading 62)', () => {
    expect(OUTLOOK_SERIES.map((s) => s.key)).toEqual([
      'index-v1-spx-cc',
      'index-v1-spx-oc',
      'index-v1-spx-co',
      'index-v1-ndx-cc',
      'index-v1-ndx-oc',
      'index-v1-ndx-co',
    ]);
    for (const s of OUTLOOK_SERIES)
      expect(s.snapshots).toEqual(s.label === 'co' ? ['preclose', 'close'] : ['close', 'preopen']);
  });

  it('opens the call window at the prior close and shuts it at 09:30', () => {
    // Thursday 2026-12-17 evening: the call is for Friday the 18th.
    const evening = outlookCallWindow(new Date('2026-12-17T22:00:00Z'));
    expect(evening).toEqual({
      day: '2026-12-18',
      opensAt: '2026-12-17T21:00:00.000Z',
      closesAt: '2026-12-18T14:30:00.000Z',
      open: true,
    });
    // 09:29:59 New York still counts; 09:30:00 is the next session's window, not yet open.
    expect(outlookCallWindow(new Date('2026-12-18T14:29:59Z'))).toMatchObject({
      day: '2026-12-18',
      open: true,
    });
    expect(outlookCallWindow(new Date('2026-12-18T14:30:00Z'))).toMatchObject({
      day: '2026-12-21',
      opensAt: '2026-12-18T21:00:00.000Z',
      open: false,
    });
    // Saturday: Monday's call, open since Friday's close.
    expect(outlookCallWindow(new Date('2026-12-19T15:00:00Z'))).toMatchObject({
      day: '2026-12-21',
      open: true,
    });
  });

  it('takes only the six confidence steps', () => {
    const call = { index: 'spx', direction: 'up', confidence: 70 };
    expect(OutlookCallInput.safeParse(call).success).toBe(true);
    expect(OutlookCallInput.safeParse({ ...call, confidence: 72 }).success).toBe(false);
    expect(OutlookCallInput.safeParse({ ...call, confidence: 50 }).success).toBe(false);
    expect(OutlookCallInput.safeParse({ ...call, index: 'spy' }).success).toBe(false);
  });

  it('reads a call as a probability of an up day, with its tier', () => {
    expect(outlookCallPUp({ direction: 'up', confidence: 70 })).toBeCloseTo(0.7, 12);
    expect(outlookCallPUp({ direction: 'down', confidence: 70 })).toBeCloseTo(0.3, 12);
    expect([55, 60, 70, 75, 80].map(outlookCallTier)).toEqual([
      'no_edge',
      'lean',
      'lean',
      'strong',
      'strong',
    ]);
    expect([0.5, 0.56, 0.44, 0.65, 0.35, 0.3].map(outlookTier)).toEqual([
      'no_edge',
      'lean',
      'lean',
      'strong',
      'strong',
      'strong',
    ]);
  });
});

describe('frozen snapshots and scoring (N794)', () => {
  it('counts a snapshot by the server arrival time: 09:30 for the day, 04:00 for the overnight call', () => {
    // 2026-12-18 is in winter time: 09:30 New York is 14:30Z, 04:00 is 09:00Z.
    const day = '2026-12-18';
    expect(outlookSnapshotCounts(day, 'preopen', 'cc', '2026-12-18T14:29:59Z')).toBe(true);
    expect(outlookSnapshotCounts(day, 'preopen', 'cc', '2026-12-18T14:30:00Z')).toBe(false);
    expect(outlookSnapshotCounts(day, 'preopen', 'oc', '2026-12-18T14:10:00Z')).toBe(true);
    expect(outlookSnapshotCounts(day, 'preopen', 'co', '2026-12-18T14:10:00Z')).toBe(false);
    expect(outlookSnapshotCounts(day, 'close', 'co', '2026-12-17T21:40:00Z')).toBe(true);
    expect(outlookSnapshotCounts(day, 'close', 'co', '2026-12-18T08:59:59Z')).toBe(true);
    expect(outlookSnapshotCounts(day, 'close', 'co', '2026-12-18T09:00:00Z')).toBe(false);
    // A late evening snapshot still counts for the day itself until the open.
    expect(outlookSnapshotCounts(day, 'close', 'cc', '2026-12-18T09:00:00Z')).toBe(true);
    // Summer time: 09:30 New York is 13:30Z.
    expect(outlookSnapshotCounts('2026-07-01', 'preopen', 'cc', '2026-07-01T13:29:00Z')).toBe(true);
    expect(outlookSnapshotCounts('2026-07-01', 'preopen', 'cc', '2026-07-01T13:30:00Z')).toBe(
      false,
    );
  });

  it('scores a probability against the return, a tie counting as down', () => {
    expect(outlookScore(0.7, 0.004)).toMatchObject({ up: true, hit: true });
    expect(outlookScore(0.7, 0.004).brier).toBeCloseTo(0.09, 10);
    expect(outlookScore(0.7, 0.004).logLoss).toBeCloseTo(-Math.log(0.7), 10);
    expect(outlookScore(0.7, 0)).toMatchObject({ up: false, hit: false });
    expect(outlookScore(0.5, 0.01).hit).toBeNull();
    expect(Number.isFinite(outlookScore(1, -0.01).logLoss)).toBe(true);
  });

  it('accepts a snapshot push and refuses a probability outside 0 to 1', () => {
    const push = {
      day: '2026-12-21',
      snapshot: 'preopen',
      frozenAt: '2026-12-21T14:10:05.000Z',
      version: 'baselines-2026-12',
      codeVersion: 'index-outlook 1',
      indexes: [
        {
          index: 'spx',
          predictions: [
            { label: 'cc', source: 'base', pUp: 0.541 },
            { label: 'cc', source: 'premarket', pUp: 0.71 },
            { label: 'oc', source: 'base', pUp: 0.534 },
          ],
          setups: [{ key: 'premarket_up', name: 'Strong pre-market, up' }],
          vix: 20.4,
          impliedMove: 0.0113,
          coverage: 0.93,
          rebuiltClose: false,
        },
      ],
    };
    const parsed = OutlookSnapshotPush.parse(push);
    expect(outlookLead(parsed.indexes[0]!.predictions, 'cc')).toEqual({
      source: 'premarket',
      pUp: 0.71,
    });
    expect(outlookLead(parsed.indexes[0]!.predictions, 'oc')).toEqual({
      source: 'base',
      pUp: 0.534,
    });
    expect(outlookLead(parsed.indexes[0]!.predictions, 'co')).toBeUndefined();
    const bad = structuredClone(push);
    bad.indexes[0]!.predictions[0]!.pUp = 1.2;
    expect(OutlookSnapshotPush.safeParse(bad).success).toBe(false);
    expect(outlookExpectedRange(20.4)).toBeCloseTo(0.01285, 4);
    // Each index's own range, named by its source (owner, 2026-12-18). A snapshot frozen before
    // ranges were sent gives SPX its VIX range and NDX none, never SPX's.
    const vxn = { move: 0.01482, source: 'vxn' as const, level: 23.53 };
    expect(outlookShownRange('ndx', [{ vix: 17.39, expectedRange: vxn }])).toEqual(vxn);
    expect(outlookShownRange('ndx', [{ vix: 17.39 }, { vix: 17.39, expectedRange: vxn }])).toEqual(
      vxn,
    );
    expect(outlookShownRange('ndx', [{ vix: 17.39 }])).toBeNull();
    expect(outlookShownRange('spx', [{ vix: 17.39 }])).toMatchObject({
      source: 'vix',
      level: 17.39,
    });
    expect(
      OutlookSnapshotPush.safeParse({
        ...push,
        indexes: [{ ...push.indexes[0], expectedRange: { ...vxn, source: 'vxx' } }],
      }).success,
    ).toBe(false);
    expect(
      OutlookOutcomePush.safeParse({
        day: '2026-12-21',
        codeVersion: 'index-outlook 1',
        outcomes: [{ index: 'ndx', cc: 0.004, co: null, oc: null, rebuiltClose: true }],
      }).success,
    ).toBe(true);
  });

  it('leads with the headline baseline and shows the model beside it, never first (owner, 2026-12-19)', () => {
    const ix = {
      index: 'spx',
      predictions: [
        { label: 'cc', source: 'base', pUp: 0.54 },
        { label: 'cc', source: 'premarket', pUp: 0.31 },
        { label: 'cc', source: 'model', pUp: 0.27 },
        { label: 'oc', source: 'base', pUp: 0.53 },
        { label: 'oc', source: 'vix', pUp: 0.5 },
        { label: 'oc', source: 'model', pUp: 0.53 },
      ],
      setups: [],
      vix: 19,
      impliedMove: -0.002,
      coverage: 0.9,
      rebuiltClose: false,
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
      rules: [
        {
          label: 'cc',
          rule: 3,
          direction: 'down',
          name: 'Candidate rule — being checked live',
          testPeriod: { days: 27, upDays: 2, expectedUpDays: 8.77 },
          live: { days: 0, upDays: 0 },
        },
      ],
    };
    const push = OutlookSnapshotPush.parse({
      day: '2026-12-21',
      snapshot: 'preopen',
      frozenAt: '2026-12-21T14:10:05.000Z',
      version: 'baselines-2026-12-c11',
      codeVersion: 'index-outlook 11',
      indexes: [ix],
    });
    const parsed = push.indexes[0]!;
    // Kept by the schema, not stripped.
    expect(parsed.headline).toHaveLength(2);
    expect(parsed.rules?.[0]?.testPeriod.upDays).toBe(2);
    // The headline baseline leads, even where VIX alone would otherwise (oc).
    expect(outlookLead(parsed.predictions, 'cc', parsed.headline)).toEqual({
      source: 'premarket',
      pUp: 0.31,
    });
    expect(outlookLead(parsed.predictions, 'oc', parsed.headline)).toEqual({
      source: 'base',
      pUp: 0.53,
    });
    // Without a headline the model still never leads.
    expect(outlookLead(parsed.predictions, 'cc')?.source).toBe('premarket');
    // A named headline left out for the day falls back to the base rate, not to another
    // baseline (owner's review of PR 730).
    const noPre = parsed.predictions.filter((p) => p.source !== 'premarket');
    expect(outlookLead(noPre, 'cc', parsed.headline)?.source).toBe('base');
    // A VIX headline (S&P overnight in step 4) left out: the base rate.
    const noVix = parsed.predictions.filter((p) => !(p.label === 'oc' && p.source === 'vix'));
    expect(outlookLead(noVix, 'oc', [{ label: 'oc', source: 'vix' }])?.source).toBe('base');
    expect(outlookModelNumber(parsed, 'cc')).toEqual({
      pUp: 0.27,
      passed: false,
      noModel: false,
      withheld: null,
      fitThrough: '2024-12-31',
      missing: [],
    });
    expect(outlookModelNumber(parsed, 'oc')?.noModel).toBe(true);
    expect(outlookModelNumber(parsed, 'co')).toBeUndefined();
    const shown = outlookShownNumbers([{ ...push, receivedAt: '2026-12-21T14:10:09Z' }], 'spx');
    expect(shown.find((n) => n.label === 'cc')).toMatchObject({
      source: 'premarket',
      pUp: 0.31,
      model: { pUp: 0.27 },
    });
    // A withheld model says why.
    const withheld = {
      ...parsed,
      predictions: parsed.predictions.filter((p) => p.source !== 'model'),
      model: { ...parsed.model!, withheld: "the model's step took over 240 s" },
    };
    expect(outlookModelNumber(withheld, 'cc')).toMatchObject({
      pUp: null,
      withheld: "the model's step took over 240 s",
    });
    expect(outlookRuleWords(parsed.rules![0]!)).toEqual({
      title: 'Candidate rule — being checked live (points to a lower close)',
      record:
        'Test period 2022–2024: fired on 27 days, up on 2; about 9 expected from the pre-market move. Live: no scored days yet.',
    });
    expect(outlookRuleWords({ ...parsed.rules![0]!, live: { days: 1, upDays: 0 } }).record).toMatch(
      /Live so far: 1 day, up on 0\.$/,
    );
    expect(OUTLOOK_MODEL_NOT_PASSED).toBe('not yet proven');
    // One series withheld for the day (no pre-market move), with the inputs that were missing.
    const gone = OutlookSnapshotPush.parse({
      ...push,
      indexes: [
        {
          ...ix,
          predictions: ix.predictions.filter((p) => !(p.label === 'cc' && p.source === 'model')),
          model: {
            ...ix.model,
            labels: [
              {
                label: 'cc',
                noModel: false,
                passed: false,
                withheld: 'pre_move missing at the freeze',
                missing: [
                  { column: 'pre_move', neverMissing: true },
                  { column: 'vol_vvix', neverMissing: false },
                ],
              },
            ],
          },
        },
      ],
    }).indexes[0]!;
    expect(outlookModelNumber(gone, 'cc')).toMatchObject({
      pUp: null,
      withheld: 'pre_move missing at the freeze',
      missing: [
        { column: 'pre_move', neverMissing: true },
        { column: 'vol_vvix', neverMissing: false },
      ],
    });
    // A model may not be the headline.
    expect(
      OutlookSnapshotPush.safeParse({
        ...push,
        indexes: [{ ...ix, headline: [{ label: 'cc', source: 'model' }] }],
      }).success,
    ).toBe(false);
  });

  it('names the series as two segments and their total, by the prior weekday (row-label spec v2)', () => {
    expect(OUTLOOK_CARD_LABELS).toEqual(['co', 'oc', 'cc']);
    // A Monday names Friday; the day after a holiday names the session before the holiday.
    expect(outlookPriorSession('2026-12-21')).toBe('2026-12-18');
    expect(outlookPriorName('2026-12-21')).toBe('Friday');
    expect(outlookPriorSession('2026-12-28')).toBe('2026-12-24');
    expect(outlookPriorName('2026-12-28')).toBe('Thursday');
    expect(outlookPriorName('2026-12-22')).toBe('Monday');
    expect(outlookPriorName(undefined)).toBe('the prior session');
    expect(outlookShortDay('2026-12-18')).toBe('Fri, Dec 18');
    const words = (p: string) => OUTLOOK_CARD_LABELS.map((l) => outlookLabelWords(l, p));
    expect(words('Friday')).toEqual([
      "Open above Friday's close",
      'Close above the open',
      "Close above Friday's close",
    ]);
    expect(OUTLOOK_LABEL_TAGS).toEqual({
      co: 'overnight',
      oc: 'during the session',
      cc: 'the whole day',
    });
    expect(outlookLabelExplainer('co', 'Friday')).toBe(
      "The 9:35 AM level, built from the members' prices, compared with Friday's close. 9:35 is used because opening prices take a few minutes to settle.",
    );
    expect(outlookLabelExplainer('oc', 'Friday')).toBe(
      "The close compared with the same day's 9:35 AM level, which is built from the members' prices.",
    );
    expect(outlookLabelExplainer('cc', 'Friday')).toBe(
      "The close compared with Friday's close: the overnight move and the session together.",
    );
    expect(OUTLOOK_SOURCE_NAMES.premarket).toBe("this morning's pre-market move");
    expect(outlookNyDayTime('2026-12-18T22:48:13Z')).toBe('Fri, Dec 18, 5:48 PM ET');
    expect(outlookNyTime('2026-12-21T13:42:00Z')).toBe('8:42 AM ET');
    expect(outlookSessionWords('2026-12-21')).toBe('Mon, Dec 21, 2026');
  });

  it('a left-out named headline from with_model leads with base (owner, review of PR 731)', () => {
    // The shape the Python test "a left-out headline baseline stays named" gets from
    // with_model: the pre-market move missing at the freeze, premarket still named.
    const preds = (['cc', 'oc'] as const).flatMap((label) =>
      (['base', 'yesterday', 'vix'] as const).map((source) => ({ label, source, pUp: 0.55 })),
    );
    const parsed = OutlookSnapshotPush.parse({
      day: '2026-12-21',
      snapshot: 'preopen',
      frozenAt: '2026-12-21T14:10:05.000Z',
      version: 'baselines-2026-12-c12',
      codeVersion: 'index-outlook 12',
      indexes: [
        {
          index: 'spx',
          predictions: preds,
          setups: [],
          vix: 19,
          impliedMove: null,
          coverage: null,
          rebuiltClose: false,
          fallbacks: [
            { label: 'cc', source: 'premarket', reason: 'pre_move missing at the freeze' },
          ],
          headline: [
            { label: 'cc', source: 'premarket' },
            { label: 'oc', source: 'base' },
          ],
        },
      ],
    }).indexes[0]!;
    expect(outlookLead(parsed.predictions, 'cc', parsed.headline)).toEqual({
      source: 'base',
      pUp: 0.55,
    });
    expect(outlookLead(parsed.predictions, 'oc', parsed.headline)?.source).toBe('base');
    // Without the named headline the card's own order would have led with VIX.
    expect(outlookLead(parsed.predictions, 'cc')?.source).toBe('vix');
  });

  it('shows the session under way until the next overnight number is due, then the next one', () => {
    // Friday 2026-12-18: 11:00 New York is during the session; 17:00 is after the close.
    expect(outlookShownDay(new Date('2026-12-18T16:00:00Z'))).toBe('2026-12-18');
    expect(outlookShownDay(new Date('2026-12-18T22:00:00Z'))).toBe('2026-12-21');
    expect(outlookShownDay(new Date('2026-12-21T13:00:00Z'))).toBe('2026-12-21');
    // It turns at 15:55 New York, five minutes before the close; at 12:55 on Christmas Eve.
    expect(outlookShownDay(new Date('2026-12-18T20:54:59Z'))).toBe('2026-12-18');
    expect(outlookShownDay(new Date('2026-12-18T20:55:00Z'))).toBe('2026-12-21');
    expect(outlookShownDay(new Date('2026-12-24T17:54:59Z'))).toBe('2026-12-24');
    expect(outlookShownDay(new Date('2026-12-24T17:55:00Z'))).toBe('2026-12-28');
    // Before that, the next overnight number is announced with its time; afterwards nothing is.
    expect(outlookNextOvernight(new Date('2026-12-18T16:00:00Z'))).toEqual({
      day: '2026-12-21',
      at: '2026-12-18T20:55:00.000Z',
    });
    expect(outlookNextOvernight(new Date('2026-12-18T20:55:00Z'))).toBeUndefined();
    expect(outlookNextOvernight(new Date('2026-12-19T16:00:00Z'))).toBeUndefined();
  });

  it('each number has one run and one release time, before its period starts (reading 62)', () => {
    expect(OUTLOOK_RELEASED_BY).toEqual({ co: 'preclose', oc: 'preopen', cc: 'preopen' });
    const monday = '2026-12-21';
    expect(outlookReleaseAt(monday, 'co').toISOString()).toBe('2026-12-18T20:55:00.000Z');
    expect(outlookReleaseAt(monday, 'cc').toISOString()).toBe('2026-12-21T14:10:00.000Z');
    expect(outlookRunName('preclose', monday)).toBe('3:55 PM run');
    expect(outlookRunName('preclose', '2026-12-28')).toBe('12:55 PM run');
    expect(outlookRunName('preopen', monday)).toBe('9:10 AM run');
    expect(outlookRunName('close', monday)).toBe('evening run');
    const words = (label: 'co' | 'cc', now: string) =>
      outlookMissingWords(monday, label, new Date(now), monday);
    expect(words('co', '2026-12-18T20:54:00Z')).toBe('due 3:55 PM');
    expect(words('co', '2026-12-18T20:57:00Z')).toBe('due 3:55 PM, not in yet');
    expect(words('co', '2026-12-18T21:00:00Z')).toBe('missed');
    // Before the first pre-close run there was nothing to miss.
    for (const from of [null, '2026-12-22'])
      expect(outlookMissingWords(monday, 'co', new Date('2026-12-21T16:00:00Z'), from)).toBe(
        'no 3:55 PM run yet',
      );
    expect(words('cc', '2026-12-18T21:00:00Z')).toBe('due 9:10 AM');
    expect(words('cc', '2026-12-21T14:20:00Z')).toBe('due 9:10 AM, not in yet');
    expect(words('cc', '2026-12-21T14:30:00Z')).toBe('missed');
  });

  it('the pre-close number counts until the prior close, and is late after 15:55', () => {
    const day = '2026-12-21';
    expect(outlookSnapshotCounts(day, 'preclose', 'co', '2026-12-18T20:52:00Z')).toBe(true);
    expect(outlookSnapshotCounts(day, 'preclose', 'co', '2026-12-18T20:59:59Z')).toBe(true);
    expect(outlookSnapshotCounts(day, 'preclose', 'co', '2026-12-18T21:00:00Z')).toBe(false);
    // Half day: the close is 13:00.
    expect(outlookSnapshotCounts('2026-12-28', 'preclose', 'co', '2026-12-24T17:59:59Z')).toBe(
      true,
    );
    expect(outlookSnapshotCounts('2026-12-28', 'preclose', 'co', '2026-12-24T18:00:00Z')).toBe(
      false,
    );
    // It carries nothing but the overnight number.
    for (const label of ['cc', 'oc'] as const)
      expect(outlookSnapshotCounts(day, 'preclose', label, '2026-12-18T20:52:00Z')).toBe(false);
    const at = (receivedAt: string) => outlookShownNumbers([preclose(day, receivedAt)], 'spx')[0];
    expect(at('2026-12-18T20:52:00Z')).toMatchObject({ pUp: 0.61, counts: true, late: false });
    expect(at('2026-12-18T20:57:00Z')).toMatchObject({ counts: true, late: true });
    expect(at('2026-12-18T21:00:30Z')).toMatchObject({ counts: false, late: false });
  });

  it('scores the lead numbers that arrived in time and the call that stands', () => {
    const index = (cc: number) => ({
      index: 'spx' as const,
      predictions: [
        { label: 'cc' as const, source: 'base' as const, pUp: 0.54 },
        { label: 'cc' as const, source: 'vix' as const, pUp: cc },
        { label: 'co' as const, source: 'base' as const, pUp: 0.55 },
      ],
      setups: [],
      vix: 19,
      impliedMove: null,
      coverage: null,
      rebuiltClose: false,
    });
    const stored = (snapshot: 'close' | 'preopen', receivedAt: string, cc: number) => ({
      day: '2026-12-18',
      snapshot,
      frozenAt: receivedAt,
      receivedAt,
      version: 'baselines-2026-11',
      codeVersion: 'index-outlook 1',
      indexes: [index(cc)],
    });
    const evening = stored('close', '2026-12-17T21:31:00Z', 0.56);
    const lateOpen = stored('preopen', '2026-12-18T14:31:00Z', 0.4);
    const before = preclose('2026-12-18', '2026-12-17T20:52:00Z');
    // Each number from its own run: a late pre-open one is shown, marked as too late.
    expect(outlookShownNumbers([before, evening, lateOpen], 'spx')).toEqual([
      {
        label: 'cc',
        snapshot: 'preopen',
        source: 'vix',
        pUp: 0.4,
        receivedAt: '2026-12-18T14:31:00Z',
        counts: false,
        late: false,
      },
      {
        label: 'co',
        snapshot: 'preclose',
        source: 'vix',
        pUp: 0.61,
        receivedAt: '2026-12-17T20:52:00Z',
        counts: true,
        late: false,
      },
    ]);
    // Nothing on the card comes from the evening run.
    expect(outlookShownNumbers([evening], 'spx')).toEqual([]);
    expect(outlookShownNumbers([before], 'ndx')).toEqual([]);
    const outcome = {
      day: '2026-12-18',
      index: 'spx' as const,
      cc: -0.004,
      co: 0.001,
      oc: -0.005,
      rebuiltClose: false,
    };
    const call = {
      day: '2026-12-18',
      index: 'spx' as const,
      direction: 'down' as const,
      confidence: 70,
      reason: null,
      enteredAt: '2026-12-18T13:00:00Z',
      revisions: 2,
    };
    expect(outlookResultLines(outcome, [evening, lateOpen], [call])).toEqual([
      { who: 'close', source: 'vix', pUp: 0.56, hit: false },
      { who: 'call', pUp: 1 - 0.7, hit: true },
    ]);
    // The card's "How it went" rows (row-label spec v2): the two segments, then their total;
    // before rows were released once, a late pre-open number fell back to the evening one, and
    // that is kept, named by its run; no call at the open.
    expect(outlookResultRows(outcome, [evening, lateOpen], [call])).toEqual([
      {
        label: 'co',
        ret: 0.001,
        benchmark: { source: 'base', pUp: 0.55, hit: true },
        run: 'close',
        model: null,
        call: null,
      },
      {
        label: 'oc',
        ret: -0.005,
        benchmark: null,
        run: null,
        model: null,
        call: { direction: 'down', confidence: 70, hit: true },
      },
      {
        label: 'cc',
        ret: -0.004,
        benchmark: { source: 'vix', pUp: 0.56, hit: false },
        run: 'close',
        model: null,
        call: { direction: 'down', confidence: 70, hit: true },
      },
    ]);
    // From the first session with a pre-close number on, no other run stands in.
    const once = outlookResultRows(outcome, [before, evening, lateOpen], [], '2026-12-18');
    expect(once.map((x) => [x.label, x.run, x.benchmark?.pUp ?? null])).toEqual([
      ['co', 'preclose', 0.61],
      ['oc', null, null],
      ['cc', null, null],
    ]);
    const missed = outlookResultRows(outcome, [evening], [], '2026-12-17');
    expect(missed.every((x) => x.benchmark === null)).toBe(true);
    expect(outlookScore(0.5, 0.01).hit).toBeNull();
    // A flat day counts as down.
    expect(outlookScore(0.4, 0).hit).toBe(true);
    expect(outlookRevisedWords(0)).toBe('');
    expect(outlookRevisedWords(1)).toBe('revised once');
    expect(outlookRevisedWords(3)).toBe('revised 3 times');
  });
});

describe('late outcomes (owner, 2026-12-21)', () => {
  it('names the members left out and their share of weight', () => {
    expect(outlookLeftOutWords({ members: 1, weight: 0.0003 })).toBe(
      '1 member left out (0.03% of weight)',
    );
    expect(outlookLeftOutWords({ members: 2, weight: 0.0049 })).toBe(
      '2 members left out (0.49% of weight)',
    );
    expect(outlookLeftOutWords({ members: 1, weight: 0.00001 })).toBe(
      '1 member left out (<0.01% of weight)',
    );
  });

  it('the line is provisional on the rebuilt close and final on the official one', () => {
    const left = { members: 2, weight: 0.0031 };
    expect(outlookLeftOutLine({ rebuiltClose: true, co: 0.001, oc: 0.002 })).toBe(undefined);
    expect(outlookLeftOutLine({ rebuiltClose: true, co: 0.001, oc: 0.002, leftOut: left })).toBe(
      'Provisional: 2 members left out (0.31% of weight), until the official close is in.',
    );
    expect(outlookLeftOutLine({ rebuiltClose: false, co: 0.001, oc: 0.002, leftOut: left })).toBe(
      '2 members left out (0.31% of weight).',
    );
    expect(
      outlookLeftOutLine({
        rebuiltClose: false,
        co: null,
        oc: null,
        leftOut: { members: 1, weight: 0.065 },
      }),
    ).toBe(
      '1 member left out (6.50% of weight). No overnight or session result: members holding 6.50% of weight had no bar.',
    );
  });

  it('the outcome push takes leftOut, and stays valid without it', () => {
    const base = { day: '2026-12-21', codeVersion: 'index-outlook 12' };
    const one = { index: 'spx', cc: 0.0056, co: 0.0078, oc: -0.0021, rebuiltClose: true };
    expect(OutlookOutcomePush.parse({ ...base, outcomes: [one] }).outcomes[0]?.leftOut).toBe(
      undefined,
    );
    const late = { ...one, leftOut: { members: 2, weight: 0.0031 } };
    expect(OutlookOutcomePush.parse({ ...base, outcomes: [late] }).outcomes[0]?.leftOut).toEqual({
      members: 2,
      weight: 0.0031,
    });
    expect(() =>
      OutlookOutcomePush.parse({
        ...base,
        outcomes: [{ ...one, leftOut: { members: 0, weight: 0 } }],
      }),
    ).toThrow();
  });
});
