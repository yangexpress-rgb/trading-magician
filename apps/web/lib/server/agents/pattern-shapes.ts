import {
  evaluateBar,
  labEventMinimum,
  labEventOnWords,
  labEventSide,
  labEventSideTries,
  labRunReviewNote,
  labEventWatchWords,
  labObjectiveLine,
  labObjectivePeriod,
  labObjectiveSource,
  labResultLine,
  labRunTypeLine,
  labWinBars,
  LAB_EVENT_LOCKBOX_MIN,
  LAB_EVENT_SIDE_WORDS,
  LAB_LOCKBOX_FIRST_DAY,
  LAB_RUN_STATUS_WORDS,
  LAB_SOURCE_WORDS,
  OUTLOOK_LABELS,
  outlookCallPUp,
  outlookResultRows,
  outlookScore,
  PassBar,
  type LabCandidate,
  type LabEventLockboxResult,
  type LabEventRunResult,
  type LabEventScreen,
  type LabLockboxFigures,
  type LabObjective,
  type LabRunResult,
  type OutlookCall,
  type OutlookIndex,
  type OutlookLabel,
  type OutlookOutcome,
  type OutlookStoredSnapshot,
  type StudyRegisterUpload,
  type StudyResultsUpload,
} from '@tm/domain';

/**
 * N979 (ADR 0249, Yong 2026-12-31): what AI tools read of Pattern Lab, discovery and the other
 * Patterns pages, under N964's line: verdicts, settings, counts and percentages only. No price,
 * dollar amount, indicator reading or per-event or per-trade row. Like no-market-data.ts these
 * are allow-lists: a field added to a result later stays out until it is named here.
 */

/** What every Patterns result says is left out, and why. */
export const PATTERNS_WITHHELD =
  'Prices, dollar amounts, indicator readings and per-event or per-trade rows come from Alpaca market data, which is not shared with AI tools (N964). The app shows them.';

// ---------------------------------------------------------------------------
// Discovery runs

/** The run's type in one word: search, precursor, named, event or ladder (an event run at neighbouring settings). */
export function labRunKind(o: Pick<LabObjective, 'source'>): string {
  const s = labObjectiveSource(o);
  return s.kind === 'event' && s.ladder ? 'ladder' : s.kind;
}

/** The objective as a setting: the win, costs, dates, bar and source, with the event in words. */
export function agentObjective(o: LabObjective, lockbox: { from: string; to: string }) {
  const source = labObjectiveSource(o);
  const period = labObjectivePeriod(o);
  return {
    line: labObjectiveLine(o),
    type: labRunTypeLine(o),
    universe: o.universe,
    side: o.side,
    win: o.win,
    windowBars: labWinBars(o.win),
    costs: o.costs,
    barSize: period,
    searchFrom: o.searchFrom,
    searchTo: o.searchTo,
    lockbox: { from: lockbox.from, to: lockbox.to },
    source:
      source.kind === 'event'
        ? {
            kind: 'event',
            words: LAB_SOURCE_WORDS.event,
            // The condition tree as the strategy builder writes it, its instruments by ticker.
            event: source.event,
            symbols: source.symbols,
            lookedFor: { ...source.on, words: labEventOnWords(source.on) },
            watched: { ...source.watch, words: labEventWatchWords(source.on, source.watch) },
            counts:
              source.count === 'first' ? 'the first bar it becomes true' : 'every bar it is true',
            count: source.count,
            // The side the run tests (N980): a rise, a fall, or either (2 tries), so a reviewer
            // can check it (N986).
            side: labEventSide(source),
            sideWords: LAB_EVENT_SIDE_WORDS[labEventSide(source)],
            tries: labEventSideTries(source),
            cooldownBars: source.cooldown,
            window: {
              bars: labWinBars(o.win),
              sessionOnly: source.sessionOnly ?? false,
            },
            minimum: labEventMinimum(source.on),
            ...(source.keep !== undefined ? { keep: source.keep } : {}),
            ladder: source.ladder ?? false,
          }
        : { ...source, words: LAB_SOURCE_WORDS[source.kind] },
  };
}

