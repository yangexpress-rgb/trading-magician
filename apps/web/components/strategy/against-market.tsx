'use client';

import {
  MARKET_CLEAR_T,
  marketInWords,
  tunedCaution,
  type MarketAgainst,
  type MarketComparison,
  type MarketEdge,
  type MarketFigures,
  type MarketPart,
} from '@tm/backtest';
import type { BacktestRunDto } from '@tm/contracts';
import { LEVERAGED_ETFS, nyDate } from '@tm/domain';
import { Alert, Table, Td, Th } from '@tm/ui';
import { useId } from 'react';
import { Signed } from '@/components/signed';
import { formatDay, formatPct } from '@/lib/backtest-text';

/**
 * "Against the market" on a back test (N883, ADR 0224): its trades beside SPY over the same days,
 * before and after the version was saved, and the whole window beside SPY bought and held.
 */

const PART_TITLES: Record<MarketPart['key'], string> = {
  all: 'All trades',
  long: 'Bought',
  inverse: 'Inverse ETFs',
  short: 'Sold short',
};

/** A comparison is made within seconds of the run; one still missing later is not coming. */
export const COMPARED_WITHIN_MS = 10 * 60_000;

export const waitsForMarket = (
  run: Pick<BacktestRunDto, 'status' | 'vsMarket' | 'finishedAt'>,
  now = Date.now(),
): boolean =>
  run.status === 'completed' &&
  run.vsMarket === null &&
  run.finishedAt !== null &&
  now - Date.parse(run.finishedAt) < COMPARED_WITHIN_MS;

export function AgainstMarket({ run }: { run: BacktestRunDto }) {
  const id = useId();
  const c = run.vsMarket;
  return (
    <section aria-labelledby={id} className="space-y-4" data-testid="bt-against-market">
      <h3 id={id} className="text-base font-semibold">
        Against the market
      </h3>
      {c === null ? (
        <p className="text-sm text-ink-muted">
          {waitsForMarket(run)
            ? 'Being worked out. It shows here in a few seconds.'
            : 'Not computed for this run. Run the back test again to see it.'}
        </p>
      ) : 'unavailable' in c ? (
        <p className="text-sm text-ink-muted">Not computed: {c.unavailable}.</p>
      ) : (
        <Comparison c={c} />
      )}
    </section>
  );
}

function Comparison({ c }: { c: MarketComparison }) {
  const caution = tunedCaution(c);
  const lead = c.perTrade?.[0];
  const only = c.timingOnly[0];
  return (
    <>
      {caution && <Alert tone="warn">{caution}</Alert>}
      {lead ? (
        <>
          <p className="text-sm">
            {marketInWords(lead.all, lead.all.against[0]?.benchmark === only)}
          </p>
          {c.perTrade?.map((p) => (
            <PartTable key={p.key} part={p} c={c} titled={(c.perTrade?.length ?? 0) > 1} />
          ))}
          <Notes c={c} />
          {c.edge && <EdgeSheet edge={c.edge} />}
        </>
      ) : (
        <p className="text-sm text-ink-muted">
          {c.noPerTrade === 'options'
            ? 'Options strategies are compared over the whole window only.'
            : 'No trade was closed, so there is nothing to compare trade by trade.'}
        </p>
      )}
      <WindowTable c={c} />
    </>
  );
}

