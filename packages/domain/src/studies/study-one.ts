import type { PassBar, StudyRegisterUpload, StudyResultsUpload, StudyTable } from './schema';

/**
 * STUDY-1, the backfill (brief v0.2 §7, D5): flow-signals Phase 1, written
 * from the P2 evaluation report (2026-12-04) as corrected by the review of
 * brief v0.1. The numbers are the report's printed figures (gaps to 0.001
 * percentage points, t to 0.01): they are the most precise copy the cloud
 * holds. The verdict is never written here; the cloud computes it (§6.2).
 */

export const STUDY_ONE_KEY = 'flow-signals-phase-1';

/** Brief v0.2 §7.3, exactly as registered: all four, at either horizon. */
export const STUDY_ONE_BAR: PassBar = {
  scopes: [
    { id: '5d', label: '5 trading days' },
    { id: '10d', label: '10 trading days' },
  ],
  conditions: [
    {
      id: 'materiality',
      label: 'Materiality: the raw confirmed-minus-unconfirmed gap is at least 0.10% per event',
      type: 'threshold',
      actual: 'raw_gap',
      op: '>=',
      bound: 0.001,
      unit: 'pct',
    },
    {
      id: 'direction',
      label: 'Direction: confirmed events beat unconfirmed events on mean forward return (raw)',
      type: 'direction',
      actual: 'raw_gap',
    },
    {
      id: 'survival',
      label: 'Survival: at least half of the raw gap survives the same-day-return control',
      type: 'ratio',
      numerator: 'controlled_gap',
      denominator: 'raw_gap',
      op: '>=',
      bound: 0.5,
    },
    {
      id: 'significance',
      label: "Significance: the controlled gap's date-clustered t-statistic is at least 2",
      type: 'threshold',
      actual: 'controlled_t',
      op: '>=',
      bound: 2,
      unit: 't',
    },
  ],
  within: 'all',
  across: 'any',
  units: { raw_gap: 'pct', controlled_gap: 'pct', controlled_t: 't' },
  statement:
    'All four, at either horizon (5-day or 10-day). If any of the four fails, the recorded finding is "no usable edge in our universe" and no strategy work follows from this signal.',
};

export const STUDY_ONE_REGISTER: StudyRegisterUpload = {
  key: STUDY_ONE_KEY,
  title: 'Flow signals Phase 1: do IEX flow-confirmed breakouts do better?',
  universe: 'Point-in-time S&P 500 members',
  window: 'Entry events 2020-01-01 to 2026-11-30',
  hypothesis: {
    claim:
      'A breakout is more likely to keep working when the breakout day shows heavy, one-sided buying: at least 1.5 times normal volume, with the close in the top quarter of the day’s range.',
    mechanism:
      'Large orders are split over several days, so a big buyer who was pressing today is often still buying tomorrow. The app has no tick data, so this is a **bar-level proxy** for signed order flow: heavy volume plus a close near the high.',
    source:
      '"Riding the big players’ flow" signal research, §1.1, §1.6 and §4 signal #1 (Chordia–Subrahmanyam daily imbalance persistence; Gervais–Kaniel–Mingelgrin high-volume premium).',
  },
  test: {
    event:
      'A breakout: the close is strictly above the highest close of the 20 trading days before. After an event, the same stock gives no new event for 10 trading days.',
    rule: 'IEX flow-confirmed: abnormal volume (volume ÷ median of the prior 50 days) ≥ 1.5 **and** close location (close − low) ÷ (high − low) ≥ 0.75, both inclusive. An unknown factor never confirms.',
    horizons:
      '5 and 10 trading days, close to close on adjusted closes. Next-open entry is a robustness table only.',
    controls:
      'Same-day-return control: all events split into five equal groups by the breakout day’s own return; the controlled gap is the event-weighted average of the within-group gaps. Ablations (volume only, close only), minus-SPY returns and an earnings-day split are reported.',
    costs:
      'Absolute returns gross and net of a 0.10% round trip. The confirmed-minus-unconfirmed gap is unchanged by a cost both sides pay.',
    significance: 'Standard errors clustered by event date (breakouts bunch on the same days).',
  },
  bar: STUDY_ONE_BAR,
  keyDataExpectations:
    'Daily IEX bars from Alpaca (not the consolidated tape). Both factors filled once into stored rows under ADR 0152. The brief expected stored history from 2016.',
  requiredWording:
    'Every result is about **IEX flow-confirmed** breakouts, a bar-level **proxy**. It is not order-flow imbalance and not consolidated-tape confirmation.',
  priorRegistration: {
    date: '2026-12-03',
    source:
      'Brief v0.2 §7.3, go-ahead 2026-12-03, before any results were seen. Recorded in the app by the STUDY-1 backfill.',
  },
};

