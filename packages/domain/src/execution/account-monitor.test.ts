import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  accountGain,
  coverage,
  explainedByUnmarkedOptions,
  exposureLevel,
  exposureMultiple,
  oversubscription,
} from './account-monitor';
import { buyingPowerRefusal } from './buying-power-refusal';

const d = (v: Decimal.Value) => new Decimal(v);
const order = (strategyId: string, value: string, options = false) => ({
  strategyId,
  value: d(value),
  options,
});

describe('coverage (§4, N468)', () => {
  it('subtracts only Ready openings from the broker figure', () => {
    const c = coverage({
      buyingPower: d(50_000),
      ready: [order('a', '20000'), order('b', '10000')],
    });
    expect(c.verdict).toBe('covered');
    expect(c.headroom?.toFixed(2)).toBe('20000.00');
  });

  it('is short by the excess and names the strategies at the tail of the queue', () => {
    const c = coverage({
      buyingPower: d(150_000),
      ready: [order('S00012', '99222.19'), order('S00006', '93835.71'), order('M', '16564.02')],
    });
    expect(c.verdict).toBe('short');
    expect(c.shortBy.toFixed(2)).toBe('59621.92');
    expect(c.tail).toEqual(['S00006', 'M']);
  });

  it('judges options against the options buying power', () => {
    const c = coverage({
      buyingPower: d(200_000),
      optionsBuyingPower: d(22_932.92),
      ready: [order('W', '73200', true)],
    });
    expect(c.verdict).toBe('short');
    expect(c.optionsHeadroom?.toFixed(2)).toBe('-50267.08');
    expect(c.tail).toEqual(['W']);
  });

  it('is unknown without the broker figures', () => {
    expect(coverage({ ready: [order('a', '1')] }).verdict).toBe('unknown');
    expect(coverage({ buyingPower: d(1), ready: [] }).verdict).toBe('covered');
  });
});

describe('exposure and books (O1, O3)', () => {
  it('2.7× on the 2026-12-01 main account warns', () => {
    const m = exposureMultiple({ longMarketValue: d('268973.32'), equity: d('99671.84') });
    expect(m?.toFixed(1)).toBe('2.7');
    expect(exposureLevel(m)).toBe('warn');
    expect(exposureLevel(d('1.5'))).toBe('margin');
    expect(exposureLevel(d('0.4'))).toBe('cash');
  });

  it('five books of $140,000 on $100,868.65 are 139%', () => {
    const r = oversubscription(
      [d(73_200), d(25_000), d(20_000), d(11_800), d(10_000)],
      d('100868.65'),
    );
    expect(r?.times(100).toFixed(0)).toBe('139');
  });
});

describe('explainedByUnmarkedOptions (§7.4)', () => {
  it('an options gap at cost explains the difference, a share mismatch does not', () => {
    const gap = { brokerValue: d(-1634), appValue: d(-1835.88) };
    expect(explainedByUnmarkedOptions(d('201.88'), [gap])).toBe(true);
    expect(explainedByUnmarkedOptions(d('251.88'), [gap])).toBe(false);
    expect(explainedByUnmarkedOptions(d('201.88'), [])).toBe(false);
  });
});

describe('buyingPowerRefusal (§7.2)', () => {
  it('reads required and available from the 2026-11-27 options refusal', () => {
    const r = buyingPowerRefusal(
      'insufficient options buying power (required: 72398.01, available: 22932.92)',
    );
    expect(r?.kind).toBe('options');
    expect(r?.required?.toFixed(2)).toBe('72398.01');
    expect(r?.available?.toFixed(2)).toBe('22932.92');
  });

  it('reads a share refusal with its body figures, and ignores other refusals', () => {
    const r = buyingPowerRefusal(
      '{"buying_power":"1200.5","code":40310000,"cost_basis":"5000","message":"insufficient buying power"}',
    );
    expect(r).toMatchObject({ kind: 'equity' });
    expect(r?.required?.toString()).toBe('5000');
    expect(r?.available?.toString()).toBe('1200.5');
    expect(buyingPowerRefusal('insufficient day trading buying power')?.kind).toBe('day_trading');
    expect(buyingPowerRefusal('insufficient qty available for order')).toBeUndefined();
    expect(buyingPowerRefusal(null)).toBeUndefined();
  });
});

describe('accountGain (N689)', () => {
  const d = (v: string) => new Decimal(v);
  it('measures since the start and since the last close', () => {
    const g = accountGain({ equity: d('103000'), starting: d('100000'), lastEquity: d('104000') });
    expect(g.total?.amount.toFixed(2)).toBe('3000.00');
    expect(g.total?.pct?.toFixed(2)).toBe('3.00');
    expect(g.today?.amount.toFixed(2)).toBe('-1000.00');
    expect(g.today?.pct?.toFixed(4)).toBe('-0.9615');
  });
  it('is undefined without equity or a base, and has no percent on a zero base', () => {
    expect(accountGain({ starting: d('1') }).total).toBeUndefined();
    expect(accountGain({ equity: d('1') }).today).toBeUndefined();
    const z = accountGain({ equity: d('5'), starting: d('0') }).total;
    expect(z?.amount.toFixed(0)).toBe('5');
    expect(z?.pct).toBeUndefined();
  });
});