/** Year by year, the five best trades, return per point of drawdown, 2016–2021 (N982). */
function EdgeSheet({ edge }: { edge: MarketEdge }) {
  const pct = (x: number) => <Signed value={x}>{formatPct(String(x), true)}</Signed>;
  const points = (x: number) => (
    <Signed value={x}>
      {x > 0 ? '+' : x < 0 ? '−' : ''}
      {Math.abs(x).toFixed(2)} points
    </Signed>
  );
  const early = edge.early;
  const earlySpy = early?.against.find((a) => a.benchmark === 'SPY');
  return (
    <div className="space-y-3" data-testid="bt-edge-sheet">
      <h4 className="text-sm font-semibold">The edge, year by year</h4>
      <Table label="By the year a trade was entered" sortable={false}>
        <thead>
          <tr>
            <Th>Entered in</Th>
            <Th numeric>Trades</Th>
            <Th numeric>Average trade</Th>
            <Th numeric>Trades less SPY</Th>
          </tr>
        </thead>
        <tbody>
          {edge.years.map((y) => (
            <tr key={y.year}>
              <Td>{y.year}</Td>
              <Td numeric>{y.trades}</Td>
              <Td numeric>{pct(y.averageReturnPct)}</Td>
              <Td numeric>{pct(y.differencePct)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li data-testid="bt-edge-best-five">
          The five best trades add {points(edge.bestFivePct)} of the trades’{' '}
          {points(edge.allTradesPct)}
          {edge.bestFiveSharePct !== null
            ? `, ${edge.bestFiveSharePct.toLocaleString('en-US', { maximumFractionDigits: 1 })}% of the total.`
            : '; the trades lose overall, so there is no share to give.'}
        </li>
        <li data-testid="bt-edge-per-drawdown">
          Return per point of drawdown:{' '}
          {edge.returnPerDrawdown === null ? '— (no fall)' : edge.returnPerDrawdown.toFixed(2)}
          {edge.spyReturnPerDrawdown !== null &&
            `; SPY bought and held, ${edge.spyReturnPerDrawdown.toFixed(2)}`}
          .
        </li>
        <li data-testid="bt-edge-early">
          Entered 2016–2021, not confirmed as unseen when the rules were made:{' '}
          {early ? (
            <>
              {early.trades} {early.trades === 1 ? 'trade' : 'trades'}, average{' '}
              {pct(early.averageReturnPct)}
              {earlySpy && (
                <>
                  , less SPY {pct(earlySpy.differencePct)}
                  {earlySpy.differenceT !== null && `, t ${earlySpy.differenceT.toFixed(1)}`}
                </>
              )}
              {early.tooFew && ' (too few trades for a t value)'}.
            </>
          ) : (
            'no trades.'
          )}
        </li>
      </ul>
    </div>
  );
}

/** A benchmark's name; `own` is the fund the trades held. */
function benchmarkName(benchmark: string, c: MarketComparison): string {
  if (benchmark !== 'own') return benchmark;
  return c.timingOnly[0] ?? (c.leveraged.length === 1 ? (c.leveraged[0] ?? '') : 'the same ETF');
}

function PartTable({
  part,
  c,
  titled,
}: {
  part: MarketPart;
  c: MarketComparison;
  titled: boolean;
}) {
  const saved = formatDay(nyDate(c.versionAt));
  const columns: { label: string; detail?: string; f: MarketFigures | null }[] = [
    { label: 'All', f: part.all },
    { label: `Entered before ${saved}`, detail: 'the rules may be tuned on these', f: part.before },
    { label: `Entered after ${saved}`, detail: 'out of sample', f: part.after },
  ];
  const cell = (f: MarketFigures | null, benchmark: string, pick: (a: MarketAgainst) => Figure) => {
    const a = f?.against.find((x) => x.benchmark === benchmark);
    if (!f || !a) return '—';
    const { pct, t } = pick(a);
    return (
      <>
        <Signed value={pct}>{formatPct(String(pct), true)}</Signed>
        {t !== undefined && <TValue t={t} f={f} />}
      </>
    );
  };
  return (
    <Table
      label={titled ? `${PART_TITLES[part.key]}, average per trade` : 'Average per trade'}
      sortable={false}
    >
      <thead>
        <tr>
          <Th>{titled ? PART_TITLES[part.key] : 'Per trade'}</Th>
          {columns.map((col) => (
            <Th key={col.label} numeric>
              {col.label}
              {col.detail && (
                <span className="block text-xs font-normal text-ink-muted">{col.detail}</span>
              )}
            </Th>
          ))}
        </tr>
      </thead>
      <tbody>
        <tr>
          <Td>Trades</Td>
          {columns.map((col) => (
            <Td key={col.label} numeric>
              {col.f?.trades ?? 0}
              {(col.f === null || col.f.tooFew) && (
                <span className="block text-xs text-ink-muted">too few trades</span>
              )}
            </Td>
          ))}
        </tr>
        <tr>
          <Td>Average trade</Td>
          {columns.map((col) => (
            <Td key={col.label} numeric>
              {col.f ? (
                <Signed value={col.f.averageReturnPct}>
                  {formatPct(String(col.f.averageReturnPct), true)}
                </Signed>
              ) : (
                '—'
              )}
            </Td>
          ))}
        </tr>
        {part.all.against.flatMap(({ benchmark }) => {
          const name = benchmarkName(benchmark, c);
          // Against itself only the costs remain, so that symbol counts for timing only.
          const timingOnly = benchmark === c.timingOnly[0] || name === c.timingOnly[0];
          const withLeverage = benchmark !== 'own' && part.all.against[0]?.benchmark === 'own';
          const rows: { label: string; pick: (a: MarketAgainst) => Figure }[] = [
            ...(timingOnly
              ? []
              : [
                  {
                    label: `Holding ${name}, same days`,
                    pick: (a: MarketAgainst) => ({ pct: a.sameDaysPct }),
                  },
                  {
                    label: `Trades less ${name}${withLeverage ? ', including leverage' : ''}`,
                    pick: (a: MarketAgainst) => ({ pct: a.differencePct, t: a.differenceT }),
                  },
                ]),
            {
              label: `Timing on ${name}`,
              pick: (a: MarketAgainst) => ({ pct: a.timingPct, t: a.timingT }),
            },
          ];
          return rows.map((r) => (
            <tr key={r.label}>
              <Td>{r.label}</Td>
              {columns.map((col) => (
                <Td key={col.label} numeric>
                  {cell(col.f, benchmark, r.pick)}
                </Td>
              ))}
            </tr>
          ));
        })}
      </tbody>
    </Table>
  );
}

interface Figure {
  pct: number;
  /** Undefined for a figure that has no t value; null when it could not be worked out. */
  t?: number | null;
}

function TValue({ t, f }: { t: number | null; f: MarketFigures }) {
  if (t === null)
    return f.tooFew ? null : <span className="block text-xs text-ink-muted">no t value</span>;
  return (
    <span className="block text-xs text-ink-muted">
      t {t < 0 ? '−' : ''}
      {Math.abs(t).toFixed(1)}
      {Math.abs(t) >= MARKET_CLEAR_T ? ', clear' : ''}
    </span>
  );
}

function Notes({ c }: { c: MarketComparison }) {
  const funds = c.leveraged.map((s) => {
    const by = LEVERAGED_ETFS[s];
    return by === null || by === undefined
      ? `${s} (volatility)`
      : `${s} (${by < 0 ? '−' : ''}${Math.abs(by)}×)`;
  });
  return (
    <ul className="list-disc space-y-1 pl-5 text-xs text-ink-muted">
      <li>
        Timing is the benchmark over the trades’ own days less its average over every stretch of the
        same length in the window: whether the signals pick good moments.
      </li>
      <li>
        t counts the trades entered in one month as one draw; from 2 up or −2 down a difference is
        called clear. Under 20 trades or 6 months there are too few trades for a t value.
      </li>
      {funds.length > 0 && (
        <li>
          {funds.join(', ')} {funds.length === 1 ? 'moves' : 'move'} by a multiple of an index, so
          holding the same ETF over the same days comes first; the gap to SPY or QQQ holds that
          leverage too.
        </li>
      )}
      {c.perTrade?.some((p) => p.key === 'short') && (
        <li>For a short sale the benchmark counts as sold short over the same days.</li>
      )}
      {c.leftOut > 0 && (
        <li>
          {c.leftOut} closed {c.leftOut === 1 ? 'trade is' : 'trades are'} left out: SPY has no
          price for the days.
        </li>
      )}
    </ul>
  );
}

function WindowTable({ c }: { c: MarketComparison }) {
  const w = c.window;
  const rows = [
    { label: 'This strategy', ...w.strategy },
    { label: 'SPY, bought and held', ...w.spy },
    {
      label: `SPY at this strategy’s average exposure (${formatPct(String(w.spyAtExposure.exposurePct))})`,
      ...w.spyAtExposure,
    },
    // N995: QQQ held the same way, on comparisons made since it.
    ...(w.qqq ? [{ label: 'QQQ, bought and held', ...w.qqq }] : []),
  ];
  return (
    <Table label="Over the whole window" sortable={false}>
      <thead>
        <tr>
          <Th>
            {formatDay(w.from)} to {formatDay(w.to)}
          </Th>
          <Th numeric>Net return</Th>
          <Th numeric>Max drawdown</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.label}>
            <Td>{r.label}</Td>
            <Td numeric>
              <Signed value={r.netReturnPct}>{formatPct(String(r.netReturnPct), true)}</Signed>
            </Td>
            <Td numeric>{formatPct(String(r.maxDrawdownPct))}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
