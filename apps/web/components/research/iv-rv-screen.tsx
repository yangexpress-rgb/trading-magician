import {
  IV_RV_TEST_LABELS,
  type IvRvRow,
  type IvRvScreenOutput,
  type IvRvTest,
  type PutPick,
  shownPct,
} from '@tm/domain';
import { Card, Table, Td, TdNumeric, Th } from '@tm/ui';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Ticker } from '@/components/ticker/ticker';

/**
 * The IV/RV premium-selling screen's stored output (brief v0.1, N644, ADR
 * 0172), read only. Everything shown comes from the stored day: the
 * thresholds it used, its limitation lines, and every list.
 */

const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);
const num = (v: number | null | undefined, places = 2) => (v == null ? '—' : v.toFixed(places));
const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function Section({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: ReactNode;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card>
      <section aria-labelledby={`${id}-heading`} className="space-y-3">
        <h2 id={`${id}-heading`} className="section-title">
          {title}
        </h2>
        {note && <p className="max-w-prose text-sm text-prose">{note}</p>}
        {children}
      </section>
    </Card>
  );
}

export function thresholdLines(o: IvRvScreenOutput): { test: IvRvTest; text: string }[] {
  const t = o.settings.thresholds;
  return [
    { test: 'ivPercentile', text: `IV percentile (1 year) ≥ ${t.minIvPercentile}` },
    { test: 'ivRvRatio', text: `IV / realised volatility ≥ ${t.minIvRvRatio.toFixed(2)}` },
    { test: 'rv20', text: `RV20 ≤ ${pct(t.maxRv20)} a year` },
    {
      test: 'rv20VsRv60',
      text: t.maxRv20ToRv60 === 1 ? 'RV20 ≤ RV60' : `RV20 ÷ RV60 ≤ ${t.maxRv20ToRv60.toFixed(2)}`,
    },
    { test: 'termStructure', text: `Term structure ≤ ${t.maxTermStructure.toFixed(2)}` },
    {
      test: 'tradeable',
      text: `Δ≈${Math.abs(o.settings.put.targetPutDelta).toFixed(2)} put's spread ≤ ${shownPct(t.maxPutSpreadPct)}% of its mid`,
    },
  ];
}

function putText(p: PutPick | null): string {
  if (!p) return 'No chain stored';
  if (!p.found) return p.reason;
  return `${p.expiry} (${p.dte} d) ${p.strike} put, Δ${p.delta.toFixed(2)}, ${p.bid.toFixed(2)} / ${p.ask.toFixed(2)}`;
}

function Liquidity({ row, limit }: { row: IvRvRow; limit: number }) {
  const p = row.put;
  const spread = p?.found ? `${p.spreadPct.toFixed(2)}%` : null;
  return (
    <span title={putText(p)}>
      {row.liquid ? 'Pass' : 'Fail'}
      {spread ? ` · ${spread}` : ''}
      {!row.liquid && spread ? ` (limit ${shownPct(limit)}%)` : ''}
      <span className="block text-xs text-ink-muted">{putText(p)}</span>
    </span>
  );
}

/**
 * Marks an IV30 that rests on a fallback: the ATM strike had no usable quote, so
 * the smile was read at the forward from neighbouring strikes (N651), or only one
 * side of 30 days had an ATM IV, so that expiry was used alone (N673).
 */
function FallbackMark({ basis }: { basis: 'primary' | 'fallback' | null | undefined }) {
  if (basis !== 'fallback') return null;
  return (
    <span
      className="ml-1 text-xs text-warn"
      title="Fallback: the at-the-money strike had no usable quote, so IV was read from neighbouring strikes, or only one expiry either side of 30 days had an ATM IV"
    >
      (fallback)
    </span>
  );
}

