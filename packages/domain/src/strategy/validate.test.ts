import { describe, expect, it } from 'vitest';
import {
  BRACKET_COST_SCENARIOS,
  bracketProfile,
  scheduleFrom,
  strategyDefinitionSchema,
  type StrategyDefinition,
} from './schema';
import {
  CAPS,
  comparison,
  constant,
  context,
  indicator,
  market,
  order,
  OTHER_ACCOUNT,
  PAPER_ACCOUNT,
  position,
  STOCK_A,
  STOCK_B,
  UNKNOWN_INSTRUMENT,
  validDefinition,
} from './test-fixtures';
import { CONTEXT_INSTRUMENT_ID } from './evaluate';
import { validateStrategy, type ValidationContext } from './validate';

function check(edit: (def: StrategyDefinition) => void, ctx: ValidationContext = context()) {
  const def = validDefinition();
  edit(def);
  const { errors, warnings } = validateStrategy(def, ctx);
  return {
    errors: errors.map((e) => e.code),
    warnings: warnings.map((w) => w.code),
    raw: { errors, warnings },
  };
}

describe('a complete strategy', () => {
  it('has no errors or warnings', () => {
    expect(check(() => undefined)).toMatchObject({ errors: [], warnings: [] });
  });
});

describe('per-leg conditions without a shared Entry condition (v1.2 item 2)', () => {
  const ret12 = (id: string, instrumentId: string) => ({
    kind: 'metric' as const,
    id,
    metric: 'return',
    params: { lookbackMonths: '12', skipMonths: '0' },
    instrumentId,
  });
  const legsOnly = (d: StrategyDefinition, withLegConditions: boolean) => {
    d.entry.condition.children = [];
    d.entry.orders = [STOCK_A, STOCK_B].map((id, i) => {
      const leg = order(`buy-${i}`, { instrumentId: id });
      if (!withLegConditions) return leg;
      return {
        ...leg,
        legCondition: {
          kind: 'group' as const,
          id: `lg-${i}`,
          op: 'and' as const,
          negate: false,
          children: [
            comparison(
              `beats-${i}`,
              ret12(`own-${i}`, CONTEXT_INSTRUMENT_ID),
              'gt',
              ret12(`other-${i}`, i ? STOCK_A : STOCK_B),
            ),
          ],
        },
      };
    });
    d.exit.orders = [STOCK_A, STOCK_B].map((id, i) =>
      order(`sell-${i}`, { instrumentId: id, side: 'close' }),
    );
  };

  it('needs no shared Entry condition when the legs carry their own', () => {
    for (const schedule of [undefined, 'monthEnd'] as const) {
      const { errors } = check((d) => {
        legsOnly(d, true);
        if (schedule) d.entry.schedule = scheduleFrom(schedule);
      });
      expect(errors).toEqual([]);
    }
  });

  it('still asks for an Entry condition when no leg has one', () => {
    expect(check((d) => legsOnly(d, false)).errors).toContain('empty_condition');
  });
});

describe('structure', () => {
  it('requires a condition and an order in each phase', () => {
    const { errors } = check((d) => {
      d.entry.condition.children = [];
      d.exit.orders = [];
    });
    expect(errors).toEqual(['empty_condition', 'no_orders']);
  });

  it('allows an empty condition when every leg is timing-only', () => {
    const { errors } = check((d) => {
      d.exit.condition.children = [];
      d.execution.timingOnly = true;
      d.exit.orders[0]!.timing = {
        mode: 'relative',
        amount: 1,
        unit: 'd',
        reference: { kind: 'phase', event: 'position_opened' },
      };
    });
    expect(errors).toEqual([]);
  });

  it('flags empty sub-groups', () => {
    const { raw } = check((d) => {
      d.entry.condition.children.push({
        kind: 'group',
        id: 'empty',
        op: 'or',
        negate: false,
        children: [],
      });
    });
    expect(raw.errors).toMatchObject([
      { code: 'empty_group', nodeId: 'empty', path: ['entry', 'condition', 'children', 1] },
    ]);
  });

  it('rejects duplicate ids and leg names', () => {
    const { errors } = check((d) => {
      d.exit.orders.push(order('sell-a', { side: 'sell', legLabel: 'Buy-A ' }));
    });
    expect(errors).toEqual(['duplicate_id', 'duplicate_leg_label']);
  });

  it('limits nesting depth', () => {
    const { errors } = check((d) => {
      let g = d.entry.condition;
      for (let i = 0; i < 6; i++) {
        const child = {
          kind: 'group' as const,
          id: `deep${i}`,
          op: 'and' as const,
          negate: false,
          children: [] as never[],
        };
        g.children.push(child);
        g = child;
      }
      g.children.push(comparison('leaf', market('ml'), 'gt', constant('1')));
    });
    expect(errors).toEqual(['condition_too_deep']);
  });
});