interface RunMeta {
  id: string;
  runNo: number;
  objective: LabObjective;
  lockbox: { from: string; to: string; committedAt: string };
  seed: number;
  trialCap: number;
  maxConditions: number;
  status: keyof typeof LAB_RUN_STATUS_WORDS;
  stage: string | null;
  progress: { done: number; total: number } | null;
  message: string | null;
  error: string | null;
  hostConnectionId: string | null;
  requestedAt: string;
  receivedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  stateAt: string | null;
  benchmarkOf: { id: string; runNo: number } | null;
}

export interface RanOn {
  connectionId: string;
  platform: string;
  companionVersion: string;
  isMlHost: boolean;
}

/** The head of a run's result: its engine, verdict and counts, as the list shows them. */
export interface ResultHead {
  engine: string;
  verdict: { code: string; text: string };
  events: number | null;
  candidates: number | null;
  heldUp: number | null;
}

export function resultHead(r: LabRunResult | LabEventRunResult): ResultHead {
  if ('kind' in r && r.kind === 'event')
    return {
      engine: r.engine,
      verdict: { code: r.verdict.code, text: r.verdict.text },
      events: r.count.events,
      candidates: null,
      heldUp: null,
    };
  const run = r as LabRunResult;
  const held = run.candidates.filter((c) => c.verdict.code === 'holds_up').length;
  return {
    engine: run.engine,
    verdict: { code: held > 0 ? 'holds_up' : 'nothing_holds_up', text: labResultLine(run) },
    events: null,
    candidates: run.candidates.length,
    heldUp: held,
  };
}

/** One run as list_discovery_runs gives it. */
export function agentLabRun(
  r: RunMeta,
  appUrl: string,
  ranOn: RanOn | null,
  head: ResultHead | null,
) {
  return {
    id: r.id,
    runNo: r.runNo,
    type: labRunKind(r.objective),
    barSize: labObjectivePeriod(r.objective),
    status: r.status,
    statusWords: LAB_RUN_STATUS_WORDS[r.status],
    stage: r.stage,
    progress: r.progress,
    message: r.message,
    error: r.error,
    benchmarkOf: r.benchmarkOf?.runNo ?? null,
    dates: {
      requested: r.requestedAt,
      committed: r.lockbox.committedAt,
      received: r.receivedAt,
      started: r.startedAt,
      finished: r.finishedAt,
      lastReport: r.stateAt,
    },
    ranOn: ranOn ?? (r.hostConnectionId ? { connectionId: r.hostConnectionId } : null),
    search: { seed: r.seed, trialCap: r.trialCap, maxConditions: r.maxConditions },
    engine: head?.engine ?? null,
    objective: agentObjective(r.objective, r.lockbox),
    events: head?.events ?? null,
    candidates: head?.candidates ?? null,
    heldUp: head?.heldUp ?? null,
    verdict: head?.verdict ?? null,
    // Verdict and labels under review (N989): the stored result stands, with this note beside it.
    reviewNote: labRunReviewNote(r.runNo),
    url: `${appUrl}/pattern-lab/runs/${r.runNo}`,
  };
}

/** A search, precursor or named run's candidate rule: its conditions, figures and verdict. */
export function agentCandidate(c: LabCandidate, labelOf: (column: string) => string) {
  return {
    key: c.key,
    // N964: each condition's side and percentile; its frozen threshold is an indicator reading.
    conditions: c.atoms.map((a) => ({
      column: a.column,
      label: labelOf(a.column),
      side: a.side,
      percentile: Math.round(a.q * 100),
      words: `${labelOf(a.column)} ${a.side === 'ge' ? 'at or above' : 'at or below'} its ${Math.round(a.q * 100)}th percentile`,
    })),
    foldsChosen: c.foldsChosen,
    firstChosen: c.firstChosen ?? null,
    events: c.events,
    days: c.days,
    sessions: c.sessions ?? null,
    episodes: c.episodes ?? null,
    meanExcess: c.mean,
    sharpe: c.sharpe,
    t: c.t,
    dsrRaw: c.dsrRaw,
    dsrEffective: c.dsrEffective,
    yearsPositive: c.yearsPositive,
    oosYears: c.oosYears ?? null,
    years: c.years.map((y) => ({
      year: y.year,
      outOfSample: y.outOfSample ?? false,
      events: y.events,
      days: y.days,
      sessions: y.sessions ?? null,
      meanExcess: y.mean,
      sharpe: y.sharpe,
      t: y.t,
      hitRate: y.hitRate,
    })),
    precursor: c.precursor ?? null,
    bias: c.bias,
    stability: c.stability ?? null,
    verdict: c.verdict,
    failedBecause: c.verdict.code === 'holds_up' ? null : c.verdict.text,
    /** The same rule read as a fall, its own verdict (N980); null before N980. */
    fall: c.fall ?? null,
  };
}

