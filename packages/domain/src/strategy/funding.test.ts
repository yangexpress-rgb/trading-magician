import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { fundInRankOrder, fundingRoom } from './selection';

const d = (v: number) => new Decimal(v);

describe('fundInRankOrder (O-042, N764)', () => {
  it('funds the highest ranks first and records the rest as not funded, with what was left', () => {
    // S00112 Dec 17 shape: ~$1,864 left, picks of about $480 each.
    const picks = ['ORCL', 'ACN', 'LEN', 'TPL', 'JKHY'].map((pick, i) => ({
      pick,
      cost: d([470, 480, 476, 266, 446][i]!),
    }));
    const { funded, notFunded } = fundInRankOrder(picks, d(1863.73));
    // TPL (one share) still fits in what LEN left; JKHY doesn't.
    expect(funded).toEqual(['ORCL', 'ACN', 'LEN', 'TPL']);
    expect(notFunded.map((n) => [n.pick, n.needed.toString(), n.left.toString()])).toEqual([
      ['JKHY', '446', '171.73'],
    ]);
  });

  it('a cheaper later pick still fits after a dearer one did not', () => {
    const { funded, notFunded } = fundInRankOrder(
      [
        { pick: 'A', cost: d(600) },
        { pick: 'B', cost: d(500) },
        { pick: 'C', cost: d(300) },
      ],
      d(1000),
    );
    expect(funded).toEqual(['A', 'C']);
    expect(notFunded.map((n) => n.pick)).toEqual(['B']);
  });

  it('passes an unpriced pick on, and never funds against negative room', () => {
    const { funded, notFunded } = fundInRankOrder(
      [
        { pick: 'A', cost: undefined },
        { pick: 'B', cost: d(1) },
      ],
      d(-50),
    );
    expect(funded).toEqual(['A']);
    expect(notFunded[0]!.left.toString()).toBe('0');
  });

  it('room is the lower of equity and the exposure limit, less what is committed', () => {
    expect(fundingRoom({ equity: d(5000), committed: d(3000) }).toString()).toBe('2000');
    expect(
      fundingRoom({ equity: d(5000), committed: d(3000), maxStrategyExposure: '4000' }).toString(),
    ).toBe('1000');
  });
});
