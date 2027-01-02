'use client';

import {
  groupReturns,
  NEAR_MISS_SHARE,
  nearReturns,
  TRACE_NEXT_SESSIONS,
  type GroupTraceRow,
  type TraceName,
} from '@tm/backtest';
import type { BacktestRunDto, BacktestRunSummaryDto } from '@tm/contracts';
import type { Comparison } from '@tm/domain';
import { Button, cx, Table, Td, Th } from '@tm/ui';
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { formatMarketTime, formatMoney } from '@/lib/backtest-text';
import {
  featuresLine,
  GROUP_NAMES,
  groupRowNote,
  pct,
  rowYear,
  sharePct,
  traceYears,
} from '@/lib/session-trace';
import { ComparisonText } from '@/components/strategy/backtest-detail';
import { GroupDiagnosis } from '@/components/strategy/group-diagnosis';
import { TriesNote } from '@/components/strategy/session-trace';
import { comparisonsOf } from '@/lib/backtest-explain';

/**
 * Strategy Tune slice 1b (design v3 §2, N998, ADR 0259): a traced back test of a group whose
 * Enter when reads each member, session by session. How the names it entered did over the next
 * 1, 3, 5 and 10 sessions against the ones it met but could not fund, the near misses and every
 * member it checked; the equity line; a session's names with their readings and, on the Studio,
 * their Pattern Lab features; and every session in a table.
 *
 * Only the run's owner sees it, in the app: the rows hold Alpaca prices, which no AI tool may
 * read (N964).
 */

const W = 1000;
const H = 160;
const TABLE_PAGE = 50;

const dayOf = (iso: string) => formatMarketTime(iso, '1d');
const money = (v: number) => `${v < 0 ? '−' : ''}${formatMoney(Math.abs(v))}`;
const nexts = TRACE_NEXT_SESSIONS.map((n) => `Next ${n}`);