/** A search lockbox opening's figures: counts, percentages and ratios. */
export function agentLockboxFigures(f: LabLockboxFigures | null) {
  if (!f) return null;
  return {
    from: f.from,
    to: f.to,
    rows: f.rows,
    events: f.events,
    days: f.days,
    sessions: f.sessions ?? null,
    meanExcess: f.mean,
    sharpe: f.sharpe,
    t: f.t,
    hitRate: f.hitRate,
    years: f.years.map((y) => ({
      year: y.year,
      events: y.events,
      days: y.days,
      meanExcess: y.mean,
      sharpe: y.sharpe,
      t: y.t,
      hitRate: y.hitRate,
    })),
  };
}

/** A search, precursor or named run's result, without each condition's threshold. */
export function agentSearchResult(r: LabRunResult, labelOf: (column: string) => string) {
  return {
    kind: r.source ?? 'search',
    engine: r.engine,
    fingerprint: r.fingerprint,
    seconds: r.seconds,
    line: labResultLine(r),
    folds: r.folds,
    trials: r.trials,
    outOfSample: r.outOfSample ?? null,
    control: r.control,
    method: r.method,
    stability: r.stability ?? null,
    gap: r.gap ?? null,
    duringUpdate: r.duringUpdate ?? null,
    dataset: r.dataset,
    features: r.features.map((f) => ({
      column: f.column,
      label: labelOf(f.column),
      folds: f.folds,
      meanImportance: f.meanImportance,
      stable: f.stable,
      oneYear: f.oneYear,
    })),
    screens: r.screens,
    candidates: r.candidates.map((c) => agentCandidate(c, labelOf)),
  };
}

const n = (x: number) => x.toLocaleString('en-US');

/** The count line the run page shows. */
export function eventCountLine(c: LabEventRunResult['count']): string {
  return (
    `${n(c.events)} event${c.events === 1 ? '' : 's'}, ${n(c.apart)} kept apart by the window, ` +
    `${c.years} year${c.years === 1 ? '' : 's'} covered` +
    (c.firstDay && c.lastDay ? ` (${c.firstDay} to ${c.lastDay})` : '') +
    `, on ${n(c.instruments)} instrument${c.instruments === 1 ? '' : 's'}. ` +
    `Needed: at least ${n(c.minimum.events)} in at least ${c.minimum.years} years: ${c.enough ? 'enough' : 'too few'}.`
  );
}

/** The tally line the run page shows (v3 §4.3). */
export function eventTallyLine(
  t: { tested: number; chance: number },
  searchFrom: string,
  searchTo: string,
): string {
  return (
    `${n(t.tested)} event${t.tested === 1 ? '' : 's'} tested so far; about ${t.chance.toFixed(1)} of them would pass by chance (from the pass rate of shuffled copies). ` +
    `The event was chosen knowing the years ${searchFrom} to ${searchTo}. The lockbox, from ${LAB_LOCKBOX_FIRST_DAY}, stays sealed.`
  );
}

function agentScreen(s: LabEventScreen) {
  return {
    scorer: s.scorer,
    // The each-stock scorer's version (N990; 1 = the old control) and its separate event days.
    scorerVersion: s.scorer === 'each' ? (s.scorerVersion ?? 1) : null,
    eventDays: s.eventDays ?? null,
    weightsDisagree: s.weightsDisagree ?? null,
    windowBars: s.window,
    events: s.events,
    yardsticks: s.yardsticks.map((y) => ({
      key: y.key,
      words: y.words,
      yardstickMove: y.move,
      difference: y.diff,
      figure: y.stat,
      bar: y.bar,
      pass: y.pass,
      barLow: y.barLow ?? null,
      passFall: y.passFall ?? null,
      judged: y.judged,
      unmatched: y.unmatched ?? null,
      perDay: y.perDay ?? null,
      noShuffle: y.noShuffle ?? null,
    })),
    monthT: s.monthT ?? null,
    control: s.control,
    side: s.side ?? 'rise',
    tries: s.tries ?? 1,
    heldAs: s.heldAs ?? null,
    promising: s.promising ?? null,
    numbers: s.numbers,
    path: s.path,
    sectionA_horizons: s.horizons,
    sectionB_reach: s.reach,
    sectionC_way: s.way,
    sectionD: { years: s.years, without2020: s.without2020, topFiveShare: s.topFiveShare },
    sectionE_why: s.why ?? null,
  };
}

