'use client';

import {
  ApiError,
  type InstrumentOptionDto,
  type StockScreenDataDto,
  type StockScreenDto,
} from '@tm/contracts';
import { fromScreenTuple, type ScreenRow } from '@tm/domain';
import { Alert, Badge, Button } from '@tm/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { PRICE_BLOCKS, showFigure, type ShownFigure } from '@/lib/prices-layout';
import { ResearchSection } from './research-section';

const POLL_MS = 1000;
const GIVE_UP_MS = 90_000;

/**
 * Price charts › Prices (N464): every Stock screener column for each stock or
 * ETF on the chart (the charted one and any compared), worked out by the same
 * screen the screener runs, asked for just these symbols. Each asset is shown
 * as blocks of figure tiles grouped by meaning (prices-layout.ts). It loads when the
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
          The Stock screener’s figures; day counts are trading days. Hover a figure for how it is
          worked out.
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
      {rows === null
        ? loading && <p className="text-sm text-ink-muted">Loading prices…</p>
        : instruments.map((i) => (
            <AssetFigures key={i.symbol} instrument={i} row={rows.get(i.symbol)} />
          ))}
    </ResearchSection>
  );
}

function FigureValue({ figure }: { figure: ShownFigure }) {
  return (
    <>
      {figure.parts.map((p, k) => (
        <span key={k}>
          {k > 0 && <span className="text-ink-muted"> / </span>}
          {p.signed && p.value !== null ? (
            <Signed value={p.value}>{p.text}</Signed>
          ) : (
            <span className={p.value === null ? 'text-ink-muted' : undefined}>{p.text}</span>
          )}
        </span>
      ))}
    </>
  );
}

/** Tile columns per block, written out so Tailwind keeps the classes. */
const TILE_COLUMNS: Record<string, string> = {
  Today: 'grid-cols-2 sm:grid-cols-4',
  'Price changes': 'grid-cols-2 sm:grid-cols-5',
  'Highs and lows': 'grid-cols-2 sm:grid-cols-4',
  Company: 'grid-cols-2 sm:grid-cols-4',
  Options: 'grid-cols-2 sm:grid-cols-3',
};

interface ShownBlock {
  title: string;
  figures: ShownFigure[];
}

/** A block of figure tiles, like Performance's headline strip. */
function Block({ symbol, block }: { symbol: string; block: ShownBlock }) {
  return (
    <section aria-label={`${symbol} ${block.title}`} className="space-y-1">
      <h4 className="text-xs font-semibold tracking-wide text-ink-muted uppercase">
        {block.title}
      </h4>
      <dl
        className={`grid gap-px overflow-hidden rounded-md border border-line bg-line ${TILE_COLUMNS[block.title] ?? 'grid-cols-2 sm:grid-cols-4'}`}
      >
        {block.figures.map((f) => (
          <div key={f.label} className="bg-surface px-3 py-2" title={f.hint}>
            <dt className="text-xs text-ink-muted">{f.label}</dt>
            <dd className="text-lg text-content-strong">
              <FigureValue figure={f} />
            </dd>
            {f.detail && <dd className="text-xs text-ink-muted">{f.detail}</dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * One asset's figures: today's trading on the left, price changes and the
 * highs and lows on the right, company and options below; a block with no
 * figures (no options recording, an ETF's company figures) is left out.
 */
function AssetFigures({
  instrument,
  row,
}: {
  instrument: InstrumentOptionDto;
  row: ScreenRow | undefined;
}) {
  const blocks = PRICE_BLOCKS.map((b) => ({
    title: b.title,
    place: b.place,
    figures: b.figures.map((f) => showFigure(f, row)),
  }));
  const known = (b: ShownBlock) => b.figures.some((f) => f.known);
  const at = (place: string) => blocks.filter((b) => b.place === place && known(b));
  const empty = blocks.filter((b) => !known(b)).map((b) => b.title);
  const below = at('below');
  return (
    <section aria-label={`${instrument.symbol} prices`} className="space-y-3 tabular-nums">
      <h3 className="text-sm font-semibold">
        {instrument.symbol}{' '}
        <span className="font-normal text-ink-muted">{instrument.displayName}</span>
      </h3>
      {!row ? (
        <p className="text-sm text-ink-muted">No figures for {instrument.symbol} from the feed.</p>
      ) : (
        <>
          <div className="grid gap-4 xl:grid-cols-2">
            {at('left').map((b) => (
              <Block key={b.title} symbol={instrument.symbol} block={b} />
            ))}
            <div className="space-y-4">
              {at('right').map((b) => (
                <Block key={b.title} symbol={instrument.symbol} block={b} />
              ))}
            </div>
          </div>
          {below.length > 0 && (
            <div className={`grid gap-4 ${below.length > 1 ? 'xl:grid-cols-2' : ''}`}>
              {below.map((b) => (
                <Block key={b.title} symbol={instrument.symbol} block={b} />
              ))}
            </div>
          )}
          {empty.length > 0 && (
            <p className="text-xs text-ink-muted">No {empty.join(' or ').toLowerCase()} figures.</p>
          )}
        </>
      )}
    </section>
  );
}
