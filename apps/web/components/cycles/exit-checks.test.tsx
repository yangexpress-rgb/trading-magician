import type { CycleExitChecksDto } from '@tm/contracts';
import { CONTEXT_INSTRUMENT_ID } from '@tm/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/list/layout-actions', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { ExitChecksView } from './cycle-records';

/** The cycle record's Exit checks list (N657). */

const COIN = '00000000-0000-4000-8000-0000000000c0';
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') : '—');

const pos = (id: string, field: 'gain_pct' | 'days_held') => ({
  kind: 'position' as const,
  id,
  field,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  interval: '1d' as const,
  adjustment: 'split_and_dividend' as const,
  session: 'regular' as const,
});
const gte = (id: string, left: ReturnType<typeof pos>, value: string) => ({
  kind: 'comparison' as const,
  id,
  operator: 'gte' as const,
  left,
  right: { kind: 'constant' as const, id: `${id}-k`, value },
});

function data(checks: CycleExitChecksDto['checks'], more = false): CycleExitChecksDto {
  return {
    cycleId: 'c1',
    condition: {
      kind: 'group',
      id: 'x',
      op: 'or',
      negate: false,
      children: [gte('g', pos('gain', 'gain_pct'), '8'), gte('d', pos('days', 'days_held'), '15')],
    },
    contextInstrumentId: COIN,
    symbols: { [COIN]: 'COIN' },
    checks,
    more,
  };
}

const check = (day: string, gain: string, result: string, fired: boolean) => ({
  id: day,
  dataTime: `${day}T21:00:00.000Z`,
  evaluatedAt: `${day}T21:05:04.000Z`,
  result,
  fired,
  values: { gain, days: '1' },
});

const render = (d: CycleExitChecksDto | null, all = false, error: string | null = null) =>
  text(
    renderToStaticMarkup(
      <ExitChecksView data={d} error={error} all={all} onShowAll={() => {}} when={when} />,
    ),
  );

describe('Exit checks on the cycle record (N657)', () => {
  it("names the pick's symbol and shows each reading with yes or no", () => {
    const out = render(
      data([
        check('2026-12-08', '8.0060422960725075529', 'true', true),
        check('2026-12-07', '7.8746880336266911861', 'false', false),
      ]),
    );
    expect(out).toContain('Exit checks');
    expect(out).toContain('COIN position gain % ≥ 8 · read 8.01 · yes');
    expect(out).toContain('COIN position gain % ≥ 8 · read 7.87 · no');
    expect(out).toContain('Exit placed');
    expect(out).toContain('Not due');
    expect(out).not.toContain('this instrument');
    expect(out.indexOf('8.01')).toBeLessThan(out.indexOf('7.87'));
  });

  it('labels a held check that did not fire and a check with data missing', () => {
    const out = render(
      data([check('2026-12-08', '9', 'true', false), check('2026-12-07', '', 'unknown', false)]),
    );
    expect(out).toContain('Held, not placed');
    expect(out).toContain('Unknown: data missing');
  });

  it('shows ten checks, then offers the rest', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      check(`2026-11-${String(10 + i).padStart(2, '0')}`, '1', 'false', false),
    );
    expect(render(data(many))).toContain('Show all 12 checks');
    expect(render(data(many), true)).not.toContain('Show all');
    expect(render(data(many.slice(0, 3)))).not.toContain('Only the newest');
    expect(render(data(many.slice(0, 3), true))).toContain('Only the newest 3 checks');
  });

  it('says when nothing is stored yet, and hides for a run without Exit when', () => {
    expect(render(data([]))).toContain('No exit checks are stored for this cycle yet.');
    expect(render({ ...data([]), condition: null })).toBe('');
    expect(render(null)).toContain('Loading exit checks');
  });
  it('lists an options block’s checks with the prices each read (N668)', () => {
    const out = render({
      ...data([
        {
          id: 'o1',
          dataTime: '2026-12-09T14:30:42.000Z',
          evaluatedAt: '2026-12-09T14:30:42.000Z',
          result: 'false',
          fired: false,
          values: {
            kind: 'option_exit',
            'line:2':
              'EEM 58 put (short): bid 1.80 · ask 2.08 · mid 1.940 · spread 14.4% · 1 s old',
            'line:1':
              'Block 1 (Sell put spread) profit target 50%: credit $0.71 · cost to close at the touch $0.73 · -2.8% captured (at the mids $0.27)',
          },
        },
      ]),
      condition: null,
    });
    expect(out).toContain('Checked at');
    expect(out).toContain('cost to close at the touch $0.73');
    expect(out.indexOf('profit target 50%')).toBeLessThan(out.indexOf('EEM 58 put (short)'));
    expect(out).toContain('2026-12-09 14:30');
    expect(out).toContain('Not due');
  });
});