/** An event run's result, without its list of events (per-event rows, N964). */
export function agentEventResult(
  r: LabEventRunResult,
  tally: { tested: number; chance: number } | null,
  o: Pick<LabObjective, 'searchFrom' | 'searchTo'>,
) {
  return {
    kind: 'event' as const,
    engine: r.engine,
    seconds: r.seconds,
    verdict: r.verdict,
    count: r.count,
    countLine: eventCountLine(r.count),
    tallyLine: tally && r.screen ? eventTallyLine(tally, o.searchFrom, o.searchTo) : null,
    notes: r.notes,
    screen: r.screen ? agentScreen(r.screen) : null,
    ladder: r.ladder ?? null,
    withheldFields: ['list: each event’s ticker, event bar and entry bar (per-event rows)'],
  };
}

// ---------------------------------------------------------------------------
// Saved events

export interface SavedEventInput {
  id: string;
  runNo: number;
  savedAt: string;
  engine: string;
  family: string;
  definition: { lockbox: { from: string; to: string } } & Record<string, unknown>;
  lockboxCount: { events: number; at: string } | null;
  opening: {
    savedEventId: string;
    openedAt: string;
    events: number;
    status: 'requested' | 'done' | 'failed';
    result: LabEventLockboxResult | null;
    error: string | null;
  } | null;
  openings: number;
  forward: {
    rows: { kind: 'seen' | 'outcome' | 'gone'; move: number | null; engine: string }[];
    lastPass: { at: string; from: string; to: string; engine: string } | null;
  };
}

/** The lockbox's state in one word: not counted, closed, ready, waiting, opened or failed. */
export function eventLockboxState(s: Pick<SavedEventInput, 'lockboxCount' | 'opening'>): string {
  if (s.opening)
    return s.opening.status === 'requested'
      ? 'opened_waiting'
      : s.opening.status === 'failed'
        ? 'opened_failed'
        : 'opened';
  if (!s.lockboxCount) return 'not_counted';
  return s.lockboxCount.events >= LAB_EVENT_LOCKBOX_MIN ? 'ready_to_open' : 'closed';
}

export function agentSavedEvent(s: SavedEventInput, appUrl: string) {
  const rows = s.forward.rows;
  const outcomes = rows.filter((r) => r.kind === 'outcome' && r.move !== null);
  const moves = outcomes.map((r) => r.move as number);
  const o = s.opening;
  return {
    id: s.id,
    runNo: s.runNo,
    savedAt: s.savedAt,
    engine: s.engine,
    family: s.family,
    definition: s.definition,
    lockbox: {
      from: s.definition.lockbox.from,
      to: s.definition.lockbox.to,
      count: s.lockboxCount?.events ?? null,
      countedAt: s.lockboxCount?.at ?? null,
      opensAt: LAB_EVENT_LOCKBOX_MIN,
      state: eventLockboxState(s),
      opening: o
        ? {
            byThisSavedEvent: o.savedEventId === s.id,
            openedAt: o.openedAt,
            events: o.events,
            status: o.status,
            error: o.error,
            result: o.result
              ? {
                  from: o.result.from,
                  to: o.result.to,
                  count: o.result.count,
                  verdict: o.result.verdict,
                  yardsticks: o.result.yardsticks.map((y) => ({
                    key: y.key,
                    words: y.words,
                    difference: y.diff,
                    figure: y.stat,
                    bar: y.bar,
                    pass: y.pass,
                    judged: y.judged,
                  })),
                  averageMove: o.result.move,
                  spikeShare: o.result.spikeShare,
                  engine: o.result.engine,
                }
              : null,
          }
        : null,
    },
    eventLockboxOpeningsSoFar: s.openings,
    forward: {
      events: rows.length,
      seen: rows.filter((r) => r.kind === 'seen').length,
      windowComplete: outcomes.length,
      gone: rows.filter((r) => r.kind === 'gone').length,
      averageMove: moves.length ? moves.reduce((a, b) => a + b, 0) / moves.length : null,
      sharePositive: moves.length ? moves.filter((m) => m > 0).length / moves.length : null,
      lastPass: s.forward.lastPass,
      codeChanged: rows.some((r) => r.engine !== s.engine),
    },
    url: `${appUrl}/pattern-lab/runs/${s.runNo}`,
  };
}

