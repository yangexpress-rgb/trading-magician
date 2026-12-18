import { describe, expect, it } from 'vitest';
import { loadS00181 } from './fixtures/s00181';
import { cycleStory, NOT_RECORDED } from './process-cycle-story';
import type { ProcessRunReport } from '@tm/backtest';

const story = (n: number, withReadings = true, exits: [] | null = []) => {
  const { ledger, report } = loadS00181(withReadings);
  const i = ledger.cycles.findIndex((c) => c.cycle === n);
  return cycleStory({
    cycle: ledger.cycles[i]!,
    previous: ledger.cycles[i - 1] ?? null,
    skips: ledger.skips,
    report,
    exits,
    ivGate: false,
  });
};

describe('the cycle story (P2, N704), fixture 1 cycle 51', () => {
  it('Entered: the decision, the picks at their deltas and days, both reserves kept apart', () => {
    const e = story(51).entered;
    expect(e.decided).toBe('Wed, Nov 11, 2026 at the close');
    expect(e.filled).toBe('Thu, Nov 12, 2026 at the open');
    expect(e.underlying).toBe('SPY $759.81 at the decision close');
    expect(e.legs.map((l) => [l.contract, l.side, l.delta, l.dte, l.fill])).toEqual([
      [
        'SPY 740 put, expiring Wed Nov 25',
        'Sold',
        '−0.19',
        '14 at the decision, 13 at the fill',
        '$3.35',
      ],
      [
        'SPY 775 call, expiring Wed Nov 25',
        'Sold',
        '+0.22',
        '14 at the decision, 13 at the fill',
        '$1.46',
      ],
    ]);
    expect(e.credit).toBe('$480.75 credit');
    expect(e.reserveAtDecision).toBe("$9,878.15, sized on the decision day's closes");
    expect(e.reserveHeld).toBe('$9,644.80, on the fill prices (the return basis)');
    expect(e.rule).toMatch(/^Cycle 50 closed Wed, Nov 11, 2026/);
  });

  it('Held: no exits set, the closing range, and the signed closest approach (−7.28%, Nov 20)', () => {
    expect(story(51).held).toEqual([
      'No exits set — held to expiry.',
      'SPY closing range while held: low $689.81 (Fri, Nov 20, 2026), high $757.12 (Thu, Nov 12, 2026).',
      'Closest approach of a short strike: −7.28% (740 put in the money, SPY $689.81 on Fri, Nov 20, 2026).',
    ]);
  });

  it('Disposed: one label, the closing trade + 5% per leg; the expiry close itself was not recorded', () => {
    const d = story(51).disposed;
    expect(d.label).toBe('Closed at expiry — bought back at final value');
    expect(d.lines[0]).toBe(`SPY at the expiry-day close: ${NOT_RECORDED} (not recorded).`);
    expect(d.lines[1]).toMatch(
      /^SPY 740 put, expiring Wed Nov 25: Closing trade \$25\.72 \+ 5.00% = \$27\.01/,
    );
  });

  it('Money: legs, slippage, net and equity to the cent', () => {
    const m = story(51).money;
    expect(m.legs.map((l) => [l.entry, l.exit, l.result])).toEqual([
      ['Sold at $3.35', 'bought back at $27.01', '−$2,365.63'],
      ['Sold at $1.46', 'bought back at $0.00', '+$145.78'],
    ]);
    expect(m.slippage).toBe('$153.90');
    expect(m.net).toBe('−$2,219.85');
    expect(m.equity).toBe('$17,508.46 → $15,288.61');
  });
});

describe('the 2% rule in the story', () => {
  it('a firing whose fill fell to the expiry close says so beside the booked label (cycle 50)', () => {
    const d = story(50).disposed;
    expect(d.label).toBe('Closed at expiry — bought back at final value');
    expect(d.lines[0]).toBe(
      'The 2% rule fired on the Tue, Nov 10, 2026 close, the session before expiry: SPY $749.92, the short 755 put −0.68% from it. A leg had no trade to fill at the expiry-day open, so the set was bought back at the expiry-day close instead.',
    );
  });
});

