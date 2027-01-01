import type { LabSavedEventView } from '@tm/db';
import type { LabEventRunResult, LabEventScreen, LabEventSign, LabEventWhy } from '@tm/domain';
import { LAB_EVENT_LOCKBOX_MIN, LAB_LOCKBOX_FIRST_DAY, labDay } from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import Link from 'next/link';
import { MakeEventStrategyButton } from './make-strategy';
import { LadderButton, OpenEventLockboxButton, SaveEventButton } from './saved-event';

const n = (x: number) => x.toLocaleString('en-US');
const pct = (x: number | null | undefined, digits = 2) =>
  x === null || x === undefined
    ? '–'
    : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(digits)}%`;
const share = (x: number | null | undefined) =>
  x === null || x === undefined ? '–' : `${Math.round(x * 100)}%`;
const fig = (x: number | null | undefined) => (x === null || x === undefined ? '–' : x.toFixed(2));

/** The tally line's figures (v3 §4.3): events tested so far and how many would pass by chance. */
export interface EventTally {
  tested: number;
  chance: number;
  searchFrom: string;
  searchTo: string;
}

const COLORS = { event: 'currentColor', first: '#8a8f98', second: '#c08a3e' } as const;

const WHY_CODES: Record<LabEventSign['verdict']['code'], 'ok' | 'neutral' | 'warn'> = {
  holds_up: 'ok',
  too_few: 'warn',
  not_significant: 'neutral',
  control: 'neutral',
  unsteady: 'neutral',
  not_better: 'neutral',
};

/** "Feature in the lowest 20%": a sign at one of the search's six tenths. */
const signWords = (x: LabEventSign) =>
  `${x.column} in the ${x.side === 'le' ? 'lowest' : 'highest'} ${Math.round((x.side === 'le' ? x.q : 1 - x.q) * 100)}%`;

/** Section E (v3 §5, step 3, N972): what set the good cases apart. */
function SectionE({ why }: { why: LabEventWhy }) {
  if (why.kind === 'splits')
    return (
      <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-event-e">
        <summary className="cursor-pointer text-sm font-semibold">
          E. What set the good cases apart <Badge tone="neutral">Exploratory</Badge>
        </summary>
        {why.splits.map((sp) => (
          <Table key={sp.name} label={sp.name}>
            <thead>
              <tr>
                <Th>{sp.name}</Th>
                <Th>Events</Th>
                <Th>After the event</Th>
                <Th>Other bars</Th>
                <Th>Difference</Th>
              </tr>
            </thead>
            <tbody>
              {sp.groups.map((g) => (
                <tr key={g.label}>
                  <Td>{g.label}</Td>
                  <Td>{n(g.events)}</Td>
                  <Td>{pct(g.eventMove)}</Td>
                  <Td>{pct(g.otherMove)}</Td>
                  <Td>{pct(g.diff)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ))}
        {why.notes.map((x) => (
          <p key={x} className="mt-2 text-sm">
            {x}
          </p>
        ))}
      </details>
    );
  const held = why.signs.filter((x) => x.verdict.code === 'holds_up').length;
  return (
    <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-event-e">
      <summary className="cursor-pointer text-sm font-semibold">
        E. {why.question === 'every' ? 'Which stocks did best' : 'What set the good cases apart'}
      </summary>
      <p className="mt-2 text-sm">
        {held === 0
          ? 'No sign holds up.'
          : `${n(held)} sign${held === 1 ? '' : 's'} hold${held === 1 ? 's' : ''} up.`}{' '}
        Signs from the feature list at the search’s six tenths, chosen on earlier years and judged
        on each of {why.folds.length} later years ({why.folds[0] ?? '–'} to{' '}
        {why.folds[why.folds.length - 1] ?? '–'}); {n(why.tested)} tested out of sample. A sign
        passes only if the events with it do better than other bars with it.
      </p>
      <Table label="Signs">
        <thead>
          <tr>
            <Th>Sign</Th>
            <Th>Events</Th>
            <Th>Events with it</Th>
            <Th>Other bars with it</Th>
            <Th>Difference</Th>
            <Th>t</Th>
            <Th>Years better</Th>
            <Th>Verdict</Th>
          </tr>
        </thead>
        <tbody>
          {why.signs.map((x) => (
            <tr key={`${x.column}|${x.side}|${x.q}`}>
              <Td>{signWords(x)}</Td>
              <Td>{n(x.events)}</Td>
              <Td>{pct(x.eventMove)}</Td>
              <Td>{pct(x.otherMove)}</Td>
              <Td>{pct(x.diff)}</Td>
              <Td>{fig(x.t)}</Td>
              <Td>
                {x.yearsBetter} of {x.years}
              </Td>
              <Td>
                <Badge tone={WHY_CODES[x.verdict.code]}>{x.verdict.text}</Badge>
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <p className="mt-2 text-sm">
        Moves are excess moves over the window, against the average stock on the same bar. The bar
        to beat: the 95th percentile of {why.control.runs} shuffled copies’ signs, t{' '}
        {fig(why.control.p95)}. Read: {n(why.rows.events)} event bars and an even sample of{' '}
        {n(why.rows.sample)} member bars.
      </p>
      {why.notes.map((x) => (
        <p key={x} className="mt-1 text-sm">
          {x}
        </p>
      ))}
    </details>
  );
}

/** The average path after the event beside both yardsticks, the window marked (v3 §4.4). */
function PathChart({ screen }: { screen: LabEventScreen }) {
  const lines = [
    { key: 'event', label: 'After the event', values: screen.path.event },
    { key: 'first', label: screen.yardsticks[0]?.words ?? '', values: screen.path.first },
    { key: 'second', label: screen.yardsticks[1]?.words ?? '', values: screen.path.second },
  ] as const;
  const all = lines.flatMap((l) => l.values).filter((v): v is number => v !== null);
  const lo = Math.min(0, ...all);
  const hi = Math.max(0, ...all);
  const span = hi - lo || 1;
  const last = Math.max(1, screen.path.event.length - 1);
  const x = (k: number) => (k / last) * 600;
  const y = (v: number) => 150 - ((v - lo) / span) * 140;
  const d = (vs: readonly (number | null)[]) =>
    vs
      .map((v, k) => (v === null ? null : `${x(k).toFixed(1)},${y(v).toFixed(1)}`))
      .filter(Boolean)
      .map((p, i) => `${i ? 'L' : 'M'}${p}`)
      .join(' ');
  return (
    <figure className="rounded-md border border-line p-3" data-testid="lab-event-path">
      <figcaption className="mb-1 text-sm font-medium">
        Average path after the event, from the entry (the next bar’s open), {screen.window} bars
      </figcaption>
      <div className="flex gap-2">
        <div className="flex flex-col justify-between text-right text-xs text-ink-muted tabular-nums">
          <span>{pct(hi, 1)}</span>
          <span>{pct(lo, 1)}</span>
        </div>
        <svg
          role="img"
          aria-label={`After the event: ${pct(screen.path.event.at(-1))} after ${screen.window} bars; ${lines[1].label}: ${pct(screen.path.first.at(-1))}; ${lines[2].label}: ${pct(screen.path.second.at(-1))}`}
          viewBox="0 0 600 160"
          preserveAspectRatio="none"
          className="h-40 w-full text-accent"
        >
          <line x1="0" x2="600" y1={y(0)} y2={y(0)} stroke="#d0d4da" strokeDasharray="4 4" />
          <line x1={x(last)} x2={x(last)} y1="0" y2="160" stroke="#d0d4da" />
          {lines.map((l) => (
            <path
              key={l.key}
              d={d(l.values)}
              fill="none"
              stroke={COLORS[l.key]}
              strokeWidth={l.key === 'event' ? 2.5 : 1.5}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
      </div>
      <ul className="mt-2 flex flex-wrap gap-4 text-xs text-ink-muted">
        {lines.map((l) => (
          <li key={l.key}>
            <span
              aria-hidden
              className="mr-1 inline-block w-4 border-t-2 align-middle"
              style={{ borderColor: l.key === 'event' ? undefined : COLORS[l.key] }}
            />
            {l.label}
          </li>
        ))}
      </ul>
    </figure>
  );
}

/** The first screen's lower part and the closed sections A to D (v3 §4). */
function Screen({ screen }: { screen: LabEventScreen }) {
  const s = screen;
  return (
    <>
      <PathChart screen={s} />
      <dl className="grid gap-3 sm:grid-cols-3" data-testid="lab-event-numbers">
        <div>
          <dt className="text-xs text-ink-muted">Move over the window</dt>
          <dd className="text-lg font-semibold tabular-nums">{pct(s.numbers.move)}</dd>
        </div>
        <div>
          <dt className="text-xs text-ink-muted">Share that reached the spike</dt>
          <dd className="text-lg font-semibold tabular-nums">{share(s.numbers.spikeShare)}</dd>
        </div>
        <div>
          <dt className="text-xs text-ink-muted">Typical largest fall before the window’s end</dt>
          <dd className="text-lg font-semibold tabular-nums">{pct(s.numbers.fall)}</dd>
        </div>
      </dl>
      <p className="text-xs text-ink-muted">
        Average trade after costs (the app’s hold of the window): {pct(s.numbers.afterCosts)}.
      </p>
      {s.yardsticks.some((y) => y.smallest) && (
        <ul className="list-disc space-y-1 pl-5 text-sm" data-testid="lab-event-smallest">
          {s.yardsticks.map((y) => {
            const side = s.side ?? 'rise';
            const m = y.smallest;
            if (!m) return null;
            const bar =
              side === 'rise'
                ? pct(m.rise)
                : side === 'fall'
                  ? pct(m.fall)
                  : `${pct(m.rise)} as a rise or ${pct(m.fall)} as a fall`;
            return (
              <li key={y.key}>
                Against {y.words}: {pct(y.diff)}; the smallest difference this run could have
                confirmed: {bar}.
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function Sections({ screen }: { screen: LabEventScreen }) {
  const s = screen;
  const [a] = s.yardsticks;
  return (
    <>
      <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-event-a">
        <summary className="cursor-pointer text-sm font-semibold">
          A. The move after each number of bars
        </summary>
        <Table label="Moves after the event">
          <thead>
            <tr>
              <Th>Bars</Th>
              <Th>After the event</Th>
              <Th>{s.scorer === 'each' ? 'Average stock, same days' : 'Other days'}</Th>
              {s.scorer === 'series' && <Th>Matched days</Th>}
            </tr>
          </thead>
          <tbody>
            {s.horizons.map((h) => (
              <tr key={h.bars} className={h.tested ? 'font-semibold' : 'text-ink-muted'}>
                <Td>
                  {h.bars}
                  {h.tested ? ' (tested)' : ''}
                </Td>
                <Td>{pct(h.event)}</Td>
                <Td>{pct(h.first)}</Td>
                {s.scorer === 'series' && <Td>{pct(h.second)}</Td>}
              </tr>
            ))}
          </tbody>
        </Table>
        <p className="mt-2 text-xs text-ink-muted">
          Only the window’s own number of bars is tested; the others are shown, not tested.
        </p>
      </details>
      <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-event-b">
        <summary className="cursor-pointer text-sm font-semibold">
          B. How long until a move, and a fall
        </summary>
        <Table label="Bars until a move">
          <thead>
            <tr>
              <Th>Size</Th>
              <Th>Never up within 20 bars</Th>
              <Th>Median bars up</Th>
              <Th>Never down within 20 bars</Th>
              <Th>Median bars down</Th>
            </tr>
          </thead>
          <tbody>
            {s.reach.map((r) => (
              <tr key={r.level}>
                <Td>±{r.level}%</Td>
                <Td>
                  {share(r.up.never)}{' '}
                  <span className="text-ink-muted">(otherwise {share(r.up.firstNever)})</span>
                </Td>
                <Td>{fig(r.up.median)}</Td>
                <Td>
                  {share(r.down.never)}{' '}
                  <span className="text-ink-muted">(otherwise {share(r.down.firstNever)})</span>
                </Td>
                <Td>{fig(r.down.median)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </details>
      <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-event-c">
        <summary className="cursor-pointer text-sm font-semibold">
          C. The way there, and the worst fall before the spike
        </summary>
        <p className="mt-2 text-sm">
          {n(s.way.winners)} event{s.way.winners === 1 ? '' : 's'} reached the spike; median bars to
          get there {fig(s.way.medianBars)}; median worst fall before it {pct(s.way.medianFall)}.
        </p>
      </details>
      <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-event-d">
        <summary className="cursor-pointer text-sm font-semibold">D. Year by year</summary>
        <Table label="Year by year">
          <thead>
            <tr>
              <Th>Year</Th>
              <Th>Events</Th>
              <Th>Move</Th>
              <Th>Against {a?.key === 'average' ? 'the average stock' : 'other days'}</Th>
            </tr>
          </thead>
          <tbody>
            {s.years.map((y) => (
              <tr key={y.year}>
                <Td>{y.year}</Td>
                <Td>{n(y.events)}</Td>
                <Td>{pct(y.move)}</Td>
                <Td>{pct(y.diff)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
        <p className="mt-2 text-sm">
          Without 2020: {n(s.without2020.events)} events, {pct(s.without2020.diff)} against{' '}
          {a?.words}
          {s.scorer === 'each' ? ` (t ${fig(s.without2020.stat)})` : ''}. Share of the difference
          from the five largest events: {share(s.topFiveShare)}.
        </p>
      </details>
      {s.why && <SectionE why={s.why} />}
      <details
        className="rounded-lg border border-line bg-surface p-4"
        data-testid="lab-event-judged"
      >
        <summary className="cursor-pointer text-sm font-semibold">How this was judged</summary>
        <div className="mt-2 space-y-2 text-sm">
          {s.side && s.side !== 'rise' && (
            <p data-testid="lab-event-side">
              Tested for {s.side === 'fall' ? 'a fall' : 'a rise or a fall (2 tries)'}
              {s.heldAs ? `; held up as a ${s.heldAs}` : ''}.
            </p>
          )}
          {s.yardsticks.map((y) => {
            const side = s.side ?? 'rise';
            const v = (x: number | null) => (s.scorer === 'each' ? fig(x) : pct(x));
            const passes = (side !== 'fall' && y.pass) || (side !== 'rise' && y.passFall === true);
            return (
              <p key={y.key}>
                Against {y.words}: {pct(y.diff)} (
                {s.scorer === 'each' ? `t ${fig(y.stat)}` : `difference ${pct(y.stat)}`}
                ); the {n(s.control.shuffles)} shuffled copies’{' '}
                {side === 'rise'
                  ? `95th percentile is ${v(y.bar)}`
                  : side === 'fall'
                    ? `5th percentile is ${v(y.barLow ?? null)}`
                    : `5th and 95th percentiles are ${v(y.barLow ?? null)} and ${v(y.bar)}`}
                .{' '}
                {!y.judged ? (
                  <Badge tone="warn">Can’t be judged</Badge>
                ) : passes ? (
                  <Badge tone="ok">
                    {side === 'either'
                      ? y.pass
                        ? 'Passes as a rise'
                        : 'Passes as a fall'
                      : 'Passes'}
                  </Badge>
                ) : (
                  <Badge tone="neutral">Does not pass</Badge>
                )}
                {y.unmatched ? ` ${n(y.unmatched)} events found no match and were left out.` : ''}
                {y.noShuffle && (
                  <span data-testid="lab-event-no-shuffle">
                    {' '}
                    Per day: {pct(y.perDay ?? null)}. With no shuffle, the one-sided 5% bar is t{' '}
                    {fig(y.noShuffle.crit)} ({n(y.noShuffle.df)} degrees of freedom):{' '}
                    {(side !== 'fall' && y.noShuffle.rise) || (side !== 'rise' && y.noShuffle.fall)
                      ? 'passes'
                      : 'does not pass'}
                    .
                  </span>
                )}
              </p>
            );
          })}
          {s.monthT !== undefined && (
            <p>Month-block check: t {fig(s.monthT ?? null)} across months.</p>
          )}
          {s.scorerVersion && s.scorerVersion >= 2 ? (
            <p data-testid="lab-event-control">
              Scorer v{s.scorerVersion}: each shuffled copy keeps every event on its day and moves
              it to another member that day (any member for the first yardstick, one in the same
              tenth of volatility for the second); the copies are centred at{' '}
              {(s.control.centre ?? []).map((c) => fig(c)).join(' and ')}. The figure is the
              per-event difference’s t, and the test with no shuffle sits beside the shuffled one.
              To hold up, the event must pass both tests against both yardsticks, and the per-event
              and per-day differences must agree in sign.
            </p>
          ) : (
            <p>
              The shuffled copies move each event to another day of the same year in the same VIX
              third{s.scorer === 'series' ? ', kept a window apart' : ''}. To hold up, the event
              must pass against both yardsticks.
            </p>
          )}
        </div>
      </details>
    </>
  );
}

/**
 * An "After an event I choose" run's result (design v3 §4, step 1, N968): the verdict sentence,
 * the count line, the tally line, the path beside both yardsticks, the three numbers, sections
 * A to D (step 2, N970), E (step 3, N972) and the event list with chart links.
 */
export function EventResults({
  result,
  tally,
  runNo,
  saved,
  rescored,
}: {
  result: LabEventRunResult;
  tally?: EventTally;
  /**
   * The result is a re-score (N990): scored again by a newer scorer, kept beside the original;
   * the original's verdict and label, with when it was made.
   */
  rescored?: {
    madeAt: string;
    older: { scorerVersion: number; verdict: string; promising?: string }[];
  };
  /** Set for an admin: the buttons under the first screen (v3 §4.6). */
  runNo?: number;
  /** The run's saved event (N974), with its lockbox and forward record. */
  saved?: LabSavedEventView | null;
}) {
  const c = result.count;
  const screen = result.screen;
  return (
    <>
      <Card className="space-y-3" data-testid="lab-event-result">
        <h2 className="section-title">Results</h2>
        <p className="text-base font-semibold" data-testid="lab-event-verdict">
          {result.verdict.text}
        </p>
        {rescored && (
          <div className="space-y-1 text-sm" data-testid="lab-event-rescored">
            <p>
              Re-scored with the each-stock scorer v{screen?.scorerVersion ?? 2} (a control centred
              at zero): the same events, data, seed and search period, so it is not a new try. The
              original stays:
            </p>
            {rescored.older.map((o, i) => (
              <p key={i} className="text-ink-muted" data-testid="lab-event-old-verdict">
                Scored with the old control (scorer v{o.scorerVersion}): {o.verdict}
                {o.promising ? ` Label: promising as a ${o.promising}.` : ''}
              </p>
            ))}
          </div>
        )}
        {screen?.promising && (
          <p className="text-sm" data-testid="lab-event-promising">
            <Badge tone="neutral">Promising</Badge> as a {screen.promising}: the difference is on
            that side against both yardsticks, both figures are beyond the shuffled copies’{' '}
            {screen.promising === 'rise' ? '80th' : '20th'} percentile, and it was on that side in
            more than half of its years. A label only, not a verdict
            {rescored
              ? '; a re-score saves no event by itself.'
              : ': the event is saved for the forward record by itself.'}
          </p>
        )}
        <p className="text-sm" data-testid="lab-event-count">
          {n(c.events)} event{c.events === 1 ? '' : 's'}, {n(c.apart)} kept apart by the window,{' '}
          {c.years} year{c.years === 1 ? '' : 's'} covered
          {c.firstDay && c.lastDay ? ` (${labDay(c.firstDay)} to ${labDay(c.lastDay)})` : ''}, on{' '}
          {n(c.instruments)} instrument{c.instruments === 1 ? '' : 's'}
          {screen?.eventDays !== undefined
            ? `, on ${n(screen.eventDays)} separate event day${screen.eventDays === 1 ? '' : 's'}`
            : ''}
          . Needed: at least {n(c.minimum.events)} in at least {c.minimum.years} years.{' '}
          {c.enough ? <Badge tone="ok">Enough</Badge> : <Badge tone="warn">Too few</Badge>}
        </p>
        {tally && (
          <p className="text-sm" data-testid="lab-event-tally">
            {n(tally.tested)} event{tally.tested === 1 ? '' : 's'} tested so far; about{' '}
            {tally.chance.toFixed(1)} of them would pass by chance (from the pass rate of shuffled
            copies). You chose this event knowing the years {labDay(tally.searchFrom)} to{' '}
            {labDay(tally.searchTo)}. The lockbox, from {labDay(LAB_LOCKBOX_FIRST_DAY)}, stays
            sealed.
          </p>
        )}
        {screen && <Screen screen={screen} />}
        {screen && runNo !== undefined && (
          <div className="flex flex-wrap gap-4" data-testid="lab-event-buttons">
            <MakeEventStrategyButton runNo={runNo} />
            {!saved && <SaveEventButton runNo={runNo} />}
            {!result.ladder && <LadderButton runNo={runNo} />}
          </div>
        )}
      </Card>
      {result.ladder && <Ladder ladder={result.ladder} />}
      {saved && <SavedEvent saved={saved} engine={result.engine} runNo={runNo} />}
      {screen && <Sections screen={screen} />}
      <details
        className="rounded-lg border border-line bg-surface p-4"
        data-testid="lab-event-list"
      >
        <summary className="cursor-pointer text-sm font-semibold">
          Event list ({n(result.list.length)}
          {result.list.length < c.events ? ` of ${n(c.events)}` : ''})
        </summary>
        <div className="mt-3 max-h-[32rem] overflow-auto">
          <Table label="Events">
            <thead>
              <tr>
                <Th>Event bar</Th>
                <Th>Instrument</Th>
                <Th>Buy fills at the open of</Th>
                <Th>Chart</Th>
              </tr>
            </thead>
            <tbody>
              {result.list.map((e) => (
                <tr key={`${e.symbol}-${e.day}`}>
                  <Td>{labDay(e.day)}</Td>
                  <Td>{e.symbol}</Td>
                  <Td>{e.entryDay ? labDay(e.entryDay) : 'after the search period'}</Td>
                  <Td>
                    <Link
                      className="underline"
                      href={`/research?symbol=${encodeURIComponent(e.symbol)}&date=${e.day}`}
                    >
                      Open
                    </Link>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
      {result.notes.length > 0 && (
        <details
          className="rounded-lg border border-line bg-surface p-4"
          data-testid="lab-event-notes"
        >
          <summary className="cursor-pointer text-sm font-semibold">Data notes</summary>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
            {result.notes.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** The event run's lines under Advanced. */
export function EventAdvanced({ result }: { result: LabEventRunResult }) {
  return (
    <>
      <dt className="text-ink-muted">Engine</dt>
      <dd>{result.engine}</dd>
      <dt className="text-ink-muted">Bars worked out</dt>
      <dd>
        {n(result.count.bars)}; true on {n(result.count.trueBars)}; could not be worked out on{' '}
        {n(result.count.unknownBars)}
      </dd>
      <dt className="text-ink-muted">Run time</dt>
      <dd>
        {result.seconds.total} s (reading bars {result.seconds.load} s)
      </dd>
    </>
  );
}

/** The saved event (v3 §6 and §7, N974): when it was frozen, its lockbox, its forward record. */
function SavedEvent({
  saved,
  engine,
  runNo,
}: {
  saved: LabSavedEventView;
  engine: string;
  runNo?: number | undefined;
}) {
  const count = saved.lockboxCount?.events;
  const o = saved.opening;
  const mine = o?.savedEventId === saved.id;
  const rows = saved.forward.rows;
  const changed = rows.some((r) => r.engine !== saved.engine) || engine !== saved.engine;
  const outcomes = rows.filter((r) => r.kind === 'outcome' && r.move !== null);
  const mean = outcomes.length
    ? outcomes.reduce((a, r) => a + (r.move as number), 0) / outcomes.length
    : null;
  return (
    <Card className="space-y-3" data-testid="lab-saved-event">
      <h2 className="section-title">Saved event</h2>
      <p className="text-sm">
        Saved {saved.savedAt.slice(0, 16).replace('T', ' ')} UTC, frozen with code {saved.engine}.
        Lockbox {labDay(saved.definition.lockbox.from)} to {labDay(saved.definition.lockbox.to)}.
      </p>
      <div className="space-y-1 text-sm" data-testid="lab-saved-event-lockbox">
        <p>
          {count === undefined
            ? 'The lockbox has not been counted yet; the ML host counts it on its next pass.'
            : `The lockbox holds ${n(count)} event${count === 1 ? '' : 's'}; it opens at ${LAB_EVENT_LOCKBOX_MIN}.`}{' '}
          Event lockbox openings so far: {n(saved.openings)}.
        </p>
        {o ? (
          <p>
            {mine ? 'Opened' : 'This family’s lockbox was opened from another saved event'}{' '}
            {o.openedAt.slice(0, 16).replace('T', ' ')} UTC with {n(o.events)} events.{' '}
            {o.status === 'requested'
              ? 'Waiting for the ML host’s answer.'
              : o.status === 'failed'
                ? `It could not be worked out: ${o.error ?? 'no reason given'}.`
                : o.result
                  ? `${o.result.verdict.text} Average move ${pct(o.result.move)}; ${o.result.yardsticks
                      .map((y) => `against ${y.words}: ${pct(y.diff)}${y.pass ? ' (passes)' : ''}`)
                      .join('; ')}.`
                  : ''}
          </p>
        ) : (
          runNo !== undefined &&
          count !== undefined &&
          count >= LAB_EVENT_LOCKBOX_MIN && (
            <OpenEventLockboxButton savedEventId={saved.id} runNo={runNo} />
          )
        )}
      </div>
      <div className="space-y-2" data-testid="lab-saved-event-forward">
        <h3 className="text-sm font-semibold">Forward record</h3>
        <p className="text-xs text-ink-muted">
          Worked out each night on the new bars with the frozen definition. It is not a new try and
          does not add to the tally.
          {saved.forward.lastPass
            ? ` Last brought up to date ${saved.forward.lastPass.at.slice(0, 16).replace('T', ' ')} UTC, bars to ${labDay(saved.forward.lastPass.to)}.`
            : ' Not worked out yet.'}
        </p>
        {changed && (
          <p className="text-xs text-danger" data-testid="lab-saved-event-code-changed">
            The code that works it out is no longer the frozen version ({saved.engine}).
          </p>
        )}
        {rows.length === 0 ? (
          <p className="text-sm text-ink-muted">No events since the save.</p>
        ) : (
          <>
            <p className="text-sm">
              {n(rows.length)} event{rows.length === 1 ? '' : 's'}, {n(outcomes.length)} with the
              window complete{mean !== null ? `, average move ${pct(mean)}` : ''}.
            </p>
            <Table label="Forward record">
              <thead>
                <tr>
                  <Th>Event bar</Th>
                  <Th>Symbol</Th>
                  <Th>Move over the window</Th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(-200).map((r) => (
                  <tr key={`${r.symbol}|${r.day}`}>
                    <Td>{r.day}</Td>
                    <Td>{r.symbol}</Td>
                    <Td>
                      {r.kind === 'gone'
                        ? 'No longer an event (data corrected)'
                        : r.kind === 'seen'
                          ? 'Window not complete yet'
                          : pct(r.move)}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </>
        )}
      </div>
    </Card>
  );
}

/** The ladder (N975): the event as run and at neighbouring settings, side by side. */
function Ladder({ ladder }: { ladder: NonNullable<LabEventRunResult['ladder']> }) {
  const words: Record<string, string> = {
    too_few: 'Too few events',
    counted: 'Counted',
    holds: 'Holds up',
    volatile: 'Only a volatile time',
    none: 'No difference',
    paths: 'Paths only',
  };
  return (
    <Card className="space-y-2" data-testid="lab-event-ladder">
      <h2 className="section-title">The ladder</h2>
      <p className="text-xs text-ink-muted">
        The same event with one number moved a step either side, worked out the same way. It counts
        as {ladder.tries} {ladder.tries === 1 ? 'try' : 'tries'} in the tally. An effect that holds
        only on one rung is likely chance.
      </p>
      <Table label="The ladder">
        <thead>
          <tr>
            <Th>Setting</Th>
            <Th>Events</Th>
            <Th>Average move</Th>
            <Th>Against the 1st yardstick</Th>
            <Th>Against the 2nd yardstick</Th>
            <Th>Verdict</Th>
          </tr>
        </thead>
        <tbody>
          {ladder.rungs.map((r) => (
            <tr key={r.setting}>
              <Td>{r.setting}</Td>
              <Td>{n(r.apart)}</Td>
              <Td>{pct(r.move)}</Td>
              {[0, 1].map((k) => (
                <Td key={k}>
                  {r.yardsticks[k]
                    ? `${pct(r.yardsticks[k].diff)}${r.yardsticks[k].pass ? ' (passes)' : ''}`
                    : '–'}
                </Td>
              ))}
              <Td>{words[r.verdict] ?? r.verdict}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}