describe('expressions', () => {
  it('requires a known instrument with a data feed', () => {
    expect(
      check((d) => {
        d.entry.condition.children = [
          comparison('c', market('m', { instrumentId: UNKNOWN_INSTRUMENT }), 'gt', constant('1')),
        ];
      }).errors,
    ).toEqual(['unknown_instrument']);

    const noQuotes = context({ hasFeed: (_cls, type) => type === 'bars' });
    expect(
      check((d) => {
        d.entry.condition.children = [
          comparison('c', market('m', { field: 'bid' }), 'gt', constant('1')),
        ];
      }, noQuotes).errors,
    ).toEqual(['missing_feed']);
  });

  it('reads FNG from the stored series, with no data feed (ADR 0140)', () => {
    const FNG = '00000000-0000-4000-8000-0000000000f9';
    const withIndex = (symbol: string) => {
      const ctx = context({ hasFeed: (cls) => cls !== 'index' });
      const instruments = new Map(ctx.instruments);
      instruments.set(FNG, { symbol, assetClass: 'index', lotSize: '1' });
      return { ...ctx, instruments };
    };
    expect(
      check((d) => {
        d.entry.condition.children = [
          comparison('c', market('m', { instrumentId: FNG }), 'lt', constant('25')),
        ];
      }, withIndex('FNG')).errors,
    ).not.toContain('missing_feed');
    // The VIX still needs its feed.
    expect(
      check((d) => {
        d.entry.condition.children = [
          comparison('c', market('m', { instrumentId: FNG }), 'lt', constant('25')),
        ];
      }, withIndex('VIX')).errors,
    ).toContain('missing_feed');
  });

  it('checks indicators and their parameters', () => {
    const { errors } = check((d) => {
      d.entry.condition.children = [
        comparison('c', market('m'), 'gt', indicator('i', { name: 'MAGIC' })),
        comparison('d', market('m2'), 'gt', indicator('j', { params: { period: 0 } })),
        comparison(
          'e',
          market('m3'),
          'gt',
          indicator('k', { name: 'BBANDS', params: { period: 20, stdDev: 2, band: 'side' } }),
        ),
      ];
    });
    expect(errors).toEqual([
      'unknown_indicator',
      'invalid_indicator_params',
      'invalid_indicator_params',
    ]);
  });

  it('catches division by a zero constant', () => {
    const { errors } = check((d) => {
      d.exit.condition.children = [
        comparison(
          'c',
          { kind: 'calc', id: 'k', op: 'div', args: [market('m'), constant('0.0')] },
          'gt',
          constant('1'),
        ),
      ];
    });
    expect(errors).toEqual(['division_by_zero']);
  });

  it('warns about comparisons with no market data and rejects constant crossings', () => {
    const result = check((d) => {
      d.entry.condition.children = [
        comparison('c', constant('1'), 'lt', constant('2')),
        comparison('x', constant('1'), 'crosses_above', constant('2')),
        comparison('s', constant('1'), 'is_stale'),
      ];
    });
    expect(result.errors).toEqual(['cross_needs_market_data', 'state_needs_market_data']);
    expect(result.warnings).toEqual(['constant_comparison', 'constant_comparison']);
  });
});