const pct = (label: string, places = 3) => ({ label, unit: 'pct' as const, places });
const t = (label: string) => ({ label, unit: 't' as const, places: 2 });
const count = (label: string) => ({ label, unit: 'count' as const });
const txt = (label: string) => ({ label, unit: 'text' as const });

const TABLES: StudyTable[] = [
  {
    title: 'Confirmed vs not, close to close',
    role: 'primary',
    note: 'Mean and median forward return; hit rate = share of events with a positive return.',
    columns: [txt('Group'), count('Events'), pct('Mean'), pct('Median'), pct('Hit rate', 1)],
    rows: [
      ['5d · confirmed, gross', 4704, 0.00186, 0.00187, 0.52],
      ['5d · unconfirmed, gross', 23723, 0.0013, 0.00225, 0.528],
      ['5d · all, gross', 28427, 0.00139, 0.00216, 0.527],
      ['5d · confirmed, net of 0.10%', null, 0.00086, 0.00087, 0.51],
      ['5d · unconfirmed, net', null, 0.0003, 0.00125, 0.516],
      ['5d · confirmed minus SPY', null, -0.00057, -0.00158, 0.48],
      ['5d · unconfirmed minus SPY', null, -0.00069, -0.00088, 0.487],
      ['10d · confirmed, gross', 4697, 0.00549, 0.00556, 0.549],
      ['10d · unconfirmed, gross', 23662, 0.00367, 0.00387, 0.534],
      ['10d · all, gross', 28359, 0.00397, 0.00421, 0.536],
      ['10d · confirmed, net of 0.10%', null, 0.00449, 0.00456, 0.54],
      ['10d · unconfirmed, net', null, 0.00267, 0.00287, 0.526],
      ['10d · confirmed minus SPY', null, 0.00051, -0.0017, 0.481],
      ['10d · unconfirmed minus SPY', null, -0.00053, -0.00156, 0.486],
    ],
  },
  {
    title: 'Gaps (confirmed minus unconfirmed), date-clustered t',
    role: 'primary',
    note: 'About 1,510 event dates.',
    columns: [txt('Gap'), pct('5-day'), t('5-day t'), pct('10-day'), t('10-day t')],
    rows: [
      ['Raw gap', 0.00056, 0.57, 0.00182, 1.44],
      ['Controlled gap', 0.00045, 0.4, 0.00128, 0.93],
      ['Raw gap minus SPY', 0.00012, 0.14, 0.00104, 0.91],
    ],
  },
  {
    title: 'How much the signal repackages the breakout day’s own move',
    role: 'secondary',
    note: 'Mean day-T return: 4.34% confirmed, 2.13% unconfirmed. Within-group differences (confirmed minus unconfirmed), lowest to highest day-T return.',
    columns: [
      txt('Day-T return group'),
      txt('Confirmed in group'),
      pct('5-day diff', 2),
      pct('10-day diff', 2),
    ],
    rows: [
      ['Q1 (0.0% to 0.9%)', '220 of 5,686', 0.0056, 0.0051],
      ['Q2 (0.9% to 1.5%)', '416 of 5,685', -0.0002, 0.0038],
      ['Q3 (1.5% to 2.2%)', '683 of 5,686', -0.0018, -0.0006],
      ['Q4 (2.2% to 3.5%)', '1,159 of 5,685', -0.0025, -0.0018],
      ['Q5 (3.5% and up)', '2,226 of 5,685', 0.0011, -0.0001],
    ],
  },
  {
    title: 'Ablations: which leg does the work',
    role: 'secondary',
    columns: [
      txt('Label (vs not)'),
      count('Events labelled'),
      pct('5d raw'),
      t('t'),
      pct('5d controlled'),
      t('t'),
      pct('10d raw'),
      t('t'),
      pct('10d controlled'),
      t('t'),
    ],
    rows: [
      ['Both legs (primary)', 4706, 0.00056, 0.57, 0.00045, 0.4, 0.00182, 1.44, 0.00128, 0.93],
      [
        'Volume only: abnormal volume ≥ 1.5',
        7729,
        0.00127,
        1.31,
        0.00036,
        0.38,
        0.00212,
        1.57,
        0.0008,
        0.62,
      ],
      [
        'Close only: close location ≥ 0.75',
        18036,
        -0.00186,
        -2.0,
        -0.00229,
        -2.24,
        -0.00071,
        -0.56,
        -0.00137,
        -0.97,
      ],
    ],
  },
  {
    title: 'Earnings-day split',
    role: 'secondary',
    note: 'Day T is the announcement date. Earnings days are few (501 events), so none of these cuts is significant.',
    columns: [
      txt('Events'),
      txt('Confirmed / unconfirmed'),
      pct('5d raw'),
      t('t'),
      pct('5d controlled'),
      t('t'),
      pct('10d raw'),
      t('t'),
      pct('10d controlled'),
      t('t'),
    ],
    rows: [
      ['Earnings day', '233 / 268', 0.00384, 0.73, 0.00455, 0.82, 0.00139, 0.22, 0.00267, 0.39],
      [
        'Not an earnings day',
        '4,471 / 23,455',
        0.00026,
        0.26,
        -0.00006,
        -0.06,
        0.00163,
        1.25,
        0.0008,
        0.59,
      ],
    ],
  },
  {
    title: 'Next-open entry (robustness)',
    role: 'secondary',
    note: 'Return from open(T+1) to close(T+k). The pass bar is judged on the close-entry table.',
    columns: [txt('Gap'), pct('5-day'), t('5-day t'), pct('10-day'), t('10-day t')],
    rows: [
      ['Raw gap', 0.00036, 0.37, 0.00164, 1.29],
      ['Controlled gap', 0.0003, 0.29, 0.00113, 0.83],
    ],
  },
  {
    title: '10-day raw gap by year',
    role: 'secondary',
    columns: [txt('Year'), pct('Raw gap', 2)],
    rows: [
      ['2020', 0.0087],
      ['2021', 0.0039],
      ['2022', 0.0059],
      ['2023', 0.0003],
      ['2024', 0.0035],
      ['2025', -0.0024],
      ['2026', -0.0014],
    ],
  },
];