describe('older runs and open cycles', () => {
  it('a run made before E1 reads "—" for every recorded value, the rest unchanged', () => {
    const s = story(51, false);
    expect(s.entered.underlying).toBe(NOT_RECORDED);
    expect(s.entered.legs.map((l) => [l.delta, l.dte])).toEqual([
      [NOT_RECORDED, `${NOT_RECORDED} at the decision, 13 at the fill`],
      [NOT_RECORDED, `${NOT_RECORDED} at the decision, 13 at the fill`],
    ]);
    expect(s.entered.reserveAtDecision).toBe(NOT_RECORDED);
    expect(s.entered.reserveHeld).toBe('$9,644.80, on the fill prices (the return basis)');
    expect(s.held).toEqual([
      `Exit checks: ${NOT_RECORDED} (not recorded on runs made before Dec 11, 2026).`,
    ]);
    expect(s.money.net).toBe('−$2,219.85');
  });

  it('the open cycle reads open', () => {
    const s = story(53);
    expect(s.disposed).toEqual({ label: 'Open', lines: ['Still open at the end of the run.'] });
    expect(s.money.net).toBe('−$611.07 open');
    expect(s.money.equity).toMatch(/→ still open$/);
  });

  it('names the exit rules when the version had them: the closest approach when none fired', () => {
    const s = story(52, true, [{ kind: 'optionTarget', id: 't', pct: '50' }] as never);
    // 7.2134 credit, cheapest close 0.09 on Dec 8: 98.8% kept, a target of 50% would have fired;
    // the strategy had none, so this only checks the words read the recorded checks.
    expect(s.held[0]).toMatch(
      /^Profit target 50.00% of the credit: did not fire; closest was 98\.75% on Tue, Dec 8, 2026\.$/,
    );
  });
});

describe('the expiry-day close (N705)', () => {
  it('states the close against each strike once the run recorded it', () => {
    const { ledger, report } = loadS00181(true);
    const withExpiry: ProcessRunReport = {
      ...report,
      readings: {
        ...report.readings!,
        expiries: [{ cycle: 51, on: '2026-11-25', underlyingClose: '716.7' }],
      },
    };
    const i = ledger.cycles.findIndex((c) => c.cycle === 51);
    const s = cycleStory({
      cycle: ledger.cycles[i]!,
      previous: ledger.cycles[i - 1] ?? null,
      skips: ledger.skips,
      report: withExpiry,
      exits: [],
      ivGate: false,
    });
    expect(s.disposed.lines[0]).toBe(
      'SPY $716.70 at the Wed, Nov 25, 2026 close (expiry day): 740 put $23.30 in the money; 775 call out of the money by $58.30.',
    );
  });
});

/** N720: a gated entry's Entered panel shows the reading it passed on. */
describe('the IV gate reading on a passed entry (N720)', () => {
  const gated = (
    ivGate?: NonNullable<ProcessRunReport['readings']>['entries'][number]['ivGate'],
  ) => {
    const { ledger, report } = loadS00181(true);
    const i = ledger.cycles.findIndex((c) => c.cycle === 51);
    const readings = report.readings!;
    const withGate: typeof report = {
      ...report,
      readings: {
        ...readings,
        entries: readings.entries.map((e) => (e.cycle === 51 && ivGate ? { ...e, ivGate } : e)),
      },
    };
    return cycleStory({
      cycle: ledger.cycles[i]!,
      previous: ledger.cycles[i - 1] ?? null,
      skips: ledger.skips,
      report: withGate,
      exits: [],
      ivGate: true,
    }).entered.ivGate;
  };

  it('names the reading, its date and the range, as the sit-out lines do', () => {
    expect(gated({ percentile: 27.84, asOf: '2026-11-11', range: 'the range up to 30' })).toBe(
      "SPY's IV percentile 27.84 on 2026-11-11, inside the range up to 30.",
    );
    expect(
      gated({ percentile: 25, asOf: '2026-11-11', range: 'the range up to 30', rolled: true }),
    ).toBe(
      "The roll's replacement: SPY's IV percentile 25 on 2026-11-11, inside the range up to 30.",
    );
  });

  it('a run made before the reading was kept says so, without "its reading is not recorded"', () => {
    const line = gated();
    expect(line).toBe(
      'IV percentile range: inside it at this decision (not recorded on runs made before Dec 13, 2026).',
    );
  });

  it('an ungated entry has no line', () => {
    expect(story(51).entered.ivGate).toBeNull();
  });
});
