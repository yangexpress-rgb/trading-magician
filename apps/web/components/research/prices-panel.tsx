'use client';

import {
  ApiError,
  type InstrumentOptionDto,
  type StockScreenDataDto,
  type StockScreenDto,
} from '@tm/contracts';
import { fromScreenTuple, type ScreenRow } from '@tm/domain';
import { Alert, Badge, Button, Table, Td, Th } from '@tm/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatCell, isSigned, NUMBER_COLUMNS, type NumberColumnSpec } from '@/lib/screener';
import { ResearchSection } from './research-section';

const POLL_MS = 1000;
const GIVE_UP_MS = 90_000;

/** The screener's columns in four groups, each in the screener's own order. */
const GROUPS: { title: string; columns: NumberColumnSpec[] }[] = [
  {
    title: 'Today and recent sessions',
    columns: NUMBER_COLUMNS.filter((c) => !c.range && !c.company && !c.options),
  },
  { title: 'Longer term', columns: NUMBER_COLUMNS.filter((c) => c.range) },
  { title: 'Company', columns: NUMBER_COLUMNS.filter((c) => c.company) },
  { title: 'Options', columns: NUMBER_COLUMNS.filter((c) => c.options) },
];

/**
 * Price charts › Prices (N464): every Stock screener column for each stock or
 * ETF on the chart (the charted one and any compared), worked out by the same
 * screen the screener runs, asked for just these symbols. It loads when the
 * section is opened, and again when the symbols change or on Refresh.
 */
export function PricesPanel({ instruments }: { instruments: readonly InstrumentOptionDto[] }) {
  const symbols = instruments.map((i) => i.symbol);
  const key = symbols.join(',');
  const [open, setOpen] = useState(false);
  const [screen, setScreen] = useState<StockScreenDto | StockScreenDataDto | null>(null);
  const [rows, setRows] = useState<Map<string, ScreenRow> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = useCallback(async (list: string[], fresh: boolean) => {
    clearTimeout(timer.current);
    const mine = ++request.current;
    setLoading(true);
    setError(null);
    const fail = (message: string) => {
      if (mine !== request.current) return;
      setError(message);
      setLoading(false);
    };
    try {
      const started = await apiClient.research.screen({ symbols: list, fresh });
      const deadline = Date.now() + GIVE_UP_MS;
      const settle = async (current: StockScreenDto) => {
        if (mine !== request.current) return;
        if (current.status === 'failed') {
          setScreen(current);
          fail(current.message ?? 'The prices could not be worked out.');
          return;
        }
        if (current.status === 'ready') {
          const data = await apiClient.research.getScreenRows(current.id);
          if (mine !== request.current) return;
          const bySymbol = new Map<string, ScreenRow>();
          for (const t of data.rows ?? []) {
            const row = fromScreenTuple(t);
            bySymbol.set(row.symbol, row);
          }
          setRows(bySymbol);
          setScreen(data);
          setLoading(false);
          return;
        }
        if (Date.now() > deadline) {
          fail('The prices are taking longer than expected. Try Refresh in a minute.');
          return;
        }
        timer.current = setTimeout(() => {
          apiClient.research
            .getScreen(current.id)
            .then(settle, () => fail('Could not check on the prices. Try Refresh.'));
        }, POLL_MS);
      };
      await settle(started);
    } catch (err) {
      fail(err instanceof ApiError ? err.message : 'Could not load the prices.');
    }
  }, []);

  useEffect(() => {
    if (!open || !key) return;
    void load(key.split(','), false);
  }, [open, key, load]);
  useEffect(() => () => clearTimeout(timer.current), []);

  if (symbols.length === 0) return null;
  return (
    <ResearchSection
      id="prices"
      title="Prices"
      onOpenChange={setOpen}
      extra={
        screen?.status === 'ready' && screen.sessionDate ? (
          <span className="text-sm text-ink-muted">
            Session <span className="text-content">{screen.sessionDate}</span>
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
        {screen?.source && <Badge>{`Figures from ${screen.source}`}</Badge>}
        <span>
          The Stock screener’s figures. Day counts are trading days; 50-day, 200-day and 52-week
          figures come from the stored daily prices, kept for registered stocks and ETFs.
        </span>
        <Button size="sm" onClick={() => void load(symbols, true)} disabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </Button>
      </div>
      {error && <Alert>{error}</Alert>}
      {screen && 'warnings' in screen && screen.warnings.length > 0 && (
        <ul className="text-xs text-ink-muted">
          {screen.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {rows === null ? (
        loading && <p className="text-sm text-ink-muted">Loading prices…</p>
      ) : (
        <div className="overflow-x-auto">
          <Table label="Price charts prices" sortable={false}>
            <thead>
              <tr>
                <Th sortable={false}>Figure</Th>
                {symbols.map((s) => (
                  <Th key={s} numeric sortable={false}>
                    {s}
                  </Th>
                ))}
              </tr>
            </thead>
            {GROUPS.map((g) => (
              <tbody key={g.title} className="tabular-nums">
                <tr>
                  <th
                    scope="rowgroup"
                    colSpan={symbols.length + 1}
                    className="px-3 pt-4 pb-1 text-left text-xs font-semibold text-ink-muted"
                  >
                    {g.title}
                  </th>
                </tr>
                {g.columns.map((c) => (
                  <tr key={c.key}>
                    <Td>
                      <span title={c.hint}>{c.label}</span>
                    </Td>
                    {symbols.map((s) => {
                      const v = rows.get(s)?.[c.key] ?? null;
                      const text = formatCell(v, c.format);
                      return (
                        <Td key={s} numeric className="text-content">
                          {isSigned(c.key) && v !== null ? (
                            <Signed value={v}>{text}</Signed>
                          ) : (
                            <span className={v === null ? 'text-ink-muted' : undefined}>
                              {text}
                            </span>
                          )}
                        </Td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            ))}
          </Table>
        </div>
      )}
    </ResearchSection>
  );
}
