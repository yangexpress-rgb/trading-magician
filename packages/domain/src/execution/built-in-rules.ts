/**
 * The behaviours that stay in code (error rules brief v0.2 §9 group 3; step 0
 * inventory items 3.1–3.11, approved 2026-12-05). They are not editable rules,
 * but Settings lists them beside the configurable ones as read-only built-ins,
 * with their fixed terms in words (§3), so every incident's source is in one
 * place (N612, ADR 0162).
 */
export interface BuiltInRule {
  key: string;
  name: string;
  scope: 'account' | 'run' | 'system';
  /** What it watches and does, with its fixed thresholds, in plain words. */
  terms: string;
  /** Why it is code, not a rule. */
  why: string;
}

export const BUILT_IN_RULES: readonly BuiltInRule[] = [
  {
    key: 'repeated_rejects',
    name: 'Paused after repeated rejected orders',
    scope: 'run',
    terms:
      'Pauses a run after 3 of its orders are rejected in a row. Refusals for capacity, for no price and holds on entries do not count, nor a day with an options retry still pending.',
    why: 'A counter over the run’s orders, not a reading.',
  },
  {
    key: 'reject_retry',
    name: 'Retry at the next open after rejects',
    scope: 'run',
    terms:
      'A run paused for rejects is tried again at the next open, at most 2 times in a row with no fill in between; then it stays paused with one notice.',
    why: 'A resume policy.',
  },
  {
    key: 'auto_resume',
    name: 'Resume on its own after an outage',
    scope: 'run',
    terms:
      'After a broker, price or reconciliation pause, a run resumes once things are healthy for 30 s, waiting 1, then 3, then 10 minutes between tries, at most 3 times a day.',
    why: 'A resume policy.',
  },
  {
    key: 'reconciliation_mismatch',
    name: 'Orders or positions do not match the broker',
    scope: 'run',
    terms:
      'Every 60 s the app’s orders and positions are compared with the broker’s. An order the broker can’t find for 60 s, or that hears nothing for 10 minutes, pauses the runs it affects; a clean comparison resumes them.',
    why: 'A comparison of two records.',
  },
  {
    key: 'assignment_unconfirmed',
    name: 'Wheel assignment not confirmed by the broker',
    scope: 'run',
    terms:
      'If an assignment the app expected is still missing from the broker’s activity after the next full session, the Wheel pauses.',
    why: 'A comparison of two records.',
  },
  {
    key: 'account_buying_power',
    name: 'The broker refused an order for buying power',
    scope: 'account',
    terms: 'Each refusal is listed on the account for the day it happened.',
    why: 'An event from one order, not a reading.',
  },
  {
    key: 'safety_close',
    name: 'Safety close',
    scope: 'run',
    terms:
      'Logged after a strategy’s own safety action closes positions: a whole-strategy trailing stop, flatten at session end, a failed leg, option expiry, assignment, dividend or roll.',
    why: 'An action the strategy defines.',
  },
  {
    key: 'strategy_loss_stop',
    name: 'A strategy reached its own loss limit',
    scope: 'run',
    terms:
      'When a run reaches its strategy’s daily loss limit or maximum drawdown, it stops new entries; exits keep running. Logged once a day, with no banner.',
    why: 'The limits are part of each strategy’s risk settings.',
  },
  {
    key: 'account_kill_switch',
    name: 'Account kill switch',
    scope: 'account',
    terms:
      'A person turns it on: every run on the account pauses and its working orders are canceled until a person releases it.',
    why: 'A switch a person throws.',
  },
  {
    key: 'kill_switch',
    name: 'Kill switch for all trading',
    scope: 'system',
    terms: 'A person turns it on: all their runs stop sending new orders until it is released.',
    why: 'A switch a person throws.',
  },
  {
    key: 'feed_failover',
    name: 'Prices moved to a backup feed',
    scope: 'account',
    terms:
      'When the primary price feed is stale for 60 s, prices move to the next feed, and back after the primary is healthy for 5 minutes. Logged each way.',
    why: 'An automatic switch, not an error.',
  },
  {
    key: 'entry_not_taken',
    name: 'An Entry the strategy decided was not taken',
    scope: 'run',
    terms:
      'When the broker refuses an Entry order as it is sent, the run gets one incident naming the broker’s reason and the cycle is noted "Decided, not taken". A refusal as a potential wash trade (an opposite order in the symbol still working on the account) is sent again each pass for up to 15 minutes first.',
    why: 'A broker answer about one order, not a reading.',
  },
  {
    key: 'open_batch_miss',
    name: 'An order at the open was not filled in full',
    scope: 'run',
    terms:
      'When a run’s order held for the account’s open batch ends expired or canceled at the broker short of its quantity, the run gets one incident and what was left is sent once more as a market day order (one-way orders once the broker reports the end, by 9:45 AM ET; netted orders once the batch is booked, by 10:00 AM ET). The incident closes when the resend fills; if the resend also falls short, nothing more is sent.',
    why: 'A broker answer about one order, not a reading.',
  },
];
