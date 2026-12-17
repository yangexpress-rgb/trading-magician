# ADR 0207: Orders decided on a close record that close as their reference price

- **Status:** accepted
- **Date:** 2026-12-17
- **Design refs:** N743. Yong's decision of 2026-12-17 (option A) after the S00163-SD XYL exit of
  Dec 16. Builds on N459 (open price re-check), N686 (open batch) and N742 (order reasons).

## Context

An order's `reference_price` was the feed's latest trade (else the midpoint) at the moment its
intent was recorded. For an order decided at the 4:05 PM close check that is a print after the
bell: S00163's XYL exit read the Dec 16 close of $90.79 but recorded $91.80, a late print above the
day's whole regular-session range ($90.24 to $91.78). The order drawer showed $91.80 as if it were
the price the decision was made on.

## Decision

1. **The decision close is the reference.** An order recorded while the regular session is closed,
   on the evening of the session's close, and not sent in extended hours, records that session's
   daily close as `reference_price`: the pass's own daily bar when it holds that session, else one
   `1d` bar read from the run's feed (10 s limit). If the close can't be read the order keeps the
   last trade, as before.
2. **The last trade stays, labelled.** New nullable `order_intent.reference_detail` (migration 0175) `{basis: 'session_close', session, lastTrade: {price, at}}`. The drawer shows "Reference
   price: $X · Dec 16 close, the price the decision was made on" and, beneath it, "Last trade at
   decision: $Y at <time>".
3. **Unchanged.** Orders recorded in the session, extended-hours orders, and Entries recorded the
   next morning (an Entry that waited for a session price and joined the pre-open batch keeps the
   pre-open quote it waited for). The pre-trade size check at recording still reads the feed's
   latest price, and the open re-check (N459) is unchanged. Orders recorded before this keep their
   stored reference and show it as before.

## Amendment (2026-12-17, N754)

State-machine rebalance orders placed after the bell (decided on the day's close, sent overnight
as day orders) record the decision close the same way, with the last trade in `reference_detail`
(Yong's choice after the first staging check showed S00096-AD SQQQ and S00069-AD QQQ still carried
the last trade). `decisionCloseOf` moved to `apps/worker/src/decision-close.ts`, shared by both
paths. No migration.

## Consequences

The open batch's collar and account risk's pending-entry gross read the stored reference, so for
held orders they now anchor on the decision close rather than an after-hours print. One extra bar
read per held order only when the pass's bars don't already hold that close.
