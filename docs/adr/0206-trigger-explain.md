# ADR 0206: Trigger events store why they came out as they did

- **Status:** accepted
- **Date:** 2026-12-17
- **Design refs:** N742. Yong's request of 2026-12-17 (S00163-SD XYL exit, Dec 16 close). Builds
  on §8.2 trigger events, N657 (exit checks list) and N523 (machine order decisions).

## Context

`trigger_event.values` is a bare `{expression id: value}` map and the order drawer listed it as
"Value <uuid> 9.13…". On S00163's XYL exit the two rows were off best close since entry % = +9.13
(the condition that fired, ≥ 8) and Gain % = −9.13, with no labels: the panel invited the opposite
reading.

## Decision

1. **Store the explanation at evaluation.** New nullable `trigger_event.detail` (migration 0174), a
   `TriggerExplain` (`@tm/domain/trigger-explain`): the condition's truth, one leaf per comparison
   (measure words as `describeExpr`, with "this instrument" named; reading; operator; what the
   right side says and read; met), and the anchors of each holding a position measure reads (side,
   quantity, entry price and first fill time, best close, checked close and its bar end, the mark
   Gain % reads, days and minutes held, ATR and expected move at entry). A selection run whose Entry
   reads "this stock" keeps one per selected member under `byInstrument`. `values` is unchanged, so
   the exit checks list and options readers keep working.
2. **The drawer shows the reason.** Verdict line, one row per condition with Fired / Met / Not met /
   Unknown and the calculation for position measures, percentages to 2 decimals, the times as a
   sub-line, raw ids and values in a collapsed Advanced layer.
3. **Older events.** The server joins `values` to the order's version by expression id (plain
   comparisons are re-decided from the readings; crossings stay unknown). An old exit check borrows
   the cycle's kept closes and days held only when it is the cycle's `exit_trigger_event_id` (the
   engine stops updating them once the cycle leaves `open`); the entry price is the cycle's Entry
   fills. Nothing is recomputed from market data.
4. Source rule's Trigger row on an exit with no trigger mode says it is the Exit check.

## Consequences

Each trigger event row grows by its explanation (a few hundred bytes per comparison). Options
process events keep `detail` null and the drawer shows their result and raw readings only.
