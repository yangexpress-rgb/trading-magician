'use client';

import { formatDateTime, nyDate, type DisplayPreferences } from '@tm/domain';
import {
  neededText,
  readingText,
  verdictText,
  type ExplainLeaf,
  type TriggerExplain,
} from '@tm/domain/trigger-explain';
import type { RunEntryCheck } from '@tm/db';
import { Badge, Table, Td, Th } from '@tm/ui';
import { formatDay } from '@/lib/backtest-text';

/** Checks shown before "Show all". */
const SHOWN = 10;

/**
 * N750 (O-054): every close's Entry check, whether or not it entered. The
 * runtime stores one on each pass that judges Entry; until now only a check
 * that placed an order could be opened (from that order), so a group run that
 * entered nothing showed no reasoning at all. A selection run lists the
 * market-wide gates once and how many selected stocks met each per-stock rule.
 */
export function EntryChecksSection({
  checks,
  more,
  prefs,
}: {
  checks: readonly RunEntryCheck[];
  more: boolean;
  prefs: DisplayPreferences;
}) {
  const when = (iso: string) =>
    formatDateTime(iso, prefs, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  return (
    <section aria-labelledby="entry-checks-heading" className="mb-6">
      <h2 id="entry-checks-heading" className="section-title">
        Entry checks
      </h2>
      <p className="mt-1 text-sm text-ink-muted">
        Entry when is checked each time a new close is in, and every check is kept here, also the
        ones that entered nothing. An entry placed in the evening fills at the next open.
      </p>
      {checks.length === 0 ? (
        <p className="mt-2 text-sm text-ink-muted">
          No entry checks are stored for this strategy&apos;s runs yet.
        </p>
      ) : (
        <div className="mt-2">
          <Table label="Entry checks" phoneStack sortable={false}>
            <thead>
              <tr>
                <Th>Close</Th>
                <Th>Result</Th>
                <Th>Why</Th>
                <Th>Checked</Th>
              </tr>
            </thead>
            <tbody>
              {checks.slice(0, SHOWN).map((c) => (
                <CheckRow key={c.id} check={c} when={when} />
              ))}
            </tbody>
          </Table>
          {checks.length > SHOWN && (
            <details className="mt-2">
              <summary className="cursor-pointer text-sm">
                Show {checks.length - SHOWN} older checks
              </summary>
              <Table label="Older entry checks" phoneStack sortable={false}>
                <thead>
                  <tr>
                    <Th>Close</Th>
                    <Th>Result</Th>
                    <Th>Why</Th>
                    <Th>Checked</Th>
                  </tr>
                </thead>
                <tbody>
                  {checks.slice(SHOWN).map((c) => (
                    <CheckRow key={c.id} check={c} when={when} />
                  ))}
                </tbody>
              </Table>
            </details>
          )}
          {more && (
            <p className="mt-1 text-xs text-ink-muted">
              Only the newest {checks.length} checks are listed.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function CheckRow({ check: c, when }: { check: RunEntryCheck; when: (iso: string) => string }) {
  return (
    <tr>
      <Td className="whitespace-nowrap">{formatDay(nyDate(new Date(c.dataTime)))}</Td>
      <Td>
        <EntryResult result={c.result} acted={c.acted} />
        {c.funding && c.funding.notFunded.length > 0 && (
          <div className="mt-1">
            <Badge tone="neutral">{c.funding.notFunded.length} met, not funded</Badge>
          </div>
        )}
      </Td>
      <Td>
        {c.members ? <GroupWhy members={c.members} /> : <PlainWhy check={c} />}
        {c.funding && <FundingWhy funding={c.funding} />}
      </Td>
      <Td className="whitespace-nowrap">{when(c.evaluatedAt)}</Td>
    </tr>
  );
}

function EntryResult({ result, acted }: { result: string; acted: boolean }) {
  if (acted) return <Badge tone="ok">Entered</Badge>;
  if (result === 'true') return <Badge tone="warn">Met, nothing placed</Badge>;
  if (result === 'unknown') return <Badge tone="warn">Unknown: data missing or stale</Badge>;
  return <Badge tone="neutral">No entry</Badge>;
}

const dollars = (v: string) =>
  `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * N764 (O-042): a Selection close funds its new picks in rank order until the
 * cash or the strategy's exposure room runs out. The rest are met, not
 * funded: no order was placed for them and nothing was rejected.
 */
export function fundingSummary(funding: NonNullable<RunEntryCheck['funding']>): string {
  const total = funding.funded.length + funding.notFunded.length;
  if (total === 0) return '';
  if (funding.notFunded.length === 0)
    return total === 1
      ? 'The new pick was funded.'
      : `All ${total} new picks were funded, in rank order.`;
  return `Funded ${funding.funded.length} of ${total} new picks in rank order; ${funding.notFunded.length} met, not funded.`;
}

function FundingWhy({ funding }: { funding: NonNullable<RunEntryCheck['funding']> }) {
  const line = fundingSummary(funding);
  if (!line) return null;
  const rank = (r: number | null) => (r === null ? '' : ` (#${r})`);
  return (
    <div className="mt-2 space-y-1 text-sm">
      <p>{line}</p>
      {funding.funded.length > 0 && (
        <p className="text-xs text-ink-muted">
          Funded: {funding.funded.map((p) => `${p.symbol}${rank(p.rank)}`).join(', ')}
        </p>
      )}
      {funding.notFunded.length > 0 && (
        <ul className="text-xs text-ink-muted">
          {funding.notFunded.map((p) => (
            <li key={p.instrumentId}>
              <span className="font-medium text-content">{p.symbol}</span>
              {rank(p.rank)} · met, not funded {p.when === 'open' ? 'at the open' : 'at the close'}:
              needed {dollars(p.needed)}, {dollars(p.left)} left
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function leafLine(l: ExplainLeaf): string {
  return `${l.measure} was ${readingText(l.reading)}, needed ${neededText(l)}`;
}

const metWord = (met: boolean | null) =>
  met === true ? 'met' : met === false ? 'not met' : 'unknown';

/** A check with one reading: its verdict and each condition. */
function PlainWhy({ check: c }: { check: RunEntryCheck }) {
  const x = c.explain;
  if (!x) return <span className="text-ink-muted">This check kept no readings.</span>;
  return (
    <div className="space-y-1 text-sm">
      <p>{verdictText(x, 'entry')}</p>
      <ul className="text-xs text-ink-muted">
        {x.leaves.map((l) => (
          <li key={l.id}>
            {leafLine(l)} · {metWord(l.met)}
          </li>
        ))}
      </ul>
      {!c.explainStored && (
        <p className="text-xs text-ink-muted">
          Labelled from the stored readings and the run&apos;s strategy version.
        </p>
      )}
    </div>
  );
}

interface LeafTally {
  id: string;
  /** Same reading for every stock (e.g. the SPY gate): shown once. */
  shared: ExplainLeaf | null;
  /** The measure for "this stock", e.g. "RSI(2, 1d) of the stock". */
  measure: string;
  needed: string;
  met: number;
  notMet: number;
  unknown: number;
}

/** Per condition: a market-wide gate's reading once, or how many stocks met a per-stock rule. */
export function tallyLeaves(
  members: readonly { symbol: string; explain: TriggerExplain }[],
): LeafTally[] {
  const first = members[0];
  if (!first) return [];
  return first.explain.leaves.map((leaf, i) => {
    const all = members.map((m) => m.explain.leaves[i]).filter((l): l is ExplainLeaf => !!l);
    const shared = all.every(
      (l) => l.measure === leaf.measure && l.reading === leaf.reading && l.met === leaf.met,
    );
    const generic = (s: string) => swapSymbol(s, first.symbol, 'the stock');
    return {
      id: leaf.id,
      shared: shared && swapSymbol(leaf.measure, first.symbol, '') === leaf.measure ? leaf : null,
      measure: generic(leaf.measure),
      needed: generic(leaf.needed ?? ''),
      met: all.filter((l) => l.met === true).length,
      notMet: all.filter((l) => l.met === false).length,
      unknown: all.filter((l) => l.met === null).length,
    };
  });
}

const OPS: Record<string, string> = {
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  eq: '=',
  neq: '≠',
};

/** A selection run's check: gates once, per-stock rules as counts, then each stock. */
function GroupWhy({ members }: { members: NonNullable<RunEntryCheck['members']> }) {
  if (members.length === 0)
    return <span className="text-sm">No stocks were selected at this close.</span>;
  const passed = members.filter((m) => m.explain.truth === true);
  const tallies = tallyLeaves(members);
  const sorted = [...members].sort(
    (a, b) =>
      Number(b.explain.truth === true) - Number(a.explain.truth === true) ||
      b.explain.leaves.filter((l) => l.met === true).length -
        a.explain.leaves.filter((l) => l.met === true).length ||
      a.symbol.localeCompare(b.symbol),
  );
  return (
    <div className="space-y-1 text-sm">
      <p>
        {passed.length === 0
          ? `None of the ${members.length} selected stocks met every condition.`
          : `${passed.length} of ${members.length} selected stocks met every condition: ${passed
              .map((m) => m.symbol)
              .join(', ')}.`}
      </p>
      <ul className="text-xs text-ink-muted">
        {tallies.map((t) => (
          <li key={t.id}>
            {t.shared ? (
              <>
                {leafLine(t.shared)} · <span className="text-content">{metWord(t.shared.met)}</span>{' '}
                (same for every stock)
              </>
            ) : (
              <>
                {t.measure}{' '}
                {t.needed ? `${OPS[firstOp(members, t.id)] ?? ''} ${t.needed}`.trim() : ''} ·{' '}
                <span className="text-content">
                  met by {t.met} of {members.length}
                </span>
                {t.unknown > 0 ? ` · ${t.unknown} without a reading` : ''}
              </>
            )}
          </li>
        ))}
      </ul>
      <details>
        <summary className="cursor-pointer text-xs">Each selected stock ({members.length})</summary>
        <ul className="mt-1 space-y-1 text-xs">
          {sorted.map((m) => (
            <li key={m.instrumentId}>
              <span className="font-medium text-content">{m.symbol}</span>{' '}
              {m.explain.truth === true ? '· all met' : ''}
              <span className="text-ink-muted">
                {m.explain.leaves
                  .filter((l, i) => !tallies[i]?.shared)
                  .map(
                    (l) =>
                      ` · ${shortMeasure(l.measure, m.symbol)} ${readingText(l.reading)} (${neededText(l)}) ${l.met === true ? '✓' : l.met === false ? '✗' : '?'}`,
                  )
                  .join('')}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function firstOp(members: NonNullable<RunEntryCheck['members']>, leafId: string): string {
  return members[0]?.explain.leaves.find((l) => l.id === leafId)?.operator ?? '';
}

/** `text` with the whole-word symbol replaced (so "A" never touches "SMA"). */
export function swapSymbol(text: string, symbol: string, by: string): string {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(?<![A-Za-z0-9.])${escaped}(?![A-Za-z0-9.])`, 'g'), by);
}

/** A per-stock measure without its symbol, e.g. "RSI(2, 1d)" or "close". */
function shortMeasure(measure: string, symbol: string): string {
  const s = swapSymbol(measure, symbol, '')
    .replace(/\s+of\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s || measure;
}
