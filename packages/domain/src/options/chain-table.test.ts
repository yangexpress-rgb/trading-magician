import { describe, expect, it } from 'vitest';
import {
  asChainLayout,
  chainLayoutRows,
  chainSideFigures,
  chainStrikeWindow,
  defaultChainStrikeWindow,
  expiryLabel,
  noOpenInterestNote,
} from './chain-table';
import type { LiveChainSide } from './live';
import { bsmPrice } from './pricing';

/** The two-sided chain's figures (option chain brief v0.2 §2–§3, N563). */
describe('the two-sided chain figures', () => {
  // The brief's worked example: QQQ at 672.16, strike 672, 1 DTE.
  const view = { underlyingPrice: 672.16, riskFreeRate: 0.04, dividendYield: 0.005 };
  const oneDte = { daysToExpiry: 1 };
  const side = (o: Partial<LiveChainSide>): LiveChainSide => ({
    iv: 0.18,
    delta: 0.52,
    gamma: 0.09,
    openInterest: 311,
    volume: 27_450,
    bid: 3.98,
    ask: 4.04,
    spreadPct: 1.5,
    ...o,
  });
  const strike = { strike: 672, call: side({}), put: side({ delta: -0.48, bid: 3.76, ask: 3.82 }) };

  it('reproduces the worked example: breakeven from the theo, distance, Vol/OI', () => {
    const call = chainSideFigures(view, oneDte, strike, 'call')!;
    const put = chainSideFigures(view, oneDte, strike, 'put')!;
    const T = 1 / 365;
    const base = { S: 672.16, K: 672, T, r: 0.04, q: 0.005, sigma: 0.18 };
    expect(call.theo).toBe(Math.round(bsmPrice('call', base) * 100) / 100);
    expect(put.theo).toBe(Math.round(bsmPrice('put', base) * 100) / 100);
    // Breakeven is strike ± the shown (rounded) theo, so the screen adds up to the cent.
    expect(call.breakeven).toBe(Math.round((672 + call.theo!) * 100) / 100);
    expect(put.breakeven).toBe(Math.round((672 - put.theo!) * 100) / 100);
    expect(call.distance).toBe(0.16);
    expect(put.distance).toBe(0.16);
    expect(call.volOi).toBe(88.26); // 27,450 ÷ 311 = 88.264…
    expect(call).toMatchObject({ bid: 3.98, ask: 4.04, usable: true, itm: true });
    expect(put.itm).toBe(false);
  });

  it("matches the screenshot's theo arithmetic exactly when given its theos", () => {
    // Call theo 4.01 → 676.01, put theo 3.79 → 668.21 (brief §2).
    expect(Math.round((672 + 4.01) * 100) / 100).toBe(676.01);
    expect(Math.round((672 - 3.79) * 100) / 100).toBe(668.21);
  });

  it('dashes the quote and every quote-derived figure where the quote is not usable', () => {
    for (const bad of [
      { bid: null, ask: 1 },
      { bid: 0, ask: 1 },
      { bid: 1, ask: 1.5 }, // 40% of the mid is 0.5: a 0.5 spread is still usable
      { bid: 1, ask: 1.6 }, // wider than 40% of the mid
    ]) {
      const f = chainSideFigures(view, oneDte, { ...strike, call: side(bad) }, 'call')!;
      const usable = bad.bid === 1 && bad.ask === 1.5;
      expect(f.usable).toBe(usable);
      if (usable) continue;
      expect(f).toMatchObject({ bid: null, ask: null, theo: null, breakeven: null });
      expect(f).toMatchObject({ iv: null, delta: null, gamma: null });
      // Volume, open interest and distance are not quote-derived.
      expect(f).toMatchObject({ volume: 27_450, openInterest: 311, distance: 0.16 });
    }
  });

  it('shows no model figure on expiry day (the app does not price 0-DTE)', () => {
    const f = chainSideFigures(
      view,
      { daysToExpiry: 0 },
      { ...strike, call: side({ iv: null, delta: null, gamma: null }) },
      'call',
    )!;
    expect(f).toMatchObject({ theo: null, breakeven: null, iv: null, delta: null, bid: 3.98 });
  });

  it('dashes Vol/OI when open interest is zero or missing', () => {
    for (const openInterest of [0, null]) {
      expect(
        chainSideFigures(view, oneDte, { ...strike, call: side({ openInterest }) }, 'call')!.volOi,
      ).toBeNull();
    }
  });

  it('keeps model figures on a chain saved before quotes were kept, with the quote unknown', () => {
    const old = side({});
    delete old.bid;
    delete old.ask;
    const f = chainSideFigures(view, oneDte, { ...strike, call: old }, 'call')!;
    expect(f).toMatchObject({ usable: null, bid: null, ask: null, iv: 0.18 });
    expect(f.theo).not.toBeNull();
  });

  it('has nothing for a side the chain does not list', () => {
    expect(chainSideFigures(view, oneDte, { ...strike, put: null }, 'put')).toBeNull();
  });
});