// ---------------------------------------------------------------------------
// Index outlook

/** A snapshot's probabilities and the model's test state, without VIX, moves or ranges. */
export function agentOutlookSnapshot(s: OutlookStoredSnapshot) {
  return {
    day: s.day,
    run: s.snapshot,
    frozenAt: s.frozenAt,
    receivedAt: s.receivedAt,
    version: s.version,
    codeVersion: s.codeVersion,
    bars: s.bars ?? null,
    indexes: s.indexes.map((i) => ({
      index: i.index,
      predictions: i.predictions,
      headline: i.headline ?? null,
      setupsFired: i.setups.map((x) => x.name),
      setupsNotChecked: i.setupsNotChecked ?? null,
      rebuiltClose: i.rebuiltClose,
      fallbacks: i.fallbacks ?? [],
      model: i.model
        ? {
            status: i.model.status,
            fitThrough: i.model.fitThrough ?? null,
            withheld: i.model.withheld,
            labels: i.model.labels.map((l) => ({
              label: l.label,
              passed: l.passed,
              noModel: l.noModel,
              withheld: l.withheld ?? null,
            })),
          }
        : null,
      rulesFired: (i.rules ?? []).map((r) => ({
        label: r.label,
        rule: r.rule,
        name: r.name,
        direction: r.direction,
        testPeriod: r.testPeriod,
        live: r.live,
      })),
    })),
  };
}

export interface OutlookDayInput {
  day: string;
  outcomes: OutlookOutcome[];
  snapshots: OutlookStoredSnapshot[];
  calls: OutlookCall[];
}

const scored = (pUp: number, ret: number) => {
  const s = outlookScore(pUp, ret);
  return { pUp, cameTrue: s.up, hit: s.hit, brier: s.brier, logLoss: s.logLoss };
};

/**
 * A finished session for each index: whether each part of the day went up, the number the card
 * showed with its score, the model's number and the owner's call. The size of each move is a
 * price change, so it stays out (N964).
 */
export function agentOutlookDay(d: OutlookDayInput, releasedOnceFrom: string | null) {
  return {
    day: d.day,
    indexes: d.outcomes.map((o) => ({
      index: o.index,
      rebuiltClose: o.rebuiltClose,
      series: outlookResultRows(o, d.snapshots, d.calls, releasedOnceFrom).map((row) => ({
        label: row.label,
        wentUp: row.ret > 0,
        shown: row.benchmark
          ? { source: row.benchmark.source, run: row.run, ...scored(row.benchmark.pUp, row.ret) }
          : null,
        model: row.model ? scored(row.model.pUp, row.ret) : null,
        call: row.call
          ? {
              direction: row.call.direction,
              confidence: row.call.confidence,
              ...scored(outlookCallPUp(row.call), row.ret),
            }
          : null,
      })),
    })),
  };
}

type Tally = { n: number; hits: number; called: number; brier: number };
const tally = (): Tally => ({ n: 0, hits: 0, called: 0, brier: 0 });

/** Hit rate and average Brier score over the sessions, by index, series and who said it. */
export function agentOutlookScores(days: ReturnType<typeof agentOutlookDay>[]) {
  const out = new Map<string, Tally>();
  const add = (key: string, s: { hit: boolean | null; brier: number } | null) => {
    if (!s) return;
    const t = out.get(key) ?? tally();
    t.n += 1;
    t.brier += s.brier;
    if (s.hit !== null) {
      t.called += 1;
      if (s.hit) t.hits += 1;
    }
    out.set(key, t);
  };
  for (const d of days)
    for (const i of d.indexes)
      for (const s of i.series) {
        add(`${i.index}|${s.label}|shown`, s.shown);
        add(`${i.index}|${s.label}|model`, s.model);
        add(`${i.index}|${s.label}|call`, s.call);
      }
  return [...out.entries()].map(([key, t]) => {
    const [index, label, who] = key.split('|') as [OutlookIndex, OutlookLabel, string];
    return {
      index,
      label,
      who,
      sessions: t.n,
      hitRate: t.called ? t.hits / t.called : null,
      averageBrier: t.n ? t.brier / t.n : null,
    };
  });
}

