import type { OrderRowDto, PositionDto } from '@tm/contracts';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { orderColumns } from './orders-columns';
import { positionColumns } from './position-columns';

/** Execution › Orders: the S number opens the strategy's execution page (N674). */

const columns = orderColumns({
  when: () => '',
  timeZone: 'America/New_York',
  onOpen: () => {},
  onCycle: () => {},
});
const numberCell = (o: Partial<OrderRowDto>) => {
  const c = columns.find((x) => x.id === 'number');
  if (!c) throw new Error('no Number column');
  return renderToStaticMarkup(<>{c.cell(o as OrderRowDto) as ReactNode}</>);
};

describe('Orders Number link (N674)', () => {
  it('opens the execution page from the S number, Strategy Lab from a bare name', () => {
    const base = { strategyId: 'strat-1', strategyName: 'Paper buyer', cycleSeq: 1 };
    expect(numberCell({ ...base, strategyNumber: 'S00039-SD' })).toContain(
      'href="/execution/strategy/strat-1"',
    );
    expect(numberCell({ ...base, strategyNumber: null })).toContain('href="/strategy-lab/strat-1"');
  });
});

describe('Positions Number link (N674)', () => {
  it('opens the execution page from the S number', () => {
    const c = positionColumns({ when: () => '', onClose: () => {} }).find((x) => x.id === 'number');
    if (!c) throw new Error('no Number column');
    const p = { strategyId: 'strat-1', strategyNumber: 'S00039-SD', strategyName: 'Paper buyer' };
    const html = renderToStaticMarkup(<>{c.cell(p as PositionDto) as ReactNode}</>);
    expect(html).toContain('href="/execution/strategy/strat-1"');
  });
});
