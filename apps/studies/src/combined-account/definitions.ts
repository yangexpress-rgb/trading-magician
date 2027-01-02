/**
 * Combined-account study of S00402, S00553 and S00548 over 2016-2024 (design v0.2, agreed by
 * the owner 20:40 NY Fri Jan 1 2027; Google Doc 1Gj02mXuN_DaJiPAYFLK-9mpNl4qbE9YJiy8JB0-XhJI).
 *
 * Everything here was fixed before the study read any run. Nothing changes after results.
 * 2025-2026 stay sealed: no run here reads past 2024-12-31.
 */

export type StrategyKey = 'S00402' | 'S00553' | 'S00548';
export type ReferenceKey = 'SPY' | 'TLT' | 'QQQ';

export const STUDY = {
  from: '2016-01-01',
  /** Last day read. The runs end on 2025-01-01, a holiday, so their last bar is this one. */
  to: '2024-12-31',
  sealedFrom: '2025-01-01',
  /** Slippage on the yearly rebalance, as on every trade in the runs. */
  rebalanceCostBps: 5,
} as const;

/** The three declared splits (section 3), shares of the account. */
export const SPLITS: Record<'A' | 'B' | 'C', Record<StrategyKey, number>> = {
  A: { S00402: 1 / 3, S00553: 1 / 3, S00548: 1 / 3 },
  B: { S00402: 0.44, S00553: 0.44, S00548: 0.12 },
  C: { S00402: 0.2, S00553: 0.2, S00548: 0.6 },
};

/** Answer 4: each strategy's share goes to the plain asset that stands for it. */
export const REFERENCE_FOR: Record<StrategyKey, ReferenceKey> = {
  S00402: 'SPY',
  S00553: 'TLT',
  S00548: 'QQQ',
};

/**
 * The stored back tests, in date order. S00402, S00548 and the holds run in three pieces
 * (the app takes an end date and a look-back), chained by return. S00553 runs in 18
 * half-years (5-minute runs are capped at 6 months).
 */
export const RUNS: {
  strategies: Record<StrategyKey, string[]>;
  s00553OneBp: string[];
  references: Record<ReferenceKey, string[]>;
} = {
  strategies: {
    S00402: [
      'd342e3f5-0372-472b-84d8-a3685ae3ba8a',
      '3b0fe9dc-2ba9-45c3-9f86-708cb01aa6ac',
      '4b19f307-bd5b-40e1-868d-5ecdb7bfc572',
    ],
    S00548: [
      '236de971-0423-4c04-9ea7-7a2fbe80b122',
      '664ee683-081c-4dc9-bfbe-d8966b35f66d',
      'b1d097d2-4345-4365-92ae-27ba44795aaf',
    ],
    S00553: [
      '9d91e55d-13bf-4e95-a92b-2480b1b5b362',
      '3181fe66-43ad-4def-b32c-1ec72027d3b8',
      '7cfb6dea-6513-4880-bf3b-ade112287823',
      '1f1c48c2-8e0a-40c1-8c76-b5341c0ae7eb',
      '73e078e6-f0e0-43e0-95c9-b97f465d905d',
      '6536952f-6629-48e4-890b-284f2dac14dc',
      'c8f028ea-df38-4b3a-9a66-1c8b6f6b14b9',
      '37f7152d-3e3b-4fed-9750-91f412739157',
      'be976fee-9a69-46b2-a383-40964c07a1e7',
      'f5b40e79-c439-4bce-9df3-c05b6d731827',
      '298cf422-aba9-49a9-8c47-2898b1f0c862',
      'c707227e-e5d1-4d89-809b-c7215c5121a5',
      '1bfe32b6-e289-44b5-9887-49d646a7df6d',
      '241b4e71-c994-46b9-a1ff-01895c492815',
      '046100c5-631f-4327-b369-4e4e4f5a3952',
      '85d2b9d5-cdbc-4769-8bad-044d7b114bb9',
      '58657d00-4fce-4ad4-bbfc-61c8e098c89d',
      'd8d800ed-048f-4485-b996-8c74a8c977f2',
    ],
  },
  /** Answer 3: S00553's existing 1 bp runs, a labelled side line only. */
  s00553OneBp: [
    'b93a0c7c-7d09-45fc-bbef-cdd9d023491d',
    'b1c89caf-7d27-4251-a79f-ef7694c2706e',
    '0d99ec3e-c533-4761-9a41-b9cc3f63e65d',
    'a7f24896-a8b2-46bd-8e99-38da32d83e5b',
    'aa7b9852-9236-4394-b2f5-e1aa5d98b289',
    '49551dfd-abae-4a93-be3a-d125fb3635a8',
    'f5402cb4-55b1-40d3-a967-5bde71eca45c',
    'bd0b8f41-9f83-4ee4-bc08-531e63d9e005',
    '4ccc9db8-9466-4edd-a841-c954a4471875',
    'a4ae5aac-a930-4fbe-a3ae-9112b3b8000b',
    '11060344-7732-43a3-9684-d1fc896004d9',
    '37b90cd2-8017-496d-87d9-4552be833f65',
    'd3d04035-e07e-47cf-8287-aee2ff6ea3a4',
    'aa8d64c5-dce3-4aea-86cb-7963872d3292',
    '9b4f729f-31dc-4d2e-82a1-5ba6ffc33b73',
    '296a0ad9-cb96-4c45-a522-64f06ab5a97a',
    'e0be179b-cc2c-4c59-b5e7-db3db221cd3f',
    '4d623629-c0ea-4114-aa62-40405c81d47e',
  ],
  references: {
    QQQ: [
      '91b2f50a-10de-458c-9192-85dfbc4ef5bb',
      '3a03366e-ef33-44eb-a092-19a600b5f3fd',
      '588764ff-13cf-4a93-9b52-dcad547427af',
    ],
    SPY: [
      '5908267b-c578-4e1b-8463-d3bac8dbea11',
      '016a4b59-6dd7-4276-8547-157f2c2bac44',
      'b651e7aa-5cb9-4241-ae87-4c5093807fe2',
    ],
    TLT: [
      '3ea21321-5d18-4f16-924b-6ca3b2a58133',
      'd3c13f86-c60a-4949-be09-71b1a72b678e',
      'bbb4eb65-c50c-4dce-a84f-375e61717404',
    ],
  },
};

/**
 * Answer 2, fixed before the run: rule 2 (shared cash for S00402 and S00553) runs only if at
 * least one split, under rule 1 with cash at 0%, has a higher return per unit of worst
 * drawdown over 2016-2024 than S00548 alone, both measured the same way.
 */
export const RULE2_TRIGGER =
  'Rule 2 runs only if split A, B or C (rule 1, cash at 0%) has a higher yearly compound return ÷ worst daily-close drawdown over 2016-2024 than S00548 alone.';

/**
 * The owner's own run of S00553 on 2025-26 in the app (four half-years, 5 bps),
 * given in his message of Jan 2 2027, 01:58 UTC. Shown beside its 2016-2024 sleeve
 * so the in-sample result is not read alone. This study never reads 2025-26:
 * the splits and the other strategies stay sealed.
 */
export const S00553_OUT_OF_SAMPLE_NOTE = [
  "> **Note, S00553 on 2025-26 (owner's run in the app, four half-years, 5 bps, not part of this study):**",
  '> H1 2025 +8.98%, H2 2025 +0.05%, H1 2026 -0.69%, H2 2026 -7.88%.',
  '> Roughly flat: the 2016-2024 result of the S00553 sleeve is not confirmed out of sample.',
].join('\n');
