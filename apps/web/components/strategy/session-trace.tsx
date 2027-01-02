'use client';

import {
  TRACE_PAGE_ROWS,
  traceTradeExtremes,
  type GroupTraceRow,
  type SessionTraceRow,
  type TraceStopKind,
} from '@tm/backtest';
import type { BacktestRunDto, BacktestRunSummaryDto } from '@tm/contracts';
import type { Comparison } from '@tm/domain';
import { Button, cx, Table, Td, Th } from '@tm/ui';
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ComparisonText } from '@/components/strategy/backtest-detail';
import { GroupTraceView } from '@/components/strategy/group-trace';
import { apiClient } from '@/lib/api-client';
import { comparisonsOf, CONDITION_OUTCOMES } from '@/lib/backtest-explain';
import { formatMarketTime, formatMoney } from '@/lib/backtest-text';
import {
  backtestCounts,
  closestCheck,
  entryCheckIds,
  nearestStop,
  pct,
  rowYear,
  sharePct,
  STOP_NAMES,
  stopKinds,
  traceYears,
} from '@/lib/session-trace';

/**
 * Strategy Tune slice 1a (design v3 §2, N997, ADR 0258): a traced back test, session by
 * session. A price chart with the entries, exits, held stretches and stop levels; a strip per
 * Entry check (green where it held, with how far it was from flipping); the session's full
 * readings beside it; every session in a table; and each trade's best and worst close.
 *
 * Only the run's owner sees it, in the app: the rows hold Alpaca prices, which no AI tool may
 * read (N964).
 */

const W = 1000;
const PRICE_H = 220;
const STRIP_H = 14;
const STRIP_GAP = 4;
const TABLE_PAGE = 50;

const dayOf = (iso: string) => formatMarketTime(iso, '1d');
const num = (v: number | null, places = 2) =>
  v === null
    ? '—'
    : v.toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places });

export function SessionTrace({
  run,
  runs,
  symbol,
}: {
  run: BacktestRunDto;
  /** The strategy's back tests, for the count beside the chart. */
  runs: readonly BacktestRunSummaryDto[] | null;
  symbol: (instrumentId: string) => string | undefined;
}) {
  const total = run.result?.traceRows ?? 0;
  const [rows, setRows] = useState<unknown[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setFailed(false);
    const pages = Math.ceil(total / TRACE_PAGE_ROWS);
    (async () => {
      const all: unknown[] = [];
      for (let p = 0; p < pages; p++) {
        const got = await apiClient.backtests.trace(run.id, p);
        all.push(...(got.rows as unknown[]));
      }
      if (!cancelled) setRows(all);
    })().catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [run.id, total]);

  if (failed) return <p className="text-sm text-danger">The sessions could not be loaded.</p>;
  if (!rows)
    return <p className="text-sm text-ink-muted">Loading {total.toLocaleString()} sessions…</p>;
  // N998: a group run's rows are the group's, not one asset's.
  if (run.result?.traceKind === 'group')
    return <GroupTraceView run={run} runs={runs} rows={rows as GroupTraceRow[]} symbol={symbol} />;
  return <TraceView run={run} runs={runs} rows={rows as SessionTraceRow[]} symbol={symbol} />;
}

/**
 * The tries count beside a trace (v3 §1): ideas read off the view are tries too, and go
 * through "What if" rather than new rules and another run.
 */
export function TriesNote({ runs }: { runs: readonly BacktestRunSummaryDto[] | null }) {
  const counts = backtestCounts(runs);
  return (
    <p className="rounded-md border border-warn bg-warn-soft p-3 text-sm" data-testid="trace-tries">
      This strategy has had {counts.runs.toLocaleString()} back{' '}
      {counts.runs === 1 ? 'test' : 'tests'} over {counts.versions.toLocaleString()} rule{' '}
      {counts.versions === 1 ? 'version' : 'versions'}. An idea you read off this view is a try too:
      test it through &ldquo;What if&rdquo;, which counts it and scores it on years it was not read
      from, rather than by changing the rules and running again.
    </p>
  );
}