describe('the strike window and the spot divider', () => {
  const strikes = [660, 665, 670, 671, 672, 673, 674, 675, 680, 685].map((strike) => ({ strike }));

  it('puts the divider under the greatest strike at or below the price', () => {
    const w = chainStrikeWindow(strikes, 672.16, null);
    expect(w.rows.map((r) => r.strike)).toEqual(strikes.map((s) => s.strike));
    expect(w.rows[w.dividerAfter]!.strike).toBe(672);
    expect(w.atmStrike).toBeNull();
  });

  it('makes a strike equal to the price the at-the-money row above the divider', () => {
    const w = chainStrikeWindow(strikes, 672, null);
    expect(w.rows[w.dividerAfter]!.strike).toBe(672);
    expect(w.atmStrike).toBe(672);
  });

  it('keeps that many strikes each side of the divider', () => {
    const w = chainStrikeWindow(strikes, 672.16, 2);
    expect(w.rows.map((r) => r.strike)).toEqual([671, 672, 673, 674]);
    expect(w.dividerAfter).toBe(1);
  });

  it('copes with a price outside the strikes', () => {
    const low = chainStrikeWindow(strikes, 600, 6);
    expect(low.dividerAfter).toBe(-1);
    expect(low.rows.map((r) => r.strike)).toEqual([660, 665, 670, 671, 672, 673]);
    const high = chainStrikeWindow(strikes, 700, 3);
    expect(high.rows.map((r) => r.strike)).toEqual([675, 680, 685]);
    expect(high.dividerAfter).toBe(2);
  });

  it('keeps strikes within $12 of the price for the dollar window (N618, N723)', () => {
    const w = chainStrikeWindow(strikes, 673, 'usd12');
    // 685 is $12 above: in; 660 is $13 below: out.
    expect(w.rows.map((r) => r.strike)).toEqual([665, 670, 671, 672, 673, 674, 675, 680, 685]);
    expect(w.rows[w.dividerAfter]!.strike).toBe(673);
  });

  it('opens on ±$12 over $200 and ±6 strikes otherwise (N618)', () => {
    expect(defaultChainStrikeWindow(654.41)).toBe('usd12');
    expect(defaultChainStrikeWindow(200)).toBe(6);
    expect(defaultChainStrikeWindow(45)).toBe(6);
    expect(defaultChainStrikeWindow(null)).toBe(6);
  });

  it('names an expiry by month and day', () => {
    expect(expiryLabel('2026-12-04')).toBe('December 4');
  });
});

