import { ARMS, type Arm } from './arms';
import type { Manifest } from './data';
import { DEFINITIONS } from './definitions';
import type { Entry, Figures, Verdict } from './runs';
import type { describeFits, Stage1 } from './stage1';

/** The two reports in Markdown, from the files the other steps wrote. Nothing is computed twice. */

const n2 = (v: number) =>
  v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v: number | null) => (v === null ? 'n/a' : `${n2(v * 100)}%`);
const dec = (v: number | null) => (v === null ? 'n/a' : Number.isFinite(v) ? n2(v) : 'no limit');
const usd = (v: number) => `${v < 0 ? '-' : ''}$${n2(Math.abs(v))}`;

const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) =>
  [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');

export interface Stage1File {
  definitions: string;
  commit: string | null;
  snapshot: string;
  counts: Stage1;
  members: number;
  leftOut: { symbol: string; reason: string }[];
  cut: string[];
  missing: { symbol: string; sessions: number }[];
  coverage: string[];
  priceJumps: { symbol: string; day: string; ratio: number }[];
  entriesAfterJump: { symbol: string; decided: string }[];
}

export interface RegimeReport {
  passed: boolean;
  fits: ReturnType<typeof describeFits>;
  described: ReturnType<typeof describeFits>;
  lookahead: { cuts: unknown[] };
}

const source = (s: { definitions: string; commit: string | null }, m: Manifest) =>
  `Store version ${m.storeVersion ?? 'none'}, code ${s.commit?.slice(0, 8) ?? 'unknown'}, definitions sha256 \`${s.definitions}\`, data sha256 \`${m.sha256}\`.`;

export function stage1Report(s: Stage1File, regime: RegimeReport, m: Manifest): string {
  const c = s.counts;
  const need = DEFINITIONS.stage1;
  const last = regime.fits.at(-1);
  return `# HMM regime filter, stage 1: counts only

**${
    c.passed
      ? 'The counts pass: go on to stage 2.'
      : 'Cannot be judged: too few entries fall in stress, so the study stops here.'
  }** ${c.entriesInStress} of ${c.entries} v3b entries were decided in stress, in ${c.spellsWithEntries} separate stress spells. The rule needs at least ${need.minEntriesInStress} entries in at least ${need.minSpellsWithEntries} spells. No profit or loss was split by state.

**Look-ahead test: ${regime.passed ? 'passed' : 'FAILED'}.** With the data cut at each of ${regime.lookahead.cuts.length} random dates and everything recomputed, the stress probability and the switch came out ${regime.passed ? 'exactly as in the full run' : 'different from the full run'}.

${table(
  ['Year', 'Sessions', 'In stress', 'Spells started', 'v3b entries', 'Entries in stress'],
  [
    ...Object.entries(c.years).map(([y, r]) => [
      y,
      r.sessions,
      r.sessionsInStress,
      r.spellsStarted,
      r.entries,
      r.entriesInStress,
    ]),
    ['All', c.sessions, c.sessionsInStress, c.spells.length, c.entries, c.entriesInStress],
  ],
)}

Stress spells, dated by the sessions whose entries they decide (one session after the state itself):

${table(
  ['From', 'To', 'Sessions', 'Entries'],
  c.spells.map((x) => [x.from, x.to, x.sessions, x.entries]),
)}

## Questions from section 9

1. **SPX and VIX in the local store.** Yes, both, as Cboe's own closes. The model reads SPX and VIX from ${m.vix.first}, the first day both are held.
2. **First date v3b can trade.** The store holds S&P 500 membership by day for the whole sample. Daily bars start on 2016-01-04 and the 12-month return needs 252 sessions, so the first decision is possible on ${DEFINITIONS.sample.from}.${c.entries > 0 ? '' : ' No entry was found.'}
3. **When the paper run checks the entry.** Once for each new daily close, about five minutes after it, with the order sent for the next open. Cboe publishes the day's official SPX and VIX closes hours later, so reading the state of the session before is what a live run could do.

## The model

${table(
  ['', 'SPX daily move (sd)', 'Typical VIX', 'Chance to stay'],
  (last?.states ?? []).map((x) => [
    x.stress ? 'Stress' : 'Calm',
    pct(x.returnSd),
    n2(x.vix),
    pct(x.stay),
  ]),
)}

This is the ${last?.year ?? ''} fit, trained through ${last?.trainedThrough ?? ''}. ${
    regime.fits.every((f) => f.converged)
      ? 'Every yearly fit settled.'
      : 'Some fits did not settle.'
  } The three-state version (description only) has VIX levels of ${(
    regime.described.at(-1)?.states ?? []
  )
    .map((x) => n2(x.vix))
    .join(', ')} in its last fit.

## Data

- ${s.members} S&P 500 members have bars. Left out: ${s.leftOut.length ? s.leftOut.map((x) => `${x.symbol} (${x.reason})`).join('; ') : 'none'}.
- Tickers cut where they did not trade for more than ${DEFINITIONS.data.maxGapSessions} sessions, so two companies are never joined: ${s.cut.length ? s.cut.join('; ') : 'none'}.
- Member sessions without a bar: ${s.missing.reduce((a, x) => a + x.sessions, 0).toLocaleString('en-US')}${
    s.missing.length
      ? `, most of them ${s.missing
          .slice(0, 5)
          .map((x) => `${x.symbol} (${x.sessions})`)
          .join(', ')}`
      : ''
  }.
- Closes that moved more than threefold in a session: ${s.priceJumps.length ? s.priceJumps.map((j) => `${j.symbol} ${j.day} (${n2(j.ratio)}x)`).join('; ') : 'none'}. Entries within a year after one: ${s.entriesAfterJump.length}.
${s.coverage.map((w) => `- ${w}`).join('\n')}
- Known weakness: v3b's own rules were chosen after seeing recent years, 2025 and 2026 included, so its record here is flattering in every arm. No price from 2025-01-02 on was read.

${source(s, m)}
`;
}

type ArmResult = { all: Figures; years: Record<string, Figures>; entries: Entry[] };

export interface Stage2File {
  definitions: string;
  commit: string | null;
  arms: Record<Arm, ArmResult>;
}

const HEAD = [
  'Trades',
  'Win rate',
  'Average return',
  'Profit factor',
  'Net return',
  'Max drawdown',
  'Return ÷ drawdown',
  'Sharpe',
  'Average exposure',
];
const cells = (f: Figures) => [
  f.trades,
  pct(f.winRate),
  f.averageReturnPct === null ? 'n/a' : `${n2(f.averageReturnPct)}%`,
  dec(f.profitFactor),
  pct(f.netReturn),
  pct(f.maxDrawdown),
  dec(f.returnOverDrawdown),
  dec(f.sharpe),
  pct(f.averageExposure),
];

export function stage2Report(
  s: Stage2File,
  one: Stage1File,
  v: Verdict & { placebos: number },
  m: Manifest,
): string {
  const { arms } = s;
  const share = (i: number, x: number | null) => (i < 2 ? pct(x) : dec(x));
  const blocked = one.counts.spells.map((spell) => {
    const lost = arms.C.entries.filter((e) => e.decided >= spell.from && e.decided <= spell.to);
    return { spell, lost, net: lost.reduce((a, e) => a + e.net, 0) };
  });
  const all = blocked.flatMap((b) => b.lost);
  const beats = (a: Figures, b: Figures) =>
    (a.returnOverDrawdown ?? -Infinity) > (b.returnOverDrawdown ?? -Infinity);
  const vixNote =
    beats(arms.F.all, arms.C.all) && !beats(arms.E.all, arms.F.all)
      ? '\nThe plain VIX rule (arm F) has a better return over drawdown than v3b, and the HMM does not beat it. That is a finding for a new study with its own rules, not a pass here.\n'
      : '';
  return `# HMM regime filter, stage 2: ${v.passed ? 'PASS' : 'FAIL'}

**${
    v.passed
      ? 'The HMM filter meets all four conditions. Stage 3 waits for the go-ahead.'
      : 'The HMM filter does not meet all four conditions, so nothing enters the app and nothing is retuned.'
  }**

${table(
  ['Condition', 'Needed', 'Found', 'Met'],
  v.checks.map((c, i) => [
    c.name,
    `${i === 3 ? 'above' : 'at least'} ${share(i, c.needed)}`,
    share(i, c.value),
    c.passed ? 'Yes' : 'No',
  ]),
)}

Sample ${DEFINITIONS.sample.from} to ${DEFINITIONS.sample.to}, ${usd(Number(DEFINITIONS.backtest.initialCapital))} an arm, ${DEFINITIONS.backtest.slippageBps} basis points a side. ${v.placebos.toLocaleString('en-US')} placebos.
${vixNote}
## The arms

${table(
  ['Arm', ...HEAD],
  ARMS.map((a) => [`${a}: ${DEFINITIONS.arms[a]}`, ...cells(arms[a].all)]),
)}

A trade still open at the end counts as a trade but not in the win rate, average return or profit factor. Only C, E, F and the placebos decide the result.

## What the filter blocked

Each stress spell, with the entries v3b (arm C) made in it and what they came to there. Together: ${all.length} entries, ${usd(all.reduce((a, e) => a + e.net, 0))}.

${table(
  ['From', 'To', 'Entries blocked', 'Result in arm C'],
  blocked.map((b) => [b.spell.from, b.spell.to, b.lost.length, usd(b.net)]),
)}

Blocking an entry also leaves cash and a place for later ones, so the arms differ by more than this sum.

## By year

Trades are counted in the year they were decided.

${ARMS.map(
  (a) =>
    `### ${a}: ${DEFINITIONS.arms[a]}\n\n${table(
      ['Year', ...HEAD],
      Object.entries(arms[a].years).map(([y, f]) => [y, ...cells(f)]),
    )}`,
).join('\n\n')}

## Limits

- v3b's own rules were chosen after seeing recent years, 2025 and 2026 included, so every arm's record is flattering.
- No price from 2025-01-02 on was read.
- This study counts as one trial.

${source(s, m)}
`;
}