export function TraceView({
  run,
  runs,
  rows,
  symbol,
}: {
  run: BacktestRunDto;
  runs: readonly BacktestRunSummaryDto[] | null;
  rows: SessionTraceRow[];
  symbol: (instrumentId: string) => string | undefined;
}) {
  const years = useMemo(() => traceYears(rows), [rows]);
  const [year, setYear] = useState<string>('all');
  const shown = useMemo(
    () => (year === 'all' ? rows : rows.filter((r) => rowYear(r) === year)),
    [rows, year],
  );
  const [picked, setPicked] = useState<number>(() => Math.max(0, rows.length - 1));
  useEffect(() => setPicked(Math.max(0, shown.length - 1)), [shown]);
  const row = shown[Math.min(picked, shown.length - 1)];

  const comparisons = useMemo(() => {
    const byId = new Map<string, Comparison>();
    const cond = run.result?.conditions;
    if (cond)
      for (const c of [
        ...comparisonsOf(cond.entry.condition),
        ...comparisonsOf(cond.exit.condition),
      ])
        byId.set(c.id, c);
    return byId;
  }, [run]);
  const checkIds = useMemo(() => entryCheckIds(rows), [rows]);
  const kinds = useMemo(() => stopKinds(rows), [rows]);
  const trades = useMemo(() => traceTradeExtremes(rows), [rows]);
  const asset = run.result?.symbols ? Object.values(run.result.symbols)[0] : undefined;

  return (
    <div className="space-y-4" data-testid="session-trace">
      <TriesNote runs={runs} />

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Sessions shown">
        <Button
          size="sm"
          variant={year === 'all' ? 'primary' : 'secondary'}
          onClick={() => setYear('all')}
        >
          All {rows.length.toLocaleString()} sessions
        </Button>
        {years.map((y) => (
          <Button
            key={y}
            size="sm"
            variant={year === y ? 'primary' : 'secondary'}
            onClick={() => setYear(y)}
          >
            {y}
          </Button>
        ))}
      </div>

      {shown.length > 0 && row && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <TraceChart
            rows={shown}
            picked={Math.min(picked, shown.length - 1)}
            onPick={setPicked}
            checkIds={checkIds}
            kinds={kinds}
            label={(id) => {
              const c = comparisons.get(id);
              return c ? <ComparisonText c={c} symbol={symbol} /> : id;
            }}
            asset={asset ?? 'Asset'}
          />
          <SessionDetail row={row} comparisons={comparisons} symbol={symbol} />
        </div>
      )}

      <TradesTable trades={trades} />
      <SessionTable rows={shown} onPick={setPicked} picked={picked} />
    </div>
  );
}

