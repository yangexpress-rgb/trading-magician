/**
 * IV gate range brief v0.1 §6 (N716): the two staging strategies the checks
 * name, their stored definitions as read from staging on 2026-12-13 with the
 * hash staging recorded for each version. S00188-ED "Sosnoff T5" has a
 * floor-only gate (at least 30, R1); S00172-ED has none (C4).
 */
export const S00188_STORED: unknown = {
  schemaVersion: 7,
  initialCapital: '100000',
  trade: {
    kind: 'assets',
  },
  entry: {
    condition: {
      kind: 'group',
      id: 'babf20fb-fc73-4a20-b7b0-9eee1e2c576d',
      op: 'and',
      negate: false,
      children: [],
    },
    trigger: {
      mode: 'while_true',
      cooldownBars: 0,
      confirmationBars: 0,
    },
    orders: [
      {
        id: 'wheel-put',
        legLabel: 'Sell put',
        instrumentId: '662d5866-4dea-4398-b706-a7b05ad6230e',
        accountId: '09744f79-2665-4456-b091-3f412b71a9b1',
        side: 'sell_short',
        quantity: {
          type: 'units',
          value: '1',
          rounding: 'down',
        },
        orderType: 'market',
        timeInForce: 'day',
        timing: {
          mode: 'immediate',
        },
        option: {
          right: 'put',
          strikeRule: {
            type: 'delta',
            delta: 0.16,
          },
          expiryRule: {
            targetDte: 45,
            minDte: 43,
          },
        },
      },
      {
        id: '9c7c1683-9560-4eb9-90bd-f8e9fb81b336',
        legLabel: 'Sell call',
        instrumentId: '662d5866-4dea-4398-b706-a7b05ad6230e',
        accountId: '09744f79-2665-4456-b091-3f412b71a9b1',
        side: 'sell_short',
        quantity: {
          type: 'units',
          value: '1',
          rounding: 'down',
        },
        orderType: 'market',
        timeInForce: 'day',
        timing: {
          mode: 'immediate',
        },
        option: {
          right: 'call',
          strikeRule: {
            type: 'delta',
            delta: 0.16,
          },
          expiryRule: {
            targetDte: 45,
            minDte: 43,
          },
        },
      },
    ],
    schedule: {
      which: 'first',
      bar: '30m',
      days: 'daily',
    },
  },
  exit: {
    condition: {
      kind: 'group',
      id: '9af222e4-e186-4140-bfb8-47ab11c30e15',
      op: 'and',
      negate: false,
      children: [],
    },
    trigger: {
      mode: 'while_true',
      cooldownBars: 0,
      confirmationBars: 0,
    },
    orders: [],
  },
  execution: {
    multiLegPolicy: 'concurrent',
    legTimeoutSec: 120,
    onLegFailure: 'cancel_remaining',
    entryMilestone: 'full_fill',
    reentry: {
      mode: 'single_cycle',
    },
    marketHoursPolicy: 'queue',
    holidayCalendar: 'NYSE',
    staleDataSec: 60,
  },
  risk: {
    maxOrderNotional: '20000',
    maxStrategyExposure: '20000',
    maxActiveOrders: 10,
    priceCollarPct: '5',
  },
  process: {
    units: 1,
    blocks: [
      {
        id: 'wheel-put',
        legs: ['wheel-put', '9c7c1683-9560-4eb9-90bd-f8e9fb81b336'],
        allowUndefinedRisk: true,
        ivGate: {
          minPercentile: 30,
        },
        exits: [
          {
            kind: 'optionTarget',
            id: 'wheel-put-target',
            pct: '50',
          },
          {
            kind: 'optionDte',
            id: 'wheel-put-dte',
            days: 21,
          },
        ],
        on: {
          expired: {
            kind: 'repeat',
          },
          assigned: {
            kind: 'end',
          },
          closedEarly: {
            kind: 'repeat',
          },
        },
      },
    ],
  },
};

/** Staging's definitionHash for S00188-ED version 1. */
export const S00188_HASH = '2548506758e1d3689feb99cfec3af40688f8223f332bb29bea6c101e2ccabc96';

export const S00172_STORED: unknown = {
  schemaVersion: 7,
  initialCapital: '50000',
  trade: {
    kind: 'assets',
  },
  entry: {
    condition: {
      kind: 'group',
      id: 'babf20fb-fc73-4a20-b7b0-9eee1e2c576d',
      op: 'and',
      negate: false,
      children: [],
    },
    trigger: {
      mode: 'while_true',
      cooldownBars: 0,
      confirmationBars: 0,
    },
    orders: [
      {
        id: 'wheel-put',
        legLabel: 'Sell put',
        instrumentId: '662d5866-4dea-4398-b706-a7b05ad6230e',
        accountId: '09744f79-2665-4456-b091-3f412b71a9b1',
        side: 'sell_short',
        quantity: {
          type: 'units',
          value: '1',
          rounding: 'down',
        },
        orderType: 'market',
        timeInForce: 'day',
        timing: {
          mode: 'immediate',
        },
        option: {
          right: 'put',
          strikeRule: {
            type: 'delta',
            delta: 0.15,
          },
          expiryRule: {
            targetDte: 14,
            minDte: 12,
          },
        },
      },
      {
        id: '9c7c1683-9560-4eb9-90bd-f8e9fb81b336',
        legLabel: 'Sell call',
        instrumentId: '662d5866-4dea-4398-b706-a7b05ad6230e',
        accountId: '09744f79-2665-4456-b091-3f412b71a9b1',
        side: 'sell_short',
        quantity: {
          type: 'units',
          value: '1',
          rounding: 'down',
        },
        orderType: 'market',
        timeInForce: 'day',
        timing: {
          mode: 'immediate',
        },
        option: {
          right: 'call',
          strikeRule: {
            type: 'delta',
            delta: 0.15,
          },
          expiryRule: {
            targetDte: 14,
            minDte: 12,
          },
        },
      },
    ],
    schedule: {
      which: 'first',
      bar: '30m',
      days: 'daily',
    },
  },
  exit: {
    condition: {
      kind: 'group',
      id: '9af222e4-e186-4140-bfb8-47ab11c30e15',
      op: 'and',
      negate: false,
      children: [],
    },
    trigger: {
      mode: 'while_true',
      cooldownBars: 0,
      confirmationBars: 0,
    },
    orders: [],
  },
  execution: {
    multiLegPolicy: 'concurrent',
    legTimeoutSec: 120,
    onLegFailure: 'cancel_remaining',
    entryMilestone: 'full_fill',
    reentry: {
      mode: 'single_cycle',
    },
    marketHoursPolicy: 'queue',
    holidayCalendar: 'NYSE',
    staleDataSec: 60,
  },
  risk: {
    maxOrderNotional: '20000',
    maxStrategyExposure: '20000',
    maxActiveOrders: 10,
    priceCollarPct: '5',
  },
  process: {
    units: 1,
    blocks: [
      {
        id: 'wheel-put',
        legs: ['wheel-put', '9c7c1683-9560-4eb9-90bd-f8e9fb81b336'],
        allowUndefinedRisk: true,
        exits: [
          {
            kind: 'optionStop',
            id: 'wheel-put-stop',
            multiple: '3',
          },
        ],
        on: {
          expired: {
            kind: 'repeat',
          },
          assigned: {
            kind: 'end',
          },
          closedEarly: {
            kind: 'repeat',
          },
        },
      },
    ],
  },
};

/** Staging's definitionHash for S00172-ED version 2. */
export const S00172_HASH = '6f1b7820b528607660ae23791b6df4c712d06576274d80a20bb3ddf9a186d732';