describe('the chain layout (N722)', () => {
  const strikes = [660, 665, 670, 671, 672, 673, 674, 675, 680, 685].map((strike) => ({ strike }));
  /** The strikes as shown, with "|" where the divider sits. */
  const shown = (rows: { strike: number }[], dividerAfter: number) => {
    const out: (number | string)[] = dividerAfter < 0 ? ['|'] : [];
    rows.forEach((r, i) => {
      out.push(r.strike);
      if (i === dividerAfter) out.push('|');
    });
    return out;
  };

  it('leaves the standard layout exactly as the window gives it', () => {
    const w = chainStrikeWindow(strikes, 672.16, 2);
    const l = chainLayoutRows(w.rows, w.dividerAfter, 'standard');
    expect(shown(l.rows, l.dividerAfter)).toEqual([671, 672, '|', 673, 674]);
  });

  it('turns the rows upside down with the divider still between the same strikes', () => {
    const w = chainStrikeWindow(strikes, 672.16, 2);
    const l = chainLayoutRows(w.rows, w.dividerAfter, 'mirrored');
    expect(shown(l.rows, l.dividerAfter)).toEqual([674, 673, '|', 672, 671]);
  });

  it('keeps a strike equal to the price on the at-or-below side, now just under the divider', () => {
    const w = chainStrikeWindow(strikes, 672, 2);
    const l = chainLayoutRows(w.rows, w.dividerAfter, 'mirrored');
    expect(shown(l.rows, l.dividerAfter)).toEqual([674, 673, '|', 672, 671]);
  });

  it('moves the divider to the other end when the price is outside the strikes', () => {
    const low = chainStrikeWindow(strikes, 600, 2);
    const lowM = chainLayoutRows(low.rows, low.dividerAfter, 'mirrored');
    expect(shown(lowM.rows, lowM.dividerAfter)).toEqual([665, 660, '|']);
    const high = chainStrikeWindow(strikes, 700, 2);
    const highM = chainLayoutRows(high.rows, high.dividerAfter, 'mirrored');
    expect(shown(highM.rows, highM.dividerAfter)).toEqual(['|', 685, 680]);
  });

  it('reads anything but mirrored as standard', () => {
    expect(asChainLayout('mirrored')).toBe('mirrored');
    expect(asChainLayout('standard')).toBe('standard');
    expect(asChainLayout('sideways')).toBe('standard');
    expect(asChainLayout(undefined)).toBe('standard');
  });
});

/** N930: the plain line above the table when no strike on the expiry has open interest. */
describe('the no-open-interest line', () => {
  const side = (o: Partial<LiveChainSide>): LiveChainSide => ({
    iv: null,
    delta: null,
    gamma: null,
    openInterest: null,
    volume: null,
    bid: null,
    ask: null,
    spreadPct: null,
    ...o,
  });
  const row = (strike: number, call: LiveChainSide | null, put: LiveChainSide | null) => ({
    strike,
    call,
    put,
    callGex: null,
    putGex: null,
  });

  it('says so, with the quoted count, when every contract has none or zero', () => {
    const note = noOpenInterestNote({
      strikes: [
        row(60, side({ bid: 1.2, ask: 1.3 }), side({ openInterest: 0 })),
        row(61, side({}), side({ bid: 0.1, ask: 0.9 })),
      ],
    });
    expect(note).toMatch(/^No strike on this expiry has any open interest yet\./);
    expect(note).toMatch(/1 of 4 contracts here have a usable quote right now\.$/);
  });

  it('stays silent when any contract has open interest, or the expiry is empty', () => {
    expect(
      noOpenInterestNote({ strikes: [row(60, side({ openInterest: 3 }), side({}))] }),
    ).toBeNull();
    expect(noOpenInterestNote({ strikes: [] })).toBeNull();
  });

  it('leaves out the quote count on a chain saved before quotes were kept', () => {
    const old: LiveChainSide = {
      iv: null,
      delta: null,
      gamma: null,
      openInterest: null,
      volume: null,
    };
    const note = noOpenInterestNote({ strikes: [row(60, old, null)] });
    expect(note).not.toMatch(/usable quote/);
  });
});
