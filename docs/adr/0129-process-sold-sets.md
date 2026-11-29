# ADR 0129: Sold leg sets in a process block

- **Status:** accepted. SS1 (definition, checks, editor) built; SS2 (runtime) to follow, after
  Yong's review of SS1.
- **Date:** 2026-11-29
- **Design refs:** N431, N432 (SS1); O292 to O297. "Sold leg sets in a process block: design
  review v0.1" (2026-11-29), accepted by Yong the same day: D1 to D5 as proposed, migration 0128
  skipped (no new notice kind). Amends ADR 0128.

## Context

ADR 0128 made a leg set Buy-only (A1). That was the amendment brief's scope, not a system limit.
Yong asked for sold sets, such as a credit spread or an iron condor, in a block the same way as
bought ones. The hard case is a short leg assigned on its own, mid-set, while the other legs are
still open.

## Decision

- **Shapes (D4, N431).** A set of 2 to 4 legs may mix bought and sold legs.
  - **Defined risk only:** for each right, the set sells no more legs than it buys. Each leg is one
    contract per unit, so this is O2's `comboStructureProblem` rule.
  - The errors are `process_set_naked_call` and `process_set_naked_put`. They replace
    `process_set_sell`. A naked short belongs on its own Sell block, as before.
  - Every leg keeps the first leg's expiry rule (`process_set_expiry`).
  - A sold set's legs need options level 3 (spreads), checked by `options_level`.
  - Its outcomes are Expired, Assigned and Closed early, in words: "When the legs reach expiry",
    "When a leg is assigned", "When the legs are closed early". A bought set keeps its two.
- **Assigned put shares (D1, N432).** A sold set has a choice, `assignedShares`:
  - `sell`, the default: the shares an assigned put delivers are sold at market with the rest of
    the set;
  - `hold`: they are kept as the unit's lot. The set's cash check then reserves strike × 100 for
    each short put (SS2).
  - The choice is set on sold sets only (`process_assigned_shares`).
  - `processReach` counts a held lot after Assigned, so the C2 and C4 warnings read it.
- **Editor.** Every options block can add legs, each with its own Buy or Sell select. Changing
  Leg 1's action keeps the other legs; only an Asset block drops them. Assigned appears wherever a
  leg is sold and goes when none is (`fitBlock`). The cost floor stays on a single Sell Call
  block. A sold set with a put shows "When a sold put is assigned", and the help text says what a
  sold set is.
- **Start guard (O297, SS1).** A process with a sold set saves, but can't start until SS2
  (`process_sold_set_start`, which blocks Start as errors do under O282). The worker's process
  pass also opens nothing for such a run.
- **Accepted for SS2.**
  - O292: a sold set opens and closes as one multi-leg order, through O2's combo path, so it is
    never half filled. That is deliberately the opposite of O290: a half-filled sold set could
    leave a naked short standing.
  - O293: a sold set takes the expiry-day and day-early closes, so it is assigned only early.
    Holding through expiry stays a single-leg behaviour.
  - O294: a set ends once every leg has. Assigned wins over Closed early, which wins over Expired.
    An assigned leg breaks the set: the next pass closes the rest, short legs first, and the unit
    moves on Assigned once the set is closed and the shares are settled.
  - O295: shares an assigned call delivers are always bought back; a process never holds short
    stock.
  - O296: a sold set's profit target reads the credit captured on all its legs, and a whole set
    rolls only while its short legs are out of the money. A broken set never rolls.
  - G3 cash reserves the full width × 100 for each unit's set (O241). A set's short call does not
    use the unit's lots.

## Consequences

- The Wheel preset, single Sell and Buy blocks, bought sets (O290 and D4) and Asset blocks are
  unchanged. AF8 now reads its naked put as `process_set_naked_put`.
- SS2 builds the runtime and the worker fixtures SF1 to SF12, with N433 to N436.