describe('orders and accounts', () => {
  it('requires entry legs to open a position', () => {
    expect(check((d) => (d.entry.orders[0]!.side = 'sell')).errors).toContain(
      'entry_side_not_opening',
    );
  });

  it('requires a known paper account that is active', () => {
    expect(check((d) => (d.entry.orders[0]!.accountId = OTHER_ACCOUNT)).errors).toEqual([
      'missing_account',
    ]);

    const ctx = context();
    const accounts = new Map(ctx.accounts);
    accounts.set(OTHER_ACCOUNT, {
      nickname: 'Live',
      mode: 'live',
      isActive: false,
      capabilities: CAPS,
    });
    expect(
      check((d) => (d.entry.orders[0]!.accountId = OTHER_ACCOUNT), { ...ctx, accounts }).errors,
    ).toEqual(['live_account_not_allowed', 'account_inactive']);
  });

  it('checks account capabilities', () => {
    const ctx = context();
    const limited = {
      ...CAPS,
      orderTypes: ['market'],
      timeInForce: ['day'],
      shortSelling: false,
      assetClasses: ['etf'],
    };
    const accounts = new Map([
      [PAPER_ACCOUNT, { nickname: 'Basic', mode: 'paper', isActive: true, capabilities: limited }],
    ]);
    const { errors } = check(
      (d) => {
        Object.assign(d.entry.orders[0]!, {
          side: 'sell_short',
          orderType: 'limit',
          limitPrice: constant('100'),
          timeInForce: 'gtc',
        });
        d.exit.orders[0]!.side = 'buy_to_cover';
      },
      { ...ctx, accounts },
    );
    expect(errors).toEqual(
      expect.arrayContaining([
        'unsupported_asset_class',
        'unsupported_order_type',
        'unsupported_time_in_force',
        'short_selling_unsupported',
      ]),
    );
  });

  it('keeps demo instruments on demo accounts and real ones off them', () => {
    const base = context();
    const instruments = new Map([
      [STOCK_A, { symbol: 'DEMO-A', assetClass: 'stock', lotSize: '1', venue: 'DEMO' }],
      [STOCK_B, { symbol: 'REAL', assetClass: 'stock', lotSize: '1', venue: 'NASDAQ' }],
    ]);
    const account = (coverage: 'demo' | 'us') =>
      new Map([
        [
          PAPER_ACCOUNT,
          { nickname: 'Acct', mode: 'paper', isActive: true, capabilities: { ...CAPS, coverage } },
        ],
      ]);
    const onDemo = check(() => undefined, { ...base, instruments, accounts: account('demo') });
    expect(onDemo.errors).not.toContain('unsupported_venue');
    const onUs = check(() => undefined, { ...base, instruments, accounts: account('us') });
    expect(onUs.errors).toContain('unsupported_venue');
    const realOnDemo = check(
      (d) => {
        for (const o of [...d.entry.orders, ...d.exit.orders]) o.instrumentId = STOCK_B;
      },
      { ...base, instruments, accounts: account('demo') },
    );
    expect(realOnDemo.errors).toContain('unsupported_venue');
  });

  it('checks quantities', () => {
    expect(check((d) => (d.entry.orders[0]!.quantity.value = '2.5')).errors).toContain(
      'invalid_quantity',
    );
    expect(
      check(
        (d) =>
          (d.entry.orders[0]!.quantity = { type: 'pct_equity', value: '150', rounding: 'down' }),
      ).errors,
    ).toEqual(['invalid_quantity']);
    expect(
      check(
        (d) =>
          (d.entry.orders[0]!.quantity = { type: 'notional', value: '10000.01', rounding: 'down' }),
      ).errors,
    ).toEqual(['exceeds_max_order_notional']);
    expect(
      check(
        (d) =>
          (d.entry.orders[0]!.quantity = {
            type: 'risk',
            value: '100',
            rounding: 'down',
            amountIn: 'dollars',
            distanceFrom: 'stop_price',
          }),
      ).errors,
    ).toEqual(['risk_sizing_needs_stop']);
  });

  it('requires prices the order type needs', () => {
    expect(check((d) => (d.entry.orders[0]!.orderType = 'stop_limit')).errors).toEqual([
      'missing_limit_price',
      'missing_stop_price',
    ]);
    expect(check((d) => (d.entry.orders[0]!.limitPrice = constant('100'))).warnings).toEqual([
      'unused_limit_price',
    ]);
  });

  it('rejects an exact time that has passed', () => {
    const { errors } = check((d) => {
      d.entry.orders[0]!.timing = { mode: 'exact', at: '2026-10-05T13:59:00Z', zone: 'UTC' };
    });
    expect(errors).toEqual(['exact_time_in_past']);
  });

  it('warns about non-atomic multi-leg orders', () => {
    const { warnings } = check((d) => {
      d.entry.orders.push(order('buy-b', { instrumentId: STOCK_B }));
    });
    expect(warnings).toEqual(['non_atomic_multi_leg']);
  });

  it('warns when "extended hours if supported" cannot send a leg early', () => {
    const market = check((d) => {
      d.execution.marketHoursPolicy = 'extended_if_supported';
    });
    // Both the Entry and the Exit leg are market orders.
    expect(market.warnings).toEqual(['extended_hours_policy_waits', 'extended_hours_policy_waits']);
    expect(market.raw.warnings[0]!.message).toMatch(/only day limit orders/);

    const dayLimit = check((d) => {
      d.execution.marketHoursPolicy = 'extended_if_supported';
      d.entry.orders[0]!.orderType = 'limit';
      d.entry.orders[0]!.limitPrice = constant('50');
      d.exit.orders[0]!.orderType = 'limit';
      d.exit.orders[0]!.limitPrice = constant('60');
    });
    // Both legs can now fill outside regular hours: the strategy setting decides (ADR 0049).
    expect(dayLimit.warnings).toEqual(['extended_hours', 'extended_hours']);

    const noExtended = context({
      accounts: new Map([
        [
          PAPER_ACCOUNT,
          {
            nickname: 'Paper',
            mode: 'paper',
            isActive: true,
            capabilities: { ...CAPS, extendedHours: false },
          },
        ],
      ]),
    });
    const demo = check((d) => {
      d.execution.marketHoursPolicy = 'extended_if_supported';
      d.entry.orders[0]!.orderType = 'limit';
      d.entry.orders[0]!.limitPrice = constant('50');
    }, noExtended);
    expect(demo.warnings).toContain('extended_hours_policy_waits');
    expect(demo.raw.warnings[0]!.message).toMatch(/doesn't trade extended hours/);
  });
});

describe('exit exposure', () => {
  it.each([
    ['buy', 'exit_opens_position'],
    ['sell_short', 'exit_opens_position'],
    ['buy_to_cover', 'exit_cover_without_short'],
  ] as const)('rejects an exit %s after a long entry', (side, code) => {
    expect(check((d) => (d.exit.orders[0]!.side = side)).errors).toEqual([code]);
  });

  it('rejects a sell after a short entry', () => {
    const { errors } = check((d) => (d.entry.orders[0]!.side = 'sell_short'));
    expect(errors).toEqual(['exit_sell_without_long']);
  });

  it('rejects closing an instrument Entry never opens', () => {
    expect(check((d) => (d.exit.orders[0]!.instrumentId = STOCK_B)).errors).toEqual([
      'exit_without_entry',
    ]);
  });

  it('rejects an exit larger than the entry', () => {
    expect(check((d) => (d.exit.orders[0]!.quantity.value = '11')).errors).toEqual([
      'exit_exceeds_position',
    ]);
    expect(check((d) => (d.exit.orders[0]!.side = 'close')).errors).toEqual([]);
  });
});

describe('execution and risk', () => {
  it('needs a leg order for sequential policies', () => {
    expect(check((d) => (d.execution.multiLegPolicy = 'sequential')).errors).toEqual([
      'invalid_leg_order',
    ]);
    expect(
      check((d) => {
        d.execution.multiLegPolicy = 'sequential';
        d.execution.legOrder = ['buy-a', 'sell-a'];
      }).errors,
    ).toEqual([]);
  });

  it('needs a cap for pyramiding', () => {
    expect(check((d) => (d.execution.reentry = { mode: 'pyramid' })).errors).toEqual([
      'pyramid_needs_cap',
    ]);
  });

  it('requires every confirmed risk limit', () => {
    const { raw } = check((d) => {
      delete d.risk.dailyLossLimit;
    });
    expect(raw.errors).toMatchObject([
      {
        code: 'missing_risk_limit',
        path: ['risk', 'dailyLossLimit'],
        message: 'Set the daily loss risk limit',
      },
    ]);
  });

  it('warns when one order may exceed the strategy exposure', () => {
    expect(check((d) => (d.risk.maxOrderNotional = '30000')).warnings).toEqual([
      'order_limit_above_exposure',
    ]);
  });
});

describe('back tests', () => {
  it('says nothing until back testing exists', () => {
    expect(check(() => undefined).warnings).toEqual([]);
  });

  it('warns when never tested or changed since', () => {
    expect(check(() => undefined, context({ backtest: null })).warnings).toEqual(['no_backtest']);
    expect(
      check(
        () => undefined,
        context({
          backtest: { definitionHash: 'old', completedAt: new Date() },
          definitionHash: 'new',
        }),
      ).warnings,
    ).toEqual(['stale_backtest']);
  });
});

describe('issue locations', () => {
  it('points at the leg and field', () => {
    const { raw } = check((d) => (d.exit.orders[0]!.instrumentId = STOCK_B));
    expect(raw.errors[0]).toMatchObject({
      nodeId: 'sell-a',
      path: ['exit', 'orders', 0, 'instrumentId'],
    });
    expect(STOCK_A).not.toBe(STOCK_B);
  });
});

describe('position values', () => {
  it('accepts a 5% take-profit in Exit on the instrument Entry buys', () => {
    expect(
      check((d) => {
        d.exit.condition.children = [comparison('tp', position('p1'), 'gte', constant('5'))];
      }),
    ).toMatchObject({ errors: [], warnings: [] });
  });

  it('accepts a limit Exit priced from the entry price', () => {
    const { errors } = check((d) => {
      d.exit.orders = [
        order('sell-a', {
          side: 'sell',
          orderType: 'limit',
          limitPrice: {
            kind: 'calc',
            id: 'lp',
            op: 'mul',
            args: [position('p1', { field: 'entry_price' }), constant('1.05')],
          },
        }),
      ];
    });
    expect(errors).toEqual([]);
  });

  it('rejects position values in Entry rules', () => {
    const { errors } = check((d) => {
      d.entry.condition.children = [comparison('e', position('p1'), 'gte', constant('5'))];
    });
    expect(errors).toContain('position_in_entry');
  });

  it('rejects a position in an instrument no Entry leg trades', () => {
    const { errors } = check((d) => {
      d.exit.condition.children = [
        comparison('tp', position('p1', { instrumentId: STOCK_B }), 'gte', constant('5')),
      ];
    });
    expect(errors).toContain('position_not_traded');
  });

  it('rejects a crossing on a position value', () => {
    const { errors } = check((d) => {
      d.exit.condition.children = [
        comparison('tp', position('p1'), 'crosses_above', constant('5')),
      ];
    });
    expect(errors).toContain('cross_on_position');
  });
});

describe('indicator-only instruments (v1.2 item 5)', () => {
  const VIX = '00000000-0000-4000-8000-000000000f1c';
  const withVix = () => {
    const ctx = context();
    const instruments = new Map(ctx.instruments);
    instruments.set(VIX, { symbol: 'VIX', assetClass: 'index', lotSize: '1', venue: 'CBOE' });
    return { ...ctx, instruments };
  };

  it('lets a condition read the VIX close on daily bars', () => {
    const r = check((d) => {
      d.entry.condition.children = [
        comparison('vix', market('vix-close', { instrumentId: VIX }), 'gt', constant('20')),
      ];
    }, withVix());
    expect(r.errors).toEqual([]);
  });

  it('refuses the VIX as a leg, saying why', () => {
    const r = check((d) => {
      d.entry.orders[0]!.instrumentId = VIX;
      for (const o of d.exit.orders) o.instrumentId = VIX;
    }, withVix());
    expect(new Set(r.errors)).toEqual(new Set(['instrument_not_tradable']));
    expect(r.raw.errors[0]?.message).toMatch(
      /VIX is an index: it can be watched in conditions but not traded/,
    );
  });

  it('refuses the VIX in a Selection-group universe', () => {
    const r = check((d) => {
      d.trade = {
        kind: 'group',
        universe: { type: 'list', instrumentIds: [STOCK_A, VIX] },
        ranking: {
          metric: 'return',
          params: {},
          direction: 'desc',
          count: { type: 'fixed', value: 1 },
        },
      };
      d.entry.orders[0]!.instrumentId = CONTEXT_INSTRUMENT_ID;
      for (const o of d.exit.orders) o.instrumentId = CONTEXT_INSTRUMENT_ID;
    }, withVix());
    expect(r.errors).toContain('instrument_not_tradable');
  });

  it('warns when a rule reads bars no feed serves, and not for 1- or 5-minute bars (N945)', () => {
    const reading = (interval: '1m' | '5m' | '15m' | '30m' | '4h' | '1w') =>
      check((d) => {
        d.entry.condition.children = [
          comparison('c', market('px', { instrumentId: STOCK_A, interval }), 'gt', constant('1')),
        ];
      });
    for (const i of ['15m', '30m', '4h', '1w'] as const)
      expect(reading(i).warnings).toContain('bars_unavailable');
    for (const i of ['1m', '5m'] as const)
      expect(reading(i).warnings).not.toContain('bars_unavailable');
  });

  it('asks for daily bars and the close, as CBOE has nothing else', () => {
    const hourly = check((d) => {
      d.entry.condition.children = [
        comparison(
          'vix',
          market('vix-close', { instrumentId: VIX, interval: '1h' }),
          'gt',
          constant('20'),
        ),
      ];
    }, withVix());
    expect(hourly.errors).toEqual(['index_daily_only']);
    const live = check((d) => {
      d.entry.condition.children = [
        comparison(
          'vix',
          market('vix-last', { instrumentId: VIX, field: 'last' }),
          'gt',
          constant('20'),
        ),
      ];
    }, withVix());
    expect(live.errors).toEqual(['index_daily_only']);
  });
});

describe('Strategy Lab simplification checks (ADR 0049)', () => {
  const selection = (d: StrategyDefinition) => {
    d.trade = {
      kind: 'group',
      universe: { type: 'list', instrumentIds: [STOCK_A, STOCK_B] },
      ranking: {
        metric: 'return',
        params: {},
        direction: 'desc',
        count: { type: 'fixed', value: 1 },
      },
    };
    d.entry.orders[0]!.instrumentId = CONTEXT_INSTRUMENT_ID;
    for (const o of d.exit.orders) o.instrumentId = CONTEXT_INSTRUMENT_ID;
    d.entry.condition.children = [comparison('gate', market('spy'), 'gt', constant('1'))];
    delete d.exit.trigger;
  };

  it('refuses a crossing that must stay true for confirmation bars', () => {
    const r = check((d) => (d.entry.trigger.confirmationBars = 2));
    expect(r.errors).toEqual(['cross_with_confirmation']);
    expect(r.raw.errors[0]!.path).toEqual(['entry', 'trigger', 'confirmationBars']);
    expect(check((d) => (d.entry.trigger.confirmationBars = 0)).errors).toEqual([]);
  });

  it('lets a group check "this stock" in Enter when, per candidate (ADR 0073)', () => {
    expect(check(selection).errors).toEqual([]);
    const thisStock = (d: StrategyDefinition) => {
      d.entry.condition.children = [
        comparison(
          'gate',
          market('this', { instrumentId: CONTEXT_INSTRUMENT_ID }),
          'gt',
          constant('1'),
        ),
      ];
    };
    expect(
      check((d) => {
        selection(d);
        thisStock(d);
      }).errors,
    ).toEqual([]);
    // Per-leg conditions (kept as saved) still check Enter when once for the strategy.
    const legs = check((d) => {
      d.entry.orders[0]!.legCondition = {
        kind: 'group',
        id: 'lc',
        op: 'and',
        negate: false,
        children: [comparison('lc1', market('lcm'), 'gt', constant('1'))],
      };
      delete d.exit.trigger;
      thisStock(d);
    });
    expect(legs.errors).toEqual(['context_in_gate']);
  });

  it('needs a holding limit for a group without a ranking (O147)', () => {
    const r = check((d) => {
      selection(d);
      if (d.trade.kind === 'group') delete d.trade.ranking;
    });
    expect(r.errors).toEqual(['group_needs_max_held']);
    expect(
      check((d) => {
        selection(d);
        if (d.trade.kind === 'group') delete d.trade.ranking;
        d.risk.maxInstrumentsHeld = 5;
      }).errors,
    ).toEqual([]);
  });

  it('allows "Left the group" only with a group', () => {
    const r = check((d) => {
      d.exit.rules = [{ kind: 'leftGroup', id: 'lg' }];
    });
    expect(r.errors).toEqual(['left_group_without_group']);
    expect(
      check((d) => {
        selection(d);
        d.exit.rules = [{ kind: 'leftGroup', id: 'lg' }];
      }).errors,
    ).toEqual([]);
  });

  it('refuses timed entries without conditions in a Selection group', () => {
    expect(
      check((d) => {
        selection(d);
        d.execution.timingOnly = true;
      }).errors,
    ).toEqual(['slots_timing_only']);
  });

  it('ranks "these legs", and warns when there is only one leg to choose from', () => {
    const r = check((d) => {
      d.entry.rankedLegs = {
        metric: 'return',
        params: {},
        direction: 'desc',
        count: { type: 'fixed', value: 1 },
      };
      delete d.exit.trigger;
    });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual(['legs_selection_one_leg']);
  });
});

describe('bracket execution (N1005, I3)', () => {
  const withBracket = (bracket: unknown) => ({ ...validDefinition(), bracket });
  const parses = (bracket: unknown) =>
    strategyDefinitionSchema.safeParse(withBracket(bracket)).success;

  it('is refused for paper and live with the reason, and parses as saved', () => {
    const r = check((d) => (d.bracket = bracketProfile('scale_out_trail')));
    expect(r.errors).toEqual(['bracket_backtest_only']);
    expect(r.raw.errors[0]!.message).toMatch(/back tests only: paper and live can't start/);
    const b = bracketProfile('frozen_stop');
    expect(strategyDefinitionSchema.parse(withBracket(b)).bracket).toEqual(b);
  });

  it('needs no Exit condition: the bracket has its own exits', () => {
    const r = check((d) => {
      d.exit.condition.children = [];
      d.bracket = bracketProfile('frozen_stop');
    });
    expect(r.errors).toEqual(['bracket_backtest_only']);
    expect(check((d) => (d.exit.condition.children = [])).errors).toContain('empty_condition');
  });

  it('leaves a strategy without it as it was (I1)', () => {
    const parsed = strategyDefinitionSchema.parse(validDefinition());
    expect('bracket' in parsed).toBe(false);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(strategyDefinitionSchema.parse(parsed)));
    expect(check(() => undefined)).toMatchObject({ errors: [], warnings: [] });
  });

  it('T01–T03 (frozen_stop) and T04–T05 (scale_out_trail) keep their different exits', () => {
    const fixed = bracketProfile('frozen_stop');
    const scale = bracketProfile('scale_out_trail');
    expect(fixed.protection).toEqual({
      initial: { kind: 'frozen_lowest_minus_atr', lowBars: 4, atrMultiple: '0.25' },
    });
    expect(scale.protection.profitTake).toEqual({ divisor: 3, atR: '2' });
    expect(scale.protection.trail).toEqual({
      kind: 'ema_minus_atr',
      emaBars: 20,
      atrMultiple: '0.25',
      activation: 'after_profit_take',
    });
    // Everything but the exits is the same.
    expect({ ...fixed, protection: null }).toEqual({ ...scale, protection: null });
    expect(fixed.scheduledExit).toEqual({ sessions: 20, at: 'before_close' });
    // Fresh objects each time: changing one copy never reaches another profile.
    scale.protection.profitTake!.atR = '3';
    expect(bracketProfile('scale_out_trail').protection.profitTake!.atR).toBe('2');
    expect(bracketProfile('frozen_stop').protection.profitTake).toBeUndefined();
    expect(parses(fixed) && parses(bracketProfile('scale_out_trail'))).toBe(true);
  });

  it('pins the five cost scenarios, whatever the app defaults are', () => {
    expect(bracketProfile('frozen_stop').costs).toEqual(BRACKET_COST_SCENARIOS.S1);
    expect(bracketProfile('frozen_stop', 'S4').costs).toEqual({
      commissionPerShare: '0.0035',
      commissionMin: '0',
      slippageBps: '5',
    });
    expect(Object.values(BRACKET_COST_SCENARIOS).map((c) => c.slippageBps)).toEqual([
      '0',
      '5',
      '10',
      '20',
      '5',
    ]);
  });

  it('refuses a trail without a profit-take to start it', () => {
    const b = bracketProfile('scale_out_trail');
    delete b.protection.profitTake;
    const r = strategyDefinitionSchema.safeParse(withBracket(b));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/needs a profit-take/);
  });

  it('refuses malformed, incomplete and unsupported settings', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- malformed on purpose
    type Loose = Record<string, any>;
    const bad: ((b: Loose) => void)[] = [
      (b) => (b.entry.maxEntryRatio = '1.2'),
      (b) => (b.entry.maxEntryRatio = 'x'),
      (b) => (b.entry.expiry = 'gtc'),
      (b) => (b.entry.minShares = 0),
      (b) => (b.sizing.riskPct = '0'),
      (b) => (b.sizing.riskPct = '11'),
      (b) => (b.sizing.basis = 'fill'),
      (b) => (b.protection.initial.kind = 'fixed_pct'),
      (b) => (b.protection.profitTake.divisor = 1),
      (b) => (b.protection.trail.activation = 'at_entry'),
      (b) => (b.scheduledExit.sessions = 0),
      (b) => (b.costs.slippageBps = '-1'),
      (b) => (b.costs.commissionMin = '1'), // PR 978 review: a minimum per fill isn't supported
      (b) => (b.costs.commissionMin = '0.01'),
      (b) => delete b.costs,
      (b) => delete b.scheduledExit,
      (b) => delete b.protection.initial,
      (b) => (b.costs.exchangeFee = '0.001'),
      (b) => (b.unknown = true),
    ];
    for (const edit of bad) {
      const b = structuredClone(bracketProfile('scale_out_trail')) as Loose;
      edit(b);
      expect(parses(b), edit.toString()).toBe(false);
    }
  });
});
