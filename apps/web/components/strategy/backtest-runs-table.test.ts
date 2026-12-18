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
): BacktestRunSummaryDto {
  return {
    id,
    strategyId: 's1',
    versionId: 'v1',
    versionNo: 1,
    definitionHash: 'h',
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
});