export function GroupTraceView({
  run,
  runs,
  rows,
  symbol,
}: {
  run: BacktestRunDto;
  runs: readonly BacktestRunSummaryDto[] | null;
  rows: GroupTraceRow[];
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
  const pooled = useMemo(() => groupReturns(shown), [shown]);
  const byCheck = useMemo(() => nearReturns(shown), [shown]);
  const comparisons = useMemo(() => {
    const m = new Map<string, Comparison>();
    const cond = run.result?.conditions;
    if (cond) for (const c of comparisonsOf(cond.entry.condition)) m.set(c.id, c);
    return m;
  }, [run]);
  const checkLabel = (id: string) => {
    const c = comparisons.get(id);
    return c ? <ComparisonText c={c} symbol={symbol} /> : id;
  };
  const features = run.result?.traceFeatures;

  return (
    <div className="space-y-4" data-testid="group-trace">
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

      <div>
        <h4 className="mb-1 text-sm font-semibold">
          Did the names it entered beat the rest? Mean return from the decision&rsquo;s close
        </h4>
        <div className="overflow-x-auto">
          <Table label="Mean next returns by group" sortable={false}>
            <thead>
              <tr>
                <Th>Group</Th>
                <Th numeric>Names</Th>
                {nexts.map((h) => (
                  <Th key={h} numeric>
                    {h}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pooled.map((g) => (
                <tr key={g.key} data-testid={`group-${g.key}`}>
                  <Td>{GROUP_NAMES[g.key]}</Td>
                  <Td numeric>{g.names.toLocaleString()}</Td>
                  {g.mean.map((m, h) => (
                    <Td key={h} numeric>
                      {pct(m)}
                    </Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
        <p className="mt-1 text-xs text-ink-muted" data-testid="trace-features">
          {featuresLine(features)} Next returns count sessions the name had a close; names are
          counted once each session they are listed.
        </p>
      </div>

      {byCheck.length > 0 && (
        <div>
          <h4 className="mb-1 text-sm font-semibold">
            Near misses by comparison: members that comparison alone made false, at any distance
          </h4>
          <div className="overflow-x-auto">
            <Table label="Near misses by comparison" sortable={false}>
              <thead>
                <tr>
                  <Th>Comparison</Th>
                  <Th numeric>Names</Th>
                  {nexts.map((h) => (
                    <Th key={h} numeric>
                      {h}
                    </Th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {byCheck.map((c) => (
                  <tr key={c.check} data-testid={`near-${c.check}`}>
                    <Td>{checkLabel(c.check)}</Td>
                    <Td numeric>{c.names.toLocaleString()}</Td>
                    {c.mean.map((m, h) => (
                      <Td key={h} numeric>
                        {pct(m)}
                      </Td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          <p className="mt-1 text-xs text-ink-muted">
            A session lists by name only the near misses within {NEAR_MISS_SHARE * 100}% of the
            threshold, the closest first.
          </p>
        </div>
      )}

      {shown.length > 0 && row && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <EquityChart
            rows={shown}
            picked={Math.min(picked, shown.length - 1)}
            onPick={setPicked}
          />
          <GroupDetail row={row} columns={features?.columns ?? []} checkLabel={checkLabel} />
        </div>
      )}

      <GroupTable rows={shown} onPick={setPicked} picked={picked} />

      <GroupDiagnosis
        rows={rows}
        trades={run.result?.traceTrades}
        removals={run.result?.traceRemovals}
        year={year}
        checkLabel={checkLabel}
        base={
          run.metrics
            ? {
                netReturnPct: Number(run.metrics.netReturnPct),
                maxDrawdownPct: Number(run.metrics.maxDrawdownPct),
                trades: run.metrics.closedCycles,
              }
            : null
        }
      />
    </div>
  );
}

function EquityChart({
  rows,
  picked,
  onPick,
}: {
  rows: GroupTraceRow[];
  picked: number;
  onPick: (i: number) => void;
}) {
  const id = useId();
  const n = rows.length;
  const step = W / Math.max(1, n);
  const x = (i: number) => (i + 0.5) * step;
  const eq = rows.map((r) => r.equity);
  const lo = Math.min(...eq);
  const hi = Math.max(...eq);
  const y = (v: number) => 8 + (H - 16) * (1 - (v - lo) / (hi - lo || 1));
  const d = rows
    .map((r, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(r.equity).toFixed(1)}`)
    .join('');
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
  return (
    <figure aria-labelledby={id} className="min-w-0 rounded-md border border-line p-3">
      <figcaption id={id} className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-sm font-medium">
        <span>Equity, session by session</span>
        <span className="text-xs font-normal text-entry">▲ names entered</span>
        <span className="text-xs font-normal text-warn">● met, not funded</span>
      </figcaption>
      <div className="flex">
        <svg
          viewBox={`0 0 ${W} ${H + 12}`}
          preserveAspectRatio="none"
          className="min-w-0 flex-1 cursor-crosshair touch-none"
          style={{ height: H + 12 }}
          role="img"
          aria-label="Equity with the sessions that entered names; arrow keys move the session"
          tabIndex={0}
          onPointerDown={pointer}
          onPointerMove={(e) => e.buttons === 1 && pointer(e)}
          onKeyDown={keys}
        >
          <path
            d={d}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
          {rows.map((r, i) =>
            r.entered?.length ? (
              <path key={`e${r.time}`} d={`M${x(i)},${H + 2}l-4,8h8z`} className="fill-entry" />
            ) : null,
          )}
          {rows.map((r, i) =>
            r.notFunded?.length ? (
              <circle key={`n${r.time}`} cx={x(i)} cy={H + 6} r={2.5} className="fill-warn" />
            ) : null,
          )}
          <line
            x1={x(picked)}
            x2={x(picked)}
            y1={0}
            y2={H + 12}
            stroke="currentColor"
            strokeOpacity={0.4}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </div>
      <div className="mt-1 flex justify-between text-xs text-ink-muted">
        <span>{rows[0] ? dayOf(rows[0].time) : ''}</span>
        <span>{rows.at(-1) ? dayOf((rows.at(-1) as GroupTraceRow).time) : ''}</span>
      </div>
    </figure>
  );
}

function NameList({
  title,
  names,
  onPick,
  picked,
  near,
}: {
  title: string;
  names: TraceName[] | undefined;
  onPick: (n: TraceName) => void;
  picked: TraceName | undefined;
  near?: boolean;
}) {
  if (!names?.length) return null;
  return (
    <div>
      <h5 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">{title}</h5>
      <ul className="mt-1 space-y-0.5">
        {names.map((nm) => (
          <li key={`${nm.instrumentId}${nm.check ?? ''}`}>
            <button
              type="button"
              className={cx(
                'flex w-full flex-wrap gap-x-2 rounded px-1 text-left text-sm hover:bg-surface-2',
                picked === nm && 'bg-warn-soft',
              )}
              onClick={() => onPick(nm)}
            >
              <span className="font-medium">{nm.symbol}</span>
              {near && (
                <span className="text-xs text-ink-muted">
                  {nm.check} {sharePct(nm.dist ?? null, 1)}
                </span>
              )}
              <span className="ml-auto font-mono text-xs">
                {nm.next.map((v) => pct(v, 1)).join(' · ')}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function GroupDetail({
  row,
  columns,
  checkLabel,
}: {
  row: GroupTraceRow;
  columns: string[];
  checkLabel: (id: string) => React.ReactNode;
}) {
  const [name, setName] = useState<TraceName | undefined>(undefined);
  useEffect(() => setName(undefined), [row]);
  return (
    <div
      className="min-w-0 space-y-3 rounded-md border border-line p-3 text-sm"
      data-testid="group-session"
    >
      <div>
        <div className="font-semibold">{dayOf(row.time)}</div>
        <div className="text-xs text-ink-muted">
          Equity {money(row.equity)} · day {money(row.pnl)} · holding {money(row.value)} in{' '}
          {row.held.length} {row.held.length === 1 ? 'name' : 'names'}
        </div>
      </div>
      {row.checked !== undefined ? (
        <div className="text-xs">
          Enter when checked {row.checked.toLocaleString()} members: {row.passed ?? 0} passed,{' '}
          {row.entered?.length ?? 0} entered, {row.notFunded?.length ?? 0} not funded,{' '}
          {row.passedOther ?? 0} passed but already held or past the pick count;{' '}
          {row.near?.count ?? 0} near misses, {row.near?.close ?? 0} of them within{' '}
          {NEAR_MISS_SHARE * 100}%.
          {row.near && Object.keys(row.near.byCheck).length > 0 && (
            <ul className="mt-1">
              {Object.entries(row.near.byCheck).map(([k, v]) => (
                <li key={k}>
                  {checkLabel(k)}: {v.count} · next {v.mean.map((m) => pct(m, 1)).join(' · ')}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="text-xs text-ink-muted">No Enter when check this session.</div>
      )}
      <p className="text-xs text-ink-muted">Next 1 · 3 · 5 · 10 sessions, from this close.</p>
      <NameList title="Entered" names={row.entered} onPick={setName} picked={name} />
      <NameList title="Met, not funded" names={row.notFunded} onPick={setName} picked={name} />
      <NameList
        title="Closest near misses"
        names={row.near?.names}
        onPick={setName}
        picked={name}
        near
      />
      {name && <Features name={name} columns={columns} />}
      {row.fills && row.fills.length > 0 && (
        <div>
          <h5 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Fills</h5>
          <ul className="mt-1 text-xs">
            {row.fills.map((f, k) => (
              <li key={k}>
                {f.side} {f.quantity.toLocaleString()} {f.symbol} at {f.price.toFixed(2)} (cycle{' '}
                {f.cycle}
                {f.reason ? `, ${f.reason.replace(/_/g, ' ')}` : ''})
              </li>
            ))}
          </ul>
        </div>
      )}
      {row.held.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-ink-muted">
            Held at the close ({row.held.length})
          </summary>
          <ul className="mt-1 text-xs">
            {row.held.map((h) => (
              <li key={h.symbol}>
                {h.symbol}: {h.quantity.toLocaleString()} shares, {money(h.value)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function Features({ name, columns }: { name: TraceName; columns: string[] }) {
  if (name.f === undefined)
    return <p className="text-xs text-ink-muted">No features were joined for this run.</p>;
  if (name.f === null)
    return (
      <p className="text-xs text-ink-muted" data-testid="no-features">
        {name.symbol}:{' '}
        {name.lab === null
          ? 'Pattern Lab has no instrument for this name.'
          : 'Pattern Lab has no stored features for this name on that day.'}
      </p>
    );
  const f = name.f;
  return (
    <div className="max-h-64 overflow-y-auto rounded border border-line">
      <Table label={`${name.symbol}'s Pattern Lab features`} sortable={false}>
        <thead>
          <tr>
            <Th>{name.symbol} feature</Th>
            <Th numeric>Value</Th>
          </tr>
        </thead>
        <tbody>
          {columns.map((c, i) => (
            <tr key={c}>
              <Td>{c}</Td>
              <Td numeric>
                {f[i] === null || f[i] === undefined ? '—' : (f[i] as number).toPrecision(4)}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function GroupTable({
  rows,
  picked,
  onPick,
}: {
  rows: GroupTraceRow[];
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
        <Table label="Every session of the traced group run" sortable={false}>
          <thead>
            <tr>
              <Th>Session</Th>
              <Th numeric>Equity</Th>
              <Th numeric>Day P/L</Th>
              <Th numeric>Held</Th>
              <Th numeric>Checked</Th>
              <Th numeric>Passed</Th>
              <Th numeric>Near</Th>
              <Th numeric>Entered next 5</Th>
              <Th numeric>All checked next 5</Th>
              <Th>What happened</Th>
            </tr>
          </thead>
          <tbody>
            {slice.map((r, k) => {
              const i = from + k;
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
                  <Td numeric>{money(r.equity)}</Td>
                  <Td numeric>{r.pnl === 0 ? '—' : money(r.pnl)}</Td>
                  <Td numeric>{r.held.length}</Td>
                  <Td numeric>{r.checked?.toLocaleString() ?? '—'}</Td>
                  <Td numeric>{r.passed?.toLocaleString() ?? '—'}</Td>
                  <Td numeric>{r.near?.count.toLocaleString() ?? '—'}</Td>
                  <Td numeric>{pct(r.means?.entered[2] ?? null)}</Td>
                  <Td numeric>{pct(r.means?.checked[2] ?? null)}</Td>
                  <Td>{groupRowNote(r)}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </div>
    </div>
  );
}
