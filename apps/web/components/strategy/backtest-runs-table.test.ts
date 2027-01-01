import { DEFAULT_BACKTEST_INPUTS, type BacktestMetrics } from '@tm/backtest';
import type { BacktestRunSummaryDto } from '@tm/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The history keeps saved layouts (N598); a static render has no address.
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { RunHistory, type BacktestsState } from './backtest';

function run(
  id: string,
  netReturnPct: string | null,
  dataEra: BacktestRunSummaryDto['dataEra'] = 'sip',
  outcome: BacktestRunSummaryDto['outcome'] = null,
  supersededBy: BacktestRunSummaryDto['supersededBy'] = null,
): BacktestRunSummaryDto {
  return {
    id,
    strategyId: 's1',
    versionId: 'v1',
    versionNo: 1,
    definitionHash: 'h',
    massTest: null,
    status: netReturnPct === null ? 'failed' : 'completed',
    inputs: { ...DEFAULT_BACKTEST_INPUTS, from: '2025-01-02', to: '2025-12-31' },
    dataSource: 'test',
    engineVersion: null,
    dataVersions: [],
    metrics: netReturnPct === null ? null : ({ netReturnPct } as unknown as BacktestMetrics),
    error: null,
    cancelRequested: false,
    createdAt: '2026-11-08T15:00:00Z',
    startedAt: null,
    finishedAt: null,
    dataEra,
    outcome,
    supersededBy,
    dataVersionCount: 0,
    queuePosition: null,
    progress: null,
    ranOn: null,
    ranCommit: null,
    runnerCommit: null,
    claimedUnder: null,
    storeVersion: null,
    dataThrough: null,
    waitingFor: null,
    runNote: null,
    vsMarket: null,
    storeFetched: null,
    failure: null,
    provenance: {
      key: 'alpaca-sip',
      vendor: 'Alpaca',
      feed: 'SIP (all US exchanges)',
      adjustment: 'split and dividend adjusted',
      from: '2025-01-02',
      to: '2025-12-31',
      label:
        'Alpaca · SIP (all US exchanges) · split and dividend adjusted · 2025-01-02 to 2025-12-31',
    },
  };
}

function render(runs: BacktestRunSummaryDto[]): string {
  const state = {
    runs,
    loadError: null,
    selected: null,
    active: undefined,
    select: () => {},
    start: async () => {},
    cancel: async () => {},
    startMassTest: async () => {},
    cancelMassTest: async () => {},
  } satisfies BacktestsState;
  return renderToStaticMarkup(createElement(RunHistory, { state }));
}

describe('back test runs table (content and interface, N128)', () => {
  it('sets Net return right-aligned with tabular figures, its unit on the value (N284), green when up (N289)', () => {
    const html = render([run('r1', '24.93')]);
    expect(html).toMatch(
      /<th scope="col" data-col="netReturn"[^>]*class="[^"]*text-right[^"]*">(?:(?!<\/th>).)*<button[^>]*>(<span[^>]*><\/span>)?Net return/,
    );
    const cell = html.match(
      /<td data-col="netReturn" class="([^"]*)"><span class="whitespace-nowrap text-ok">\+24\.93%<\/span><\/td>/,
    );
    expect(cell, html).not.toBeNull();
    expect(cell![1]!.split(' ')).toEqual(expect.arrayContaining(['text-right', 'text-content']));
  });

  it('keeps text columns left-aligned content and shows a missing return as a dash', () => {
    const html = render([run('r2', null)]);
    expect(html).toMatch(
      /<th scope="col" data-col="run"[^>]*class="[^"]*text-left[^"]*">(?:(?!<\/th>).)*<button[^>]*>Run/,
    );
    const dash = html.match(/<td data-col="netReturn" class="([^"]*)">—<\/td>/);
    expect(dash, html).not.toBeNull();
    expect(dash![1]!.split(' ')).toEqual(expect.arrayContaining(['text-right', 'text-content']));
    // The Run column: content, not right-aligned.
    const first = html.match(/<tbody><tr[^>]*><td data-col="run" class="([^"]*)">/);
    expect(first![1]!.split(' ')).toContain('text-content');
    expect(first![1]!.split(' ')).not.toContain('text-right');
  });

  it('marks a run from before the SIP switch "IEX-era data" (N634), and only that run', () => {
    const html = render([run('old', '5.00', 'iex'), run('new', '6.00', 'sip')]);
    expect(html.match(/IEX-era data<\/span>/g)?.length, html).toBe(1);
    expect(html).toContain('title="Run before the switch to consolidated (SIP) stock data');
  });

  it('shows "0 trades — orders rejected for buying power" instead of 0% (N766)', () => {
    const html = render([
      run('refused', '0', 'sip', {
        outcome: 'orders_rejected',
        flags: ['no_trades', 'orders_rejected'],
        rejected: [{ code: 'buying_power', count: 1 }],
        reason: '0 trades — orders rejected for buying power',
      }),
      run('fine', '3.10', 'sip', { outcome: 'traded', flags: [], rejected: [], reason: null }),
    ]);
    expect(html).toContain('0 trades — orders rejected for buying power');
    expect(html).not.toMatch(/>0%</);
    expect(html.match(/data-outcome=/g)?.length, html).toBe(1);
    expect(html).toMatch(/\+3\.10?%/);
  });

  it('marks the runs a later one replaces "Superseded", with when it ran (N802)', () => {
    const later = { id: 'new', createdAt: '2026-12-22T11:29:00Z' };
    const html = render([run('new', '68.91'), run('old', '93.55', 'sip', null, later)]);
    expect(html.match(/data-testid="bt-superseded"/g)?.length, html).toBe(1);
    expect(html).toMatch(/Superseded<\/span>.*Run again Dec 2[12], 2026/);
    // Its own figure stays: a stored run is never rewritten.
    expect(html).toContain('+93.55%');
  });
});