function TraceChart({
  rows,
  picked,
  onPick,
  checkIds,
  kinds,
  label,
  asset,
}: {
  rows: SessionTraceRow[];
  picked: number;
  onPick: (i: number) => void;
  checkIds: string[];
  kinds: TraceStopKind[];
  label: (id: string) => React.ReactNode;
  asset: string;
}) {
  const id = useId();
  const priceStops = kinds.filter((k) => k !== 'strategy_trail');
  const strips = checkIds.length + 1 + (kinds.length > 0 ? 1 : 0);
  const H = PRICE_H + STRIP_GAP + strips * (STRIP_H + STRIP_GAP);
  const n = rows.length;
  const step = W / Math.max(1, n);
  const x = (i: number) => (i + 0.5) * step;
  const values = rows
    .flatMap((r) => [
      r.close,
      ...(r.stops ?? []).filter((s) => s.kind !== 'strategy_trail').map((s) => s.level),
    ])
    .filter((v): v is number => v !== null);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const y = (v: number) => 8 + (PRICE_H - 16) * (1 - (v - lo) / (hi - lo || 1));
  const line = (pick: (r: SessionTraceRow) => number | null | undefined) => {
    let d = '';
    let pen = false;
    rows.forEach((r, i) => {
      const v = pick(r);
      if (v === null || v === undefined) {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const held: [number, number][] = [];
  rows.forEach((r, i) => {
    if (r.quantity === 0) return;
    const last = held.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else held.push([i, i]);
  });
  const stripTop = (k: number) => PRICE_H + STRIP_GAP + k * (STRIP_H + STRIP_GAP);
  const pointer = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - box.left) / box.width) * n);
    onPick(Math.max(0, Math.min(n - 1, i)));
  };
  const keys = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === 'ArrowLeft') onPick(Math.max(0, picked - 1));
    else if (e.key === 'ArrowRight') onPick(Math.min(n - 1, picked + 1));
    else return;
    e.preventDefault();
  };
  const first = rows[0];
  const last = rows.at(-1);
  return (
    <figure aria-labelledby={id} className="min-w-0 rounded-md border border-line p-3">
      <figcaption id={id} className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-sm font-medium">
        <span>{asset} close, held stretches shaded</span>
        <span className="text-xs font-normal text-entry">▲ entry fill</span>
        <span className="text-xs font-normal text-exit">▼ exit fill</span>
        {priceStops.map((k) => (
          <span key={k} className="text-xs font-normal text-danger">
            ┅ {STOP_NAMES[k]}
          </span>
        ))}
      </figcaption>
      <div className="flex gap-2">
        <div className="hidden w-44 shrink-0 flex-col text-xs text-ink-muted sm:flex" aria-hidden>
          <div
            style={{ height: PRICE_H + STRIP_GAP }}
            className="flex flex-col justify-between py-1 text-right tabular-nums"
          >
            <span>{num(hi)}</span>
            <span>{num(lo)}</span>
          </div>
          {checkIds.map((c) => (
            <div
              key={c}
              className="truncate"
              style={{ height: STRIP_H + STRIP_GAP, lineHeight: `${STRIP_H}px` }}
            >
              {label(c)}
            </div>
          ))}
          <div style={{ height: STRIP_H + STRIP_GAP, lineHeight: `${STRIP_H}px` }}>Entry fired</div>
          {kinds.length > 0 && (
            <div style={{ height: STRIP_H + STRIP_GAP, lineHeight: `${STRIP_H}px` }}>
              Room to nearest stop
            </div>
          )}
        </div>
        <svg
          role="img"
          tabIndex={0}
          aria-label={`${asset} closes from ${first ? dayOf(first.time) : ''} to ${last ? dayOf(last.time) : ''}, between ${num(lo)} and ${num(hi)}. ${held.length} held stretches. Use the arrow keys to step through the sessions; the readings are beside the chart and in the table below.`}
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          style={{ height: H }}
          className="min-w-0 flex-1 cursor-crosshair touch-pan-y text-accent outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onPointerMove={pointer}
          onPointerDown={pointer}
          onKeyDown={keys}
          data-testid="trace-chart"
        >
          {held.map(([a, b]) => (
            <rect
              key={a}
              x={a * step}
              y={0}
              width={(b - a + 1) * step}
              height={PRICE_H}
              className="fill-entry-soft"
            />
          ))}
          {priceStops.map((k) => (
            <path
              key={k}
              d={line((r) => r.stops?.find((s) => s.kind === k)?.level)}
              fill="none"
              strokeWidth="1.5"
              strokeDasharray="4 3"
              vectorEffect="non-scaling-stroke"
              className="stroke-danger"
            />
          ))}
          <path
            d={line((r) => r.close)}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
          {rows.map((r, i) =>
            (r.fills ?? []).map((f, k) => {
              const at = y(f.price);
              const entry = f.phase === 'entry';
              const s = Math.max(5, Math.min(9, step));
              return (
                <path
                  key={`${i}-${k}`}
                  d={
                    entry
                      ? `M${x(i) - s},${at + 2 * s}L${x(i) + s},${at + 2 * s}L${x(i)},${at + 2}Z`
                      : `M${x(i) - s},${at - 2 * s}L${x(i) + s},${at - 2 * s}L${x(i)},${at - 2}Z`
                  }
                  className={entry ? 'fill-entry' : 'fill-exit'}
                />
              );
            }),
          )}
          {checkIds.map((c, k) =>
            rows.map((r, i) => {
              const check = r.entry?.checks.find((x) => x.id === c);
              if (!check) return null;
              // Stronger where it was further from flipping, so near misses read pale.
              const strength =
                check.dist === null ? 0.5 : Math.min(1, 0.35 + Math.abs(check.dist) * 10);
              return (
                <rect
                  key={`${c}-${i}`}
                  x={i * step}
                  y={stripTop(k)}
                  width={Math.max(step, 0.6)}
                  height={STRIP_H}
                  opacity={strength}
                  className={
                    check.truth === true
                      ? 'fill-ok'
                      : check.truth === false
                        ? 'fill-line'
                        : 'fill-warn'
                  }
                />
              );
            }),
          )}
          {rows.map((r, i) =>
            r.entry?.outcome ? (
              <rect
                key={`f-${i}`}
                x={i * step}
                y={stripTop(checkIds.length)}
                width={Math.max(step, 1.5)}
                height={STRIP_H}
                className={r.entry.outcome === 'fired' ? 'fill-entry' : 'fill-warn'}
              />
            ) : null,
          )}
          {kinds.length > 0 &&
            rows.map((r, i) => {
              const s = nearestStop(r);
              if (!s) return null;
              // Darker the closer the nearest stop: within 2% is full strength.
              const strength = Math.max(0.15, Math.min(1, 1 - s.dist / 0.1));
              return (
                <rect
                  key={`s-${i}`}
                  x={i * step}
                  y={stripTop(checkIds.length + 1)}
                  width={Math.max(step, 0.6)}
                  height={STRIP_H}
                  opacity={strength}
                  className="fill-danger"
                />
              );
            })}
          <line
            x1={x(picked)}
            x2={x(picked)}
            y1={0}
            y2={H}
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            className="stroke-ink-muted"
          />
        </svg>
      </div>
      <div className="mt-1 flex justify-between text-xs text-ink-muted sm:pl-46">
        <span>{first ? dayOf(first.time) : ''}</span>
        <span>{last ? dayOf(last.time) : ''}</span>
      </div>
      <p className="mt-2 text-xs text-ink-muted">
        Strips: green where the check held and grey where it did not, paler the closer it was to
        flipping; amber where it had no data. &ldquo;Entry fired&rdquo; marks firings (amber: true
        but held back). The stop strip darkens as the close nears the nearest stop. Tap or use the
        arrow keys to read a session.
      </p>
    </figure>
  );
}

