import type { AccountMonitorCardDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import {
  dollars,
  isStale,
  ordersStatusLine,
  ratioText,
  statusLine,
  statusTone,
  strategyList,
} from './account-monitor-text';

const set = (orders: number, total: string) => ({ orders, total, byStrategy: [] });
const card = (over: Partial<AccountMonitorCardDto> = {}): AccountMonitorCardDto => ({
  accountId: 'a',
  nickname: 'Main account',
  maskedExternalId: '••••4BD4',
  mode: 'paper',
  halt: null,
  maxExposure: null,
  holdings: {
    source: 'broker',
    asOf: null,
    equity: '99671.84',
    cash: '-169301.48',
    long: '268973.32',
    short: '0.00',
    cashPct: null,
    longPct: null,
    shortPct: null,
    rows: [],
    differences: 0,
    unpriced: 0,
  },
  broker: {
    cash: '-169301.48',
    equity: '99671.84',
    buyingPower: '150000',
    optionsBuyingPower: null,
    regtBuyingPower: '0',
    longMarketValue: '268973.32',
    shortMarketValue: '0',
    initialMargin: null,
    maintenanceMargin: null,
    lastEquity: null,
    asOf: '2026-12-01T12:20:00Z',
  },
  exposure: { multiple: '2.70', level: 'warn' },
  staged: {
    readyOpening: set(60, '209621.92'),
    workingOpening: set(0, '0.00'),
    closing: set(4, '49257.77'),
    scheduled: 0,
    untracked: null,
  },
  coverage: {
    verdict: 'short',
    headroom: '-59621.92',
    optionsHeadroom: null,
    shortBy: '59621.92',
    readyOptionsReserve: '0.00',
    tail: [],
  },
  books: { runs: [], total: '0.00', ratio: null },
  reservations: { items: [], total: '0.00', cashAfter: null },
  reconciliation: null,
  fees: { fees: [], charged: '0.00', outside: '0.00', caughtUp: '0.00', total: '0.00', byRun: [] },
  appCash: null,
  adjustments: [],
  gain: { total: null, today: null },
  alerts: [],
  ...over,
});
const when = () => '7:20 AM';

describe('account status line (§3, N468)', () => {
  it('reads like the brief for the 2026-12-01 main account', () => {
    expect(statusLine(card(), when)).toBe(
      'Main account: $99,672 equity · $268,973 invested (2.70×) · $209,622 of orders not yet sent, $59,622 more than this account can fill.',
    );
    expect(statusTone(card())).toBe('warn');
  });

  it('an options account with cash and a reservation', () => {
    const c = card({
      broker: { ...card().broker, cash: '100868.65', equity: '100868.65', longMarketValue: '0' },
      exposure: { multiple: '0.00', level: 'cash' },
      staged: { ...card().staged, readyOpening: set(0, '0.00'), closing: set(0, '0.00') },
      coverage: { ...card().coverage, verdict: 'covered', shortBy: '0.00' },
      reservations: { items: [], total: '73200.00', cashAfter: '27668.65' },
    });
    expect(statusLine(c, when)).toBe(
      'Main account: $100,869 cash · nothing staged · $73,200 set aside for options.',
    );
    expect(statusTone(c)).toBe('neutral');
    expect(ordersStatusLine(c)).toBeNull();
  });

  it('a halted account says so first', () => {
    const c = card({ halt: { kind: 'kill_switch', since: '2026-11-30T22:07:00Z', reason: null } });
    expect(statusLine(c, when)).toMatch(/^Main account: Halted \(kill switch\) since 7:20 AM\./);
    expect(statusTone(c)).toBe('danger');
    expect(ordersStatusLine(c)).toBe('Main account is halted; its orders were canceled.');
  });

  it('small helpers', () => {
    expect(dollars('-1234.6')).toBe('−$1,235');
    expect(ratioText('1.3879')).toBe('138.79%');
    expect(strategyList(['A', 'B'])).toBe('A and B');
    expect(strategyList(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C and 2 more');
    expect(isStale(null)).toBe(true);
    expect(isStale('2026-12-01T12:00:00Z', Date.parse('2026-12-01T12:20:00Z'))).toBe(false);
    expect(isStale('2026-12-01T11:00:00Z', Date.parse('2026-12-01T12:20:00Z'))).toBe(true);
    expect(ordersStatusLine(card())).toMatch(/\$59,622 more than the broker's buying power/);
  });
});