export const STUDY_ONE_RESULTS: StudyResultsUpload = {
  key: STUDY_ONE_KEY,
  outcome: 'completed',
  bar: STUDY_ONE_BAR,
  verdict: 'not_met',
  conditions: {
    '5d': { materiality: false, direction: true, survival: true, significance: false },
    '10d': { materiality: true, direction: true, survival: true, significance: false },
  },
  actuals: {
    '5d': { raw_gap: 0.00056, controlled_gap: 0.00045, controlled_t: 0.4, raw_t: 0.57 },
    '10d': { raw_gap: 0.00182, controlled_gap: 0.00128, controlled_t: 0.93, raw_t: 1.44 },
  },
  ranAt: '2026-12-04',
  completedAt: '2026-12-04',
  keyData: {
    facts: [
      {
        label: 'Entry events',
        value:
          '28,457 after the 10-trading-day cooldown, of which 4,706 IEX flow-confirmed (16.5%)',
        note: 'From 108,513 breakout days; 80,056 suppressed by the cooldown.',
      },
      {
        label: 'Instruments',
        value: '567 with bars, 559 with at least one event',
      },
      {
        label: 'Coverage on S&P 500 window rows',
        value: 'Abnormal volume 96.8%, close location 99.9% (of 764,417 member-days)',
        note: 'Per factor; there is no joint figure. Abnormal volume is 54.9% in 2020: it needs 50 prior days.',
      },
      {
        label: 'Stored values',
        value: 'Close location 2,399,267 rows; abnormal volume 2,241,229 rows',
        note: 'Whole-store counts from the one-time fill (ADR 0152), not window rows.',
      },
      {
        label: 'Unknown factors',
        value:
          'Abnormal volume unknown on 585 events, close location on 30 (counted as not confirmed)',
      },
      {
        label: 'Feed',
        value: 'Alpaca IEX daily bars, not the consolidated tape',
        note: 'Consolidated-data spot check: 5 of 24 sampled days flipped classification. All five failed the volume leg on consolidated data; the narrower IEX range alone would have flipped two (SPG, POR).',
      },
      {
        label: 'Survivorship',
        value: '60 former index members are absent from the local store',
        note: 'Mostly acquired or delisted names. The direction of any resulting bias is unknown (P2 report).',
      },
      {
        label: 'Tie-out',
        value: '28,457 events from bars vs 28,453 from stored rows; 28,148 shared (98.9%)',
        note: 'Flow-confirmed 4,706 vs 4,714. A 1% difference in events cannot change the verdict.',
      },
    ],
  },
  execution: {
    where: 'companion',
    summary:
      'Run on the Local Companion against its own factor store (`tm-companion flow-eval`, 2026-12-04 01:25 UTC). Read only: no stored data, strategy or paper run changed.',
    phases: [
      { label: 'P0: the two factors, fixtures and no-lookahead tests', prs: [402] },
      { label: 'P1: strategy metrics, the one-time fill, checks 6–8', prs: [403, 405] },
      { label: 'P2: the evaluation', prs: [412] },
    ],
    deviations: [
      {
        deviation:
          'Stored history begins about mid-2020, not 2016 as the brief assumed, so abnormal volume is known from about autumn 2020.',
        handling:
          'Window kept as registered; unknown abnormal volume counts as not confirmed (585 events).',
      },
      {
        deviation:
          'The first run stopped after 525 of 568 bar requests on the cloud’s request limit.',
        handling: 'Rerun resumed from the bar cache and completed.',
      },
      {
        deviation:
          'P1’s check-7 "near boundary" sample was drawn without its date and membership filter.',
        handling: 'Filter fixed in PR #412; the flip count it reported is unaffected.',
      },
    ],
    artefacts:
      'The event-level result (9.3 MB) and the short result file are in the companion’s folder on the Mac (`flow-eval-2026-12-04T01-25-38-583Z.json`).',
  },
  tables: TABLES,
  additions: [
    {
      label: 'Close location ≥ 0.85 (abnormal volume ≥ 1.5)',
      addedAt: '2026-12-04',
      addedBy: 'Yong, at the P1 acceptance (00:35 UTC), before P2 ran',
      actuals: {
        '5d': { raw_gap: 0.00049, controlled_gap: 0.00127, controlled_t: 0.94, raw_t: 0.43 },
        '10d': { raw_gap: 0.00167, controlled_gap: 0.00244, controlled_t: 1.44, raw_t: 1.17 },
      },
      verdict: 'not_met',
    },
    {
      label: 'Abnormal volume ≥ 2.0 (close location ≥ 0.75)',
      addedAt: '2026-12-04',
      addedBy: 'Yong, at the P1 acceptance (00:35 UTC), before P2 ran',
      actuals: {
        '5d': { raw_gap: 0.00053, controlled_gap: -0.00027, controlled_t: -0.15, raw_t: 0.38 },
        '10d': { raw_gap: 0.00211, controlled_gap: 0.00164, controlled_t: 0.9, raw_t: 1.23 },
      },
      verdict: 'not_met',
    },
  ],
  conclusion: {
    finding: 'No usable edge in our universe.',
    interpretation:
      'IEX flow-confirmed breakouts did a little better than other breakouts over 10 days (0.18% raw, 0.13% after the control), but breakouts bunch on the same days and the date-clustered t is 0.93, far short of 2. What edge there is sits in quiet breakout days, where few events are confirmed. The close leg adds nothing over volume alone and on its own points the wrong way at 5 days (−0.23% controlled, t −2.24), a short-term reversal after strong closes.',
    consequences:
      'Rules out building a strategy on the IEX flow-confirmed proxy. The two factors (`abnormal_volume`, `close_location`) stay in the factor store, and the Relative volume median option and the Close location metric stay as strategy metrics. No re-runs and no threshold changes (Yong, 2026-12-04).',
    reaskIf:
      'A new brief with a different data basis: consolidated-tape (SIP) bars or true signed order flow. A real effect would need to be about twice the size seen here to pass this bar. New thresholds (such as close location ≥ 0.85) would also need a new brief.',
  },
  provenance: {
    factors: ['abnormal_volume', 'close_location'],
    scans: [],
    strategies: [],
    theories: [],
    documents: [
      {
        title: 'Brief v0.2: Flow signals Phase 1',
        url: 'https://drive.google.com/file/d/1QYR6QQ2RmBgrPF4KNu5BC3C6TZMO_uNG/view',
      },
      {
        title: 'P1 report (2026-12-04)',
        url: 'https://docs.google.com/document/d/1AZm5HB97lfZYjBigctzfvrO-vHLhHGCXa7WzAtZA2b0/edit',
      },
      {
        title: 'P2 evaluation report (2026-12-04)',
        url: 'https://docs.google.com/document/d/1yVN5kcReTcFaBuQkEbVIbG1LfBj7e1CwOkTR0uwfaT4/edit',
      },
      {
        title: 'Closing summary (2026-12-04)',
        url: 'https://docs.google.com/document/d/1XBXNacCWcfh0pusRxg9iSBwDaJe9PDMNJGxesnILrME/edit',
      },
    ],
    prs: [
      { number: 402, mergedAt: '2026-12-03T20:14:10Z' },
      { number: 403, mergedAt: '2026-12-03T20:31:42Z' },
      { number: 405, mergedAt: '2026-12-03T20:52:15Z' },
      { number: 412, mergedAt: '2026-12-04T01:19:42Z' },
    ],
    designRefs: ['N556', 'N557', 'N558', 'N562', 'ADR 0152'],
    ranBy: 'Claude, on the Local Companion',
    reviewedBy: 'Yong (accepted P2 and closed Phase 1, 2026-12-04 02:04 UTC)',
  },
};