export const OUTLOOK_SERIES_WORDS: Record<OutlookLabel, string> = {
  cc: 'close to close',
  oc: 'open to close',
  co: 'close to next open (overnight)',
};
void OUTLOOK_LABELS;

// ---------------------------------------------------------------------------
// Models and studies

const PASS_KEYS = /^(passed|promoted|why)$/;

/** A model report's verdict and its pass tests as yes/no; no figures, which can include returns. */
export function agentModelReport(summary: unknown) {
  if (!summary || typeof summary !== 'object') return null;
  const s = summary as Record<string, unknown>;
  const verdict =
    s['verdict'] && typeof s['verdict'] === 'object'
      ? Object.fromEntries(
          Object.entries(s['verdict'] as Record<string, unknown>).filter(
            ([k, v]) => PASS_KEYS.test(k) && (typeof v === 'boolean' || typeof v === 'string'),
          ),
        )
      : null;
  const pass = s['pass'];
  const tests =
    pass && typeof pass === 'object'
      ? Object.fromEntries(
          Object.entries(pass as Record<string, unknown>).flatMap(([k, v]) => {
            if (typeof v === 'boolean') return [[k, v]];
            if (
              v &&
              typeof v === 'object' &&
              typeof (v as { passed?: unknown }).passed === 'boolean'
            )
              return [[k, (v as { passed: boolean }).passed]];
            return [];
          }),
        )
      : null;
  return { verdict, passTests: tests };
}

/** Units whose figures may be shared: percentages, ratios, t values and counts. */
const SHAREABLE = new Set(['pct', 'ratio', 't', 'count']);

/** A study record: its registration, pass bar, verdict and the bar's figures as N964 allows. */
export function agentStudy(s: {
  number: number;
  title: string;
  status: string;
  registration: StudyRegisterUpload;
  bar: unknown;
  registeredAt: Date;
  result: StudyResultsUpload | null;
}) {
  const bar = PassBar.safeParse(s.bar);
  const r = s.result;
  const completed = r && r.outcome === 'completed' ? r : null;
  const evaluated = bar.success && completed ? evaluateBar(bar.data, completed.actuals) : null;
  const unitOf = (key: string): string | undefined =>
    bar.success ? bar.data.units?.[key] : undefined;
  return {
    study: `STUDY-${s.number}`,
    title: s.title,
    status: s.status,
    registeredAt: s.registeredAt.toISOString(),
    universe: s.registration.universe,
    window: s.registration.window,
    claim: s.registration.hypothesis.claim,
    passBar: bar.success
      ? {
          statement: bar.data.statement,
          within: bar.data.within,
          across: bar.data.across,
          scopes: bar.data.scopes,
          conditions: bar.data.conditions,
        }
      : null,
    verdict: completed ? completed.verdict : r ? r.outcome : null,
    ranAt: completed?.ranAt ?? null,
    completedAt: completed?.completedAt ?? null,
    scopes:
      evaluated?.scopes.map((sc) => ({
        scope: sc.scope,
        conditions: sc.conditions.map((c) => {
          const rule = bar.success ? bar.data.conditions.find((x) => x.id === c.id) : undefined;
          const unit =
            rule?.type === 'ratio'
              ? 'ratio'
              : rule && 'actual' in rule
                ? rule.type === 'threshold'
                  ? rule.unit
                  : unitOf(rule.actual)
                : undefined;
          return {
            id: c.id,
            state: c.state,
            // N964: a figure in plain numbers (it may be a price) is left out; its state stays.
            value: unit && SHAREABLE.has(unit) ? c.value : null,
          };
        }),
      })) ?? null,
    additions:
      completed?.additions.map((a) => ({
        label: a.label,
        addedAt: a.addedAt,
        verdict: a.verdict,
      })) ?? [],
  };
}
