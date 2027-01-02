'use client';

import {
  groupReturns,
  leftBehind,
  pickTrades,
  resultSources,
  timingCurve,
  type GroupTraceRow,
  type ResultSlice,
  type TimingPoint,
  type TraceRemoval,
  type TraceTrade,
} from '@tm/backtest';
import { Button, Table, Td, Th } from '@tm/ui';
import { useMemo, useState, type ReactNode } from 'react';
import { GROUP_NAMES, pct, rowYear } from '@/lib/session-trace';

/**
 * Strategy Tune slice 1c (design v2 §4 items 1 to 4; N998, ADR 0259): the diagnosis under a
 * traced group run. It reads the rules as they are and picks nothing: timing moved earlier
 * and later, each Entry comparison taken out, what the trades left behind, and where the
 * result comes from. Each part can be read with or without 2020, and for the year picked.
 */

const shiftLabel = (p: TimingPoint, side: 'entry' | 'exit') =>
  p.shift === 0
    ? 'As traded'
    : `${Math.abs(p.shift)} session${Math.abs(p.shift) === 1 ? '' : 's'} ${
        p.shift < 0 ? 'earlier' : 'later'
      }${side === 'entry' && p.shift < 0 ? ' (not tradable: the signal wasn’t there yet)' : ''}`;

const tText = (t: number | null | undefined) =>
  t === null || t === undefined ? '—' : `${t < 0 ? '−' : ''}${Math.abs(t).toFixed(2)}`;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h4 className="mb-1 text-sm font-semibold">{title}</h4>
      {children}
    </div>
  );
}