function SessionDetail({
  row,
  comparisons,
  symbol,
}: {
  row: SessionTraceRow;
  comparisons: Map<string, Comparison>;
  symbol: (instrumentId: string) => string | undefined;
}) {
  const phase = (name: 'Entry' | 'Exit', p: SessionTraceRow['entry']) =>
    p && (
      <div>
        <dt className="mt-2 font-medium">
          {name}: {p.truth === true ? 'true' : p.truth === false ? 'false' : 'no data'}
          {p.outcome && (
            <span className="block text-xs font-normal text-ink-muted">
              {CONDITION_OUTCOMES[p.outcome]}
            </span>
          )}
        </dt>
        {p.checks.map((c) => {
          const cmp = comparisons.get(c.id);
          return (
            <dd key={c.id} className="ml-0 mt-1 text-xs">
              <span
                className={
                  c.truth === true ? 'text-ok' : c.truth === false ? 'text-ink-muted' : 'text-warn'
                }
              >
                {c.truth === true ? '✓' : c.truth === false ? '✗' : '?'}
              </span>{' '}
              {cmp ? <ComparisonText c={cmp} symbol={symbol} /> : c.id}
              <span className="block tabular-nums text-ink-muted">
                {num(c.left, 4)} vs {num(c.right, 4)}, {sharePct(c.dist)} from the threshold
              </span>
            </dd>
          );
        })}
      </div>
    );
  return (
    <aside
      className="rounded-md border border-line p-3 text-sm"
      aria-live="polite"
      data-testid="trace-session"
    >
      <h4 className="font-semibold">{dayOf(row.time)}</h4>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 tabular-nums">
        <dt className="text-ink-muted">Open / high</dt>
        <dd>
          {num(row.open)} / {num(row.high)}
        </dd>
        <dt className="text-ink-muted">Low / close</dt>
        <dd>
          {num(row.low)} / {num(row.close)}
        </dd>
        <dt className="text-ink-muted">Day</dt>
        <dd>{pct(row.ret)}</dd>
        <dt className="text-ink-muted">Next 1/3/5/10</dt>
        <dd>{row.next.map((v) => pct(v, 1)).join(' · ')}</dd>
        <dt className="text-ink-muted">Held</dt>
        <dd>
          {row.quantity.toLocaleString()} {row.quantity !== 0 && `(${formatMoney(row.value)})`}
        </dd>
        <dt className="text-ink-muted">Equity</dt>
        <dd>
          {formatMoney(row.equity)} ({row.pnl >= 0 ? '+' : '−'}
          {formatMoney(Math.abs(row.pnl))})
        </dd>
      </dl>
      {(row.fills ?? []).map((f, i) => (
        <p key={i} className={cx('mt-2 text-xs', f.phase === 'entry' ? 'text-entry' : 'text-exit')}>
          {f.phase === 'entry' ? 'Entry' : 'Exit'} fill: {f.side.replace(/_/g, ' ')}{' '}
          {f.quantity.toLocaleString()} at {num(f.price)}
          {f.reason && ` (${f.reason.replace(/_/g, ' ')})`}
        </p>
      ))}
      <dl>
        {phase('Entry', row.entry)}
        {phase('Exit', row.exit)}
      </dl>
      {row.stops && row.stops.length > 0 && (
        <dl className="mt-2">
          {row.stops.map((s) => (
            <div key={s.kind} className="text-xs">
              <dt className="inline font-medium">{STOP_NAMES[s.kind]}: </dt>
              <dd className="inline tabular-nums">
                {s.kind === 'strategy_trail' ? formatMoney(s.level) : num(s.level)}, room{' '}
                {sharePct(s.dist)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </aside>
  );
}

function TradesTable({ trades }: { trades: ReturnType<typeof traceTradeExtremes> }) {
  if (trades.length === 0)
    return <p className="text-sm text-ink-muted">No trades in these sessions.</p>;
  return (
    <div>
      <h4 className="mb-1 text-sm font-semibold">
        Each trade&apos;s best and worst close while held
      </h4>
      <div className="overflow-x-auto">
        <Table label="Each trade's best and worst close while held, from its entry price">
          <thead>
            <tr>
              <Th>Cycle</Th>
              <Th>Entry</Th>
              <Th>Exit</Th>
              <Th numeric>Sessions</Th>
              <Th numeric>Best</Th>
              <Th numeric>Worst</Th>
              <Th numeric>At exit</Th>
              <Th>Why it ended</Th>
            </tr>
          </thead>
          <tbody>
            {trades.map((t) => (
              <tr key={t.cycle}>
                <Td>{t.cycle}</Td>
                <Td>{dayOf(t.entryTime)}</Td>
                <Td>{t.exitTime ? dayOf(t.exitTime) : 'Still held'}</Td>
                <Td numeric>{t.sessions}</Td>
                <Td numeric>
                  {pct(t.best?.pct ?? null)}
                  {t.best && (
                    <span className="block text-xs text-ink-muted">{dayOf(t.best.time)}</span>
                  )}
                </Td>
                <Td numeric>
                  {pct(t.worst?.pct ?? null)}
                  {t.worst && (
                    <span className="block text-xs text-ink-muted">{dayOf(t.worst.time)}</span>
                  )}
                </Td>
                <Td numeric>{pct(t.exitPct)}</Td>
                <Td>{t.exitReason ? t.exitReason.replace(/_/g, ' ') : '—'}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  );
}

function SessionTable({
  rows,
  picked,
  onPick,
}: {
  rows: SessionTraceRow[];
  picked: number;
  onPick: (i: number) => void;
}) {
  const [page, setPage] = useState(() => Math.max(0, Math.ceil(rows.length / TABLE_PAGE) - 1));
  useEffect(() => setPage(Math.max(0, Math.ceil(rows.length / TABLE_PAGE) - 1)), [rows]);
  const pages = Math.max(1, Math.ceil(rows.length / TABLE_PAGE));
  const from = page * TABLE_PAGE;
  const slice = rows.slice(from, from + TABLE_PAGE);
  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">Every session</h4>
        <span className="text-xs text-ink-muted">
          {from + 1}–{from + slice.length} of {rows.length.toLocaleString()}
        </span>
        <Button
          size="sm"
          variant="secondary"
          disabled={page === 0}
          onClick={() => setPage(page - 1)}
        >
          Earlier
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={page >= pages - 1}
          onClick={() => setPage(page + 1)}
        >
          Later
        </Button>
      </div>
      <div className="overflow-x-auto">
        <Table label="Every session of the traced run" sortable={false}>
          <thead>
            <tr>
              <Th>Session</Th>
              <Th numeric>Close</Th>
              <Th numeric>Day</Th>
              <Th numeric>Next 1</Th>
              <Th numeric>Next 5</Th>
              <Th numeric>Next 10</Th>
              <Th numeric>Held</Th>
              <Th numeric>Day P/L</Th>
              <Th>Entry</Th>
              <Th numeric>Closest check</Th>
              <Th numeric>Stop room</Th>
            </tr>
          </thead>
          <tbody>
            {slice.map((r, k) => {
              const i = from + k;
              const near = closestCheck(r);
              const stop = nearestStop(r);
              return (
                <tr
                  key={r.time}
                  className={cx(
                    'cursor-pointer',
                    i === picked && 'bg-warn-soft',
                    r.fills && 'font-medium',
                  )}
                  onClick={() => onPick(i)}
                >
                  <Td>{dayOf(r.time)}</Td>
                  <Td numeric>{num(r.close)}</Td>
                  <Td numeric>{pct(r.ret)}</Td>
                  <Td numeric>{pct(r.next[0] ?? null)}</Td>
                  <Td numeric>{pct(r.next[2] ?? null)}</Td>
                  <Td numeric>{pct(r.next[3] ?? null)}</Td>
                  <Td numeric>{r.quantity.toLocaleString()}</Td>
                  <Td numeric>
                    {r.pnl === 0 ? '—' : `${r.pnl > 0 ? '+' : '−'}${formatMoney(Math.abs(r.pnl))}`}
                  </Td>
                  <Td>
                    {r.fills?.some((f) => f.phase === 'entry')
                      ? 'Entry fill'
                      : r.fills?.length
                        ? 'Exit fill'
                        : r.entry?.outcome === 'fired'
                          ? 'Fired'
                          : r.entry?.truth === true
                            ? 'True'
                            : r.entry
                              ? 'False'
                              : '—'}
                  </Td>
                  <Td numeric>{near ? sharePct(near.dist, 1) : '—'}</Td>
                  <Td numeric>{stop ? sharePct(stop.dist, 1) : '—'}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </div>
    </div>
  );
}
