# ADR 0147: The decision behind a state-machine order, on its details

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N523; migration 0141. Muse's note v0.1 "Show the 'why' in live order Details"
  (2026-12-02) and Claude's review of it (2026-12-03, Drive), built as Yong chose: the display and
  storing the Start decision's row and values. Builds on ADR 0124 (state-machine runs) and O-026.

## Context

A state machine's rebalance orders have no entry or exit legs, so the details' Source rule showed
"Entry conditions —" and "Trigger —" (O-026 only stopped it throwing). The decision behind each
order is stored: `strategy_transition` keeps, per switch, the close, the states, the winning row
and that row's checks with the values compared, and every order of the transition carries its
cycle. But a Start transition kept no row and no values (`rowId` null, `why` empty): the replay
that chose the starting state kept only the dates and states of its switches. S00099-AD's and
S00107-AD's Dec 2 SQQQ buys were round 2 of such Start rebalances, so there was nothing to show.

## Decision

1. **Read, don't recompute.** Order details of a state-machine order (strategy version form
   `state_machine`, placed by the strategy, not a flatten) carry `decision`: the machine of the
   order's own version and the transition whose `cycle_id` is the order's cycle, as stored.
2. **The dialog's rows** replace Leg/conditions/trigger with: Leg, Decided ("At the Nov 30, 2026
   close", plus ", when Start was confirmed" for Start), State (from → to, or "Start in X"), Rule
   ("Row N (label)", or for Start how the replay entered X), Round ("2 of 2: the earlier round did
   not finish the rebalance"), Outcome, then the row's values read at that close. The value lines
   are the run view's (`CheckLines`, shared with `WhyLines`), so the two screens agree.
3. **Start records how the replay entered its state.** Run state keeps the newest switch with its
   row and checks (`machine.entered`); the Start transition copies it into new columns
   `entered_on`, `entered_from_state_id`, `entered_row_id`, `entered_why`. With no switch yet the
   row is null and the date is the replay's first day (the fallback state). Only the newest switch
   is kept, so run state doesn't grow with history.
4. **Older records say what they lack.** A Start row written before this has `entered_on` null and
   reads "Not recorded"; an order with no transition on its cycle reads "Not recorded" too. The
   run view's Start lines and Transitions table use the same wording.

## Consequences

- Leg-based orders' details are unchanged.
- Runs started before this keep their empty Start record; a new run (Stop, then Start) records it.
- The time of the deciding close is not stored; the details show the session date only.
- "Stay" closes and rows above the winner are still not stored (not needed to explain an order).