function TimingTable({ trades, side }: { trades: readonly TraceTrade[]; side: 'entry' | 'exit' }) {
  const curve = timingCurve(trades, side);
  return (
    <div className="overflow-x-auto">
      <Table label={side === 'entry' ? 'Entry moved' : 'Exit moved'} sortable={false}>
        <thead>
          <tr>
            <Th>{side === 'entry' ? 'Entry' : 'Exit'}</Th>
            <Th numeric>Trades</Th>
            <Th numeric>Mean trade</Th>
            <Th numeric>Change against as traded</Th>
            <Th numeric>Change less SPY</Th>
          </tr>
        </thead>
        <tbody>
          {curve.map((p) => (
            <tr key={p.shift} data-testid={`timing-${side}-${p.shift}`}>
              <Td className={p.hindsight ? 'text-ink-muted' : undefined}>{shiftLabel(p, side)}</Td>
              <Td numeric>{p.trades.toLocaleString()}</Td>
              <Td numeric>{pct(p.meanPct)}</Td>
              <Td numeric>{pct(p.changePct)}</Td>
              <Td numeric>{pct(p.changeLessSpyPct)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function SliceTable({ label, slices }: { label: string; slices: readonly ResultSlice[] }) {
  return (
    <div className="overflow-x-auto">
      <Table label={label} sortable={false}>
        <thead>
          <tr>
            <Th>{label}</Th>
            <Th numeric>Trades</Th>
            <Th numeric>Mean trade</Th>
            <Th numeric>Less SPY</Th>
            <Th numeric>Sum of trades</Th>
          </tr>
        </thead>
        <tbody>
          {slices.map((s) => (
            <tr key={s.label}>
              <Td>{s.label}</Td>
              <Td numeric>{s.trades.toLocaleString()}</Td>
              <Td numeric>{pct(s.meanPct)}</Td>
              <Td numeric>{pct(s.lessSpyPct)}</Td>
              <Td numeric>{pct(s.sumPct, 1)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

export function GroupDiagnosis({
  rows,
  trades,
  removals,
  year,
  checkLabel,
  base,
}: {
  rows: readonly GroupTraceRow[];
  trades: readonly TraceTrade[] | undefined;
  removals: readonly TraceRemoval[] | undefined;
  /** The year the view shows, or 'all'. */
  year: string;
  checkLabel: (id: string) => ReactNode;
  base: { netReturnPct: number; maxDrawdownPct: number; trades: number } | null;
}) {
  const [no2020, setNo2020] = useState(false);
  const filter = useMemo(
    () => ({ ...(year !== 'all' ? { year } : {}), ...(no2020 ? { without: ['2020'] } : {}) }),
    [year, no2020],
  );
  const picked = useMemo(() => pickTrades(trades ?? [], filter), [trades, filter]);
  const closed = useMemo(() => picked.filter((t) => t.sessions !== null), [picked]);
  const shownRows = useMemo(
    () =>
      rows.filter(
        (r) => (year === 'all' || rowYear(r) === year) && !(no2020 && rowYear(r) === '2020'),
      ),
    [rows, year, no2020],
  );
  const split = useMemo(() => groupReturns(shownRows).filter((g) => g.first), [shownRows]);
  if (!trades) return null;
  const left = leftBehind(closed);
  const where = resultSources(closed);

  return (
    <div className="space-y-4" data-testid="group-diagnosis">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold">Diagnosis</h3>
        <Button
          size="sm"
          variant={no2020 ? 'primary' : 'secondary'}
          onClick={() => setNo2020((v) => !v)}
          aria-pressed={no2020}
        >
          Without 2020
        </Button>
        <span className="text-xs text-ink-muted">
          {closed.length.toLocaleString()} closed trades
          {year !== 'all' ? ` in ${year}` : ''}
          {no2020 ? ', 2020 left out' : ''}. Moved timing goes open to open, before costs.
        </span>
      </div>

      <Section title="1. Timing: each trade with its entry, then its exit, moved">
        <TimingTable trades={closed} side="entry" />
        <div className="mt-2" />
        <TimingTable trades={closed} side="exit" />
      </Section>

      {split.length > 0 && (
        <Section title="The next session split at its open: overnight, then daytime">
          <div className="overflow-x-auto">
            <Table label="Next session split at the open" sortable={false}>
              <thead>
                <tr>
                  <Th>Group</Th>
                  <Th numeric>Names</Th>
                  <Th numeric>Overnight</Th>
                  <Th numeric>Daytime</Th>
                </tr>
              </thead>
              <tbody>
                {split.map((g) => (
                  <tr key={g.key} data-testid={`split-${g.key}`}>
                    <Td>{GROUP_NAMES[g.key]}</Td>
                    <Td numeric>{g.names.toLocaleString()}</Td>
                    <Td numeric>{pct(g.first?.[0])}</Td>
                    <Td numeric>{pct(g.first?.[1])}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </Section>
      )}

      {removals && removals.length > 0 && (
        <Section title="2. What each comparison does: the whole run again with it taken out">
          <div className="overflow-x-auto">
            <Table label="Each comparison taken out" sortable={false}>
              <thead>
                <tr>
                  <Th>Taken out</Th>
                  <Th numeric>Net return</Th>
                  <Th numeric>Worst drawdown</Th>
                  <Th numeric>Trades</Th>
                  <Th numeric>Mean trade</Th>
                  <Th numeric>Less SPY a trade</Th>
                  <Th numeric>t</Th>
                </tr>
              </thead>
              <tbody>
                {base && (
                  <tr>
                    <Td>Nothing (the rules as they are)</Td>
                    <Td numeric>{pct(base.netReturnPct)}</Td>
                    <Td numeric>{pct(-base.maxDrawdownPct)}</Td>
                    <Td numeric>{base.trades.toLocaleString()}</Td>
                    <Td numeric>—</Td>
                    <Td numeric>—</Td>
                    <Td numeric>—</Td>
                  </tr>
                )}
                {removals.map((r) => (
                  <tr key={r.check} data-testid={`removal-${r.check}`}>
                    <Td>{checkLabel(r.check)}</Td>
                    {r.skipped ? (
                      <>
                        <Td>{r.skipped}</Td>
                        {[1, 2, 3, 4, 5].map((k) => (
                          <Td key={k} numeric>
                            —
                          </Td>
                        ))}
                      </>
                    ) : (
                      <>
                        <Td numeric>{pct(r.netReturnPct)}</Td>
                        <Td numeric>{pct(-r.maxDrawdownPct)}</Td>
                        <Td numeric>{r.trades.toLocaleString()}</Td>
                        <Td numeric>{pct(r.averageTradePct)}</Td>
                        <Td numeric>{pct(r.vsSpy?.differencePct)}</Td>
                        <Td numeric>{tText(r.vsSpy?.t)}</Td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          <p className="mt-1 text-xs text-ink-muted">
            Whole-run figures over the run&rsquo;s own dates, whatever year is picked. The near
            misses above say what each comparison kept the strategy out of, session by session.
          </p>
        </Section>
      )}

      <Section title="3. What it left behind">
        <ul className="space-y-0.5 text-sm" data-testid="left-behind">
          <li>Mean trade, open to open: {pct(left.heldPct)}</li>
          <li>
            Best close while held: {pct(left.bestPct)}; worst: {pct(left.worstPct)}
          </li>
          <li>Given up from the best close to the exit: {pct(left.givenUpPct)}</li>
          <li>
            After the exit (from the exit price): {pct(left.afterPct[0])} at the exit
            session&rsquo;s close, {pct(left.afterPct[1])} after 5 sessions, {pct(left.afterPct[2])}{' '}
            after 10
          </li>
          <li>
            Trades that fell more than 5% and still ended up: {left.recovered.toLocaleString()}
          </li>
        </ul>
      </Section>

      <Section title="4. Where the result comes from">
        <div className="space-y-2">
          <SliceTable label="Year" slices={where.years} />
          {where.vix ? (
            <SliceTable label="VIX on the decision day, in thirds" slices={where.vix} />
          ) : (
            <p className="text-xs text-ink-muted">
              No VIX thirds: the VIX is joined on the Mac Studio only.
            </p>
          )}
          <SliceTable label="Trade length" slices={where.lengths} />
          <p className="text-sm" data-testid="best-five">
            The five best trades add up to {pct(where.bestFivePct, 1)}, which is{' '}
            {where.bestFiveSharePct === null ? '—' : `${where.bestFiveSharePct.toFixed(1)}%`} of all
            trades&rsquo; sum.
          </p>
        </div>
      </Section>
    </div>
  );
}
