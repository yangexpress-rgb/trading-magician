# ADR 0193: Options process back tests record the values they decided on (E1)

- **Status:** accepted
- **Date:** 2026-12-11
- **Design refs:** N703. Options back test results brief v0.1 (cycle follow-through), Yong's P0
  acceptance and E1 approval (2026-12-11): recording only, sequenced after P1 (ADR 0192) and before
  P2. Follows the stored-readings pattern of ADR 0184 (N668 option exit checks). Builds on ADR 0132.

## Context

The contract and underlying bars a process back test reads are fetched during the run and not kept,
so the stored result could not show the underlying close at a decision, the delta a leg was picked
at, or what each day's exit check read. P0 marked these "not available".

## Decision

1. **Recording only.** `simulateProcess` writes `process.readings` beside the timeline. Nothing in
   the engine reads it back: picks, sizing, exits, fills and metrics are unchanged, and the engine
   version stays `process@1`. No migration (the result is jsonb).
2. **Entries:** one per order group placed at a decision, keyed by the cycle number its fills carry:
   decision date, the underlying close the pick and sizing read, the count, a sold set's reserve per
   set as sized at the decision, and per leg its symbol, side, calendar days to expiry, its last close
   on or before the decision, and the delta the delta rule picked it at (`pickContract` now returns
   the delta it read; null for legs whose strike rule isn't delta).
3. **Exit checks:** one per open cycle per session it is held at the close, after the expiry step,
   on the same closes the exits read: underlying close, calendar DTE, the set's side, opening price
   and price now per share (null while a leg has no close), each leg's close, the nearest short
   strike's signed distance from the close in % of the close (+ out of the money, − in the money), and what fired (profit target, DTE rule,
   stop, the 2% rule) or nothing. Closest approach is the smallest distance across a cycle's checks.
4. **Historical runs** have no `readings`; the page shows "—" for these values (`cycleReadings`
   returns null). Display is P2.

## Amendment (2026-12-11, N705)

5. **Expiry-day close.** Approved by Yong as a follow-on: `readings.expiries` holds, once per cycle
   still held at its expiry day's close, the underlying close the expiry step read (the sold set's
   buy-back, a bought leg's settlement, an assignment's moneyness). The story's Disposed beat states
   it against each strike. Runs recorded before it have no `expiries` and read "—".
