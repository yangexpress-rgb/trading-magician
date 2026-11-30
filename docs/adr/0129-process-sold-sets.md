# ADR 0129: Sold leg sets in a process block

- **Status:** accepted. SS1 (definition, checks, editor) built; SS2 (runtime, view words,
  fixtures) built on 2026-11-30 after Yong's review of SS1.
- **Date:** 2026-11-29
- **Design refs:** N431, N432 (SS1); N433 to N436 (SS2); O292 to O297, O302, O303. "Sold leg sets in a process block: design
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

## SS2: the runtime (2026-11-30)

Yong gave SS2 its go on 2026-11-30 ("SS1 passes my review — SS2 has its go"). Built as accepted
above, with these details:

- **Start guard removed (O297 closed).** `process_sold_set_start` and the worker's guard are gone.
- **One order (N433, O292).** The decision opens a sold set through O2's combo path
  (`placeComboLeg`), every leg intent keyed to its leg and the pass's sale number, with the
  contracts the planner sized on (`resolvedLegs`). A whole set closes the same way
  (`closeProcessSet`): one multi-leg order at the net mid, whatever the spread, as a safety close
  goes, each leg's intent carrying the reason. If the broker refuses it, or it is not filled after
  its one re-price, the process closes that unit's legs one by one, short legs first. The combo
  record is marked `process`, so O2's underlying-wide leg-by-leg close never runs for it.
- **Before expiry (N433, O293).** From 15:00 on expiry day the set closes as one order; from 15:00
  the session before, it closes while a short leg is within 2% of the price. Both read
  "Closed before expiry", which counts as Expired for a sold leg as for a bought one.
- **Exits (O296).** The profit target nets the legs (`setPosition` with signs): a set that took a
  credit reads as sold, its credit against what closing every leg costs now; a debit set reads as
  bought. The roll closes the whole set as one order on its block's days, only while every short
  leg is out of the money; the block opens it again, no outcome.
- **The outcome and the break (N434, O294, O295).** `resolveSoldSet` reads each leg's place. A leg
  assigned marks the track `broken` with the shares to settle (+100 per put unless the block holds
  them, −100 per call) and the lots it keeps (+1 per put on Hold). Each pass in the regular session
  then places one market share order for what is left to settle (an Entry share order of the
  block, so its fill is the block's share trade) and closes the set's remaining legs, short legs
  first. Assigned fires once no leg is held and the shares are settled; the unit takes its lots
  and moves on `on.assigned`. The day's decision waits while any of this was placed in the pass.
- **Cash and cover (N435).** Sizing resolves the set first, then reserves its buying power per
  unit (`comboBuyingPower`; on Hold, at least each short put's strike × 100). A unit the cash
  can't cover waits with a Why line ("sold 1 set of 2: cash available of $450.00 covers 1 at the
  set's reserve of $300.00 each"); an open set keeps its reserve in the cash until it closes. A
  set's short legs are left out of the calls and puts the lots, the cover rule and the put cash
  count (`wheelBook`'s `inSets`), and shares a broken set still settles are not lots.
- **Attribution.** Share fills keep a signed average cost, so buying back a call's shares realises
  the strike less the fill, and selling a put's shares the fill less the strike.
- **Words (N436).** The run view's wait line for a broken set: "A leg of the set was assigned: the
  rest of the set closes, short legs first, and the 100 shares it delivered are sold" (or "taken
  are bought back", or "kept as the unit's lot"); for a set closing as one order, "Closing the set
  as one order: …".
- **Worker pass order.** When the pass reads new fills from the broker, it reloads the run before
  the assignment check, so a short bought back and shares traded in the same pass are never read
  as a new assignment.

## Consequences

- The Wheel preset, single Sell and Buy blocks, bought sets (O290 and D4) and Asset blocks are
  unchanged. AF8 now reads its naked put as `process_set_naked_put`.
- SS2's fixtures are the worker suite `process-sold-sets.test.ts` (SF1 to SF7, SF9 to SF11) and the
  domain suite of the same name (SF8 and the outcome, sizing, target and attribution rules). SF12 is
  every other suite, unchanged.
- Shares are settled every pass in the regular session, not behind the decision's wait for the
<<<<<<< HEAD
  broker's assignment record (F7, O302). Yong accepted this on 2026-11-30: the F7 wait still
  gates new decisions against an unconfirmed assignment.
- A set left in the money on both legs at expiry is not handled: the app does not infer a bought
  leg's exercise, so reconciliation pauses the run, as it does for any bought contract left in the
  money (O303). The closes before expiry exist so this is rare. Yong accepted this on 2026-11-30 as
  a known gap for paper; exercise inference is owed before any live-money use.
=======
  broker's assignment record (F7, O302).
- A set left in the money on both legs at expiry is not handled: the app does not infer a bought
  leg's exercise, so reconciliation pauses the run, as it does for any bought contract left in the
  money (O303). The closes before expiry exist so this is rare.
>>>>>>> 887cfd24c7fa41d99bf64fb4e44d1defa6ce4c46