function RowsTable({
  label,
  rows,
  output,
  failing,
}: {
  label: string;
  rows: IvRvRow[];
  output: IvRvScreenOutput;
  failing?: boolean;
}) {
  const limit = output.settings.thresholds.maxPutSpreadPct;
  return (
    <Table label={label}>
      <thead>
        <tr>
          <Th>Symbol</Th>
          {failing && <Th>Fails</Th>}
          <Th numeric>IV30 (%)</Th>
          <Th numeric>IV percentile</Th>
          <Th numeric>IV/RV</Th>
          <Th numeric>RV20 (%)</Th>
          <Th numeric>RV60 (%)</Th>
          <Th numeric>Term structure</Th>
          <Th numeric>Skew 30d (vol pts)</Th>
          <Th>Liquidity</Th>
          <Th numeric>IV days (recorded / rebuilt)</Th>
          <Th>Data as of</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.symbol}>
            <Td>
              <Ticker symbol={r.symbol} />
            </Td>
            {failing && <Td>{r.failed.map((f) => IV_RV_TEST_LABELS[f]).join(', ')}</Td>}
            <TdNumeric>
              {pct(r.iv30)}
              <FallbackMark basis={r.ivBasis} />
            </TdNumeric>
            <TdNumeric>{num(r.ivPercentile, 1)}</TdNumeric>
            <TdNumeric>{num(r.ivRvRatio)}</TdNumeric>
            <TdNumeric>{pct(r.rv20)}</TdNumeric>
            <TdNumeric>{pct(r.rv60)}</TdNumeric>
            <TdNumeric>{num(r.termStructure, 3)}</TdNumeric>
            <TdNumeric>{r.skew30d == null ? '—' : (r.skew30d * 100).toFixed(2)}</TdNumeric>
            <Td sortValue={r.put?.found ? r.put.spreadPct : 1e9}>
              <Liquidity row={r} limit={limit} />
            </Td>
            <Td numeric sortValue={r.ivDays.recorded + r.ivDays.rebuilt}>
              {r.ivDays.recorded + r.ivDays.rebuilt} ({r.ivDays.recorded} / {r.ivDays.rebuilt})
            </Td>
            <Td>{output.scanDate}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

export function IvRvScreenView({
  output,
  madeAt,
  days,
}: {
  output: IvRvScreenOutput;
  madeAt: Date;
  /** The stored days, newest first, for the day links. */
  days: { scanDate: string; qualifiers: number; noReading: number }[];
}) {
  const s = output.settings;
  return (
    <div className="space-y-6" data-testid="iv-rv-screen">
      <Card>
        <div className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h1 className="section-title">IV/RV premium-selling screen</h1>
            <Link href="/research/screener" className="text-sm text-accent hover:underline">
              Back to the stock screener
            </Link>
          </div>
          <p className="max-w-prose text-sm text-prose">
            Options priced rich against an underlying that is actually calm, across the option
            universe, from the {output.scanDate} close. A research list for human review: it places
            no orders and creates no strategies. Stored {utc(madeAt)}.
          </p>
          <dl className="flex flex-wrap gap-x-8 gap-y-3" aria-label="Scan counts">
            {[
              ['Universe', output.universe],
              ['Ranked', output.ranked],
              ['Qualify', output.qualifierCount],
              ['Near misses', output.nearMisses.length],
              ['Unranked (short IV history)', output.unranked.length],
              ...(output.fallbackCount === undefined
                ? []
                : [['IV30 from a fallback', output.fallbackCount]]),
            ].map(([label, value]) => (
              <div key={label as string}>
                <dt className="text-xs text-ink-muted">{label}</dt>
                <dd className="text-lg font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
            <div data-testid="no-reading-count">
              <dt className="text-xs text-ink-muted">No IV reading today</dt>
              <dd className="text-lg font-semibold tabular-nums text-warn">
                {output.noReading.length}
              </dd>
            </div>
          </dl>
          {output.fallbackCount !== undefined && output.fallbackCount > 0 && (
            <p className="max-w-prose text-sm text-ink-muted">
              “(fallback)” after an IV30 means the at-the-money strike had no usable quote, so the
              IV was read at the forward from the nearest strikes either side, or that only the
              expiries on one side of 30 days had an ATM IV, so the one nearest 30 days was used
              alone instead of interpolating.
            </p>
          )}
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">Thresholds used</h2>
            <ul className="list-disc space-y-0.5 pl-5 text-sm text-prose">
              {thresholdLines(output).map((l) => (
                <li key={l.test}>
                  {IV_RV_TEST_LABELS[l.test]}: {l.text} — {output.passCounts[l.test]} of{' '}
                  {output.ranked} ranked pass
                </li>
              ))}
              <li>
                The put: expiry {s.put.minDte}–{s.put.maxDte} days out nearest {s.put.targetDte};
                delta {s.put.minPutDelta.toFixed(2)} to {s.put.maxPutDelta.toFixed(2)} nearest{' '}
                {s.put.targetPutDelta.toFixed(2)} (the app’s own delta), from the day’s stored
                chain.
              </li>
              <li>
                Ranked: at least {s.minIvHistoryDays} days of IV history. Top {s.top} qualifiers by
                IV/RV.
              </li>
            </ul>
            <p className="max-w-prose text-xs text-ink-muted">{output.rvDefinition}</p>
          </div>
          <div
            role="note"
            aria-label="Limitations"
            className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn"
          >
            <p className="font-medium">Limitations</p>
            <ul className="list-disc space-y-1 pl-5">
              {output.limitations.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
          {days.length > 1 && (
            <nav aria-label="Scan days" className="flex flex-wrap gap-2 text-sm">
              {days.map((d) => (
                <Link
                  key={d.scanDate}
                  href={`/research/screener/iv-rv?date=${d.scanDate}`}
                  aria-current={d.scanDate === output.scanDate ? 'page' : undefined}
                  className={
                    d.scanDate === output.scanDate ? 'font-semibold' : 'text-accent hover:underline'
                  }
                >
                  {d.scanDate} ({d.qualifiers} qualify, {d.noReading} no reading)
                </Link>
              ))}
            </nav>
          )}
        </div>
      </Card>

      <Section
        id="qualifiers"
        title={`Qualifiers (${output.qualifierCount}${output.qualifierCount > output.qualifiers.length ? `, top ${output.qualifiers.length} shown` : ''})`}
        note="Pass all six tests, highest IV/RV first. Check the earnings calendar by hand before acting."
      >
        {output.qualifiers.length === 0 ? (
          <p className="text-sm text-ink-muted">No symbol passes all six tests on this day.</p>
        ) : (
          <RowsTable label="Qualifiers" rows={output.qualifiers} output={output} />
        )}
      </Section>

      <Section
        id="no-reading"
        title={`No IV reading on ${output.scanDate} (${output.noReading.length})`}
        note="Universe symbols with no IV30 for the day, so no test could run. A standing count: it also watches the gap between stored chains and derived IV."
      >
        {output.noReading.length === 0 ? (
          <p className="text-sm text-ink-muted">Every universe symbol has an IV30 reading.</p>
        ) : (
          <Table label="No IV reading">
            <thead>
              <tr>
                <Th>Symbol</Th>
                <Th>Why</Th>
                <Th numeric>IV days (recorded / rebuilt)</Th>
              </tr>
            </thead>
            <tbody>
              {output.noReading.map((r) => (
                <tr key={r.symbol}>
                  <Td>
                    <Ticker symbol={r.symbol} />
                  </Td>
                  <Td>{r.reason}</Td>
                  <Td numeric sortValue={r.ivDays.recorded + r.ivDays.rebuilt}>
                    {r.ivDays.recorded + r.ivDays.rebuilt} ({r.ivDays.recorded} / {r.ivDays.rebuilt}
                    )
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section
        id="near-misses"
        title={`Near misses (${output.nearMisses.length})`}
        note="Fail exactly one test, named in Fails."
      >
        {output.nearMisses.length === 0 ? (
          <p className="text-sm text-ink-muted">No symbol fails exactly one test.</p>
        ) : (
          <RowsTable label="Near misses" rows={output.nearMisses} output={output} failing />
        )}
      </Section>

      <Section
        id="unranked"
        title={`Unranked — IV history too short (${output.unranked.length})`}
        note={`Fewer than ${s.minIvHistoryDays} days of IV30 history, so no IV percentile yet. Listed, not dropped.`}
      >
        {output.unranked.length === 0 ? (
          <p className="text-sm text-ink-muted">None.</p>
        ) : (
          <Table label="Unranked">
            <thead>
              <tr>
                <Th>Symbol</Th>
                <Th numeric>IV days (recorded / rebuilt)</Th>
                <Th numeric>IV30 (%)</Th>
              </tr>
            </thead>
            <tbody>
              {output.unranked.map((r) => (
                <tr key={r.symbol}>
                  <Td>
                    <Ticker symbol={r.symbol} />
                  </Td>
                  <Td numeric sortValue={r.ivDays.recorded + r.ivDays.rebuilt}>
                    {r.ivDays.recorded + r.ivDays.rebuilt} ({r.ivDays.recorded} / {r.ivDays.rebuilt}
                    )
                  </Td>
                  <TdNumeric>
                    {pct(r.iv30)}
                    <FallbackMark basis={r.ivBasis} />
                  </TdNumeric>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>
    </div>
  );
}
