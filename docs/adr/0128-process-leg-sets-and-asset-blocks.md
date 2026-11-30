# ADR 0128: Options processes, leg sets and Asset blocks

- **Status:** accepted (built in one phase before P3, after Yong's review of P2). Amended by
  ADR 0129 (sold sets).
- **Date:** 2026-11-29
- **Design refs:** N424 to N428; O286 to O290; migration 0127. Yong's "Options Processes,
  Amendment: Multi-Leg Blocks and Asset Blocks" v0.1, reviewed 2026-11-29. Yong accepted the
  review the same day: D1 including the AF4 rewrite, D2 to D5, with two pins (AF6 stays as a
  regression test of the composition, and the D4 partial-fill handling is stated precisely).
  Amends ADR 0127.

## Context

ADR 0127 made each block one options leg. The amendment asks for two more kinds of step:

- a **leg set**, a Buy block of up to 4 options legs opened and closed together (a straddle,
  a strangle), and
- an **Asset block**, which buys one 100-share lot for the unit or sells what the unit holds,
  at market, so a process can clean up an assignment, leave a wheel at a call's expiry, or
  run a buy-write loop with no put phase.

## Decision

- **Leg sets (N424).** A block gets `legs: string[]`, the ids of its Entry legs, its own id
  first; absent reads as `[block.id]`, so every saved definition loads unchanged (no data
  migration). Validation adds:
  - `process_set_sell`: a set of 2 or more legs is Buy-only (A1);
  - `process_set_expiry`: every leg has the first leg's expiry rule;
  - `process_set_leg`, `process_set_size`, `process_leg_twice`: the first leg is the block's
    own, each leg is listed once, belongs to one block, and a set has at most 4 legs.
    These stand in for the combo checks (`options_combo_*`), which processes still skip.
    A set's outcomes are the Buy outcomes, Expired and Closed early. The straddle is two legs at
    the money (`atm`), as the editor's help text says.
- **A set on paper (N425).**
  - Every leg of a set goes at one attempt, each as its own options order (O290); each leg's
    fills make its own sale record, kept under the block (`wheel_sale.block_id` is the block,
    the record also keeps its leg).
  - The set's outcome comes once every leg's place has closed: Closed early if any leg was
    sold early, else Expired. A roll of the set is no outcome (C3, D3: every leg rolls on the
    same day, since the set shares one expiry).
  - Exits read the set (A2): the profit target on the legs' combined value (what they cost
    against their mids now), close-before-expiry on the shared expiry; either closes every
    leg. A bought leg's standard expiry-day close applies to each leg.
  - **A set that fills only partly (D4, O288).** The filled legs are held. The legs that didn't
    fill are named on the unit's track (`open.topUp`) and placed again at the next decision,
    on the expiry the held legs have, before anything new, and each topped-up leg records its
    own attempt (`open.legs`). No outcome fires and no exit is taken while the set is not
    whole; the expiry-day close still applies. If every filled leg closes before the set is
    whole, the set never opened whole: the unit stays and the block opens the set again.
- **Asset blocks (N426).** A block of `kind: 'asset'` whose leg, keyed by the block's id, is a
  share order on the process's own underlying, side `buy` or `sell`; its one outcome is
  `filled` ("When the shares are bought", "When the shares are sold"). A process has at least
  one options block (`process_no_option_block`, B1). An Asset block sets no exits, legs or
  cost floor. The Entry-side check that a leg opens is set aside for an Asset Sell's leg.
  New warnings: an Asset Sell that can be reached holding nothing completes at once; an Asset
  Buy that can be reached holding a lot can wait for cash.
- **The lot ledger and the Asset rules (N427, D1, O286).** Each track keeps `lots`: +1 when its
  sold put is assigned or its Asset Buy fills, −1 when its call is called away; its Asset
  Sell sells all of them. Tracks from before the amendment get theirs from the book
  (`withLots`). At the daily decision, behind every gate a decision has (F7 among them, D2):
  - a unit at an Asset Sell holding no lots completes at once, Filled, "held no shares;
    nothing to sell", and its next block acts in the same pass (B3);
  - an Asset Sell sells the unit's own lots, only while the unencumbered shares (shares held −
    100 × short calls open, less this pass's other sales) cover them. Under the ledger this
    can't bind; it stays as the safety check, tested in the domain suite (`sizeAssets`);
  - an Asset Buy buys one lot when the G3 cash left after the options blocks covers 100 shares
    at the price plus the app's 5 bps slippage (D5), never a part lot; the units at the block
    take the cash in the order they reached it (O289);
  - a Sell Call block sells a call only for a unit that holds a lot of its own.
    Each order is an Entry share order at market, keyed by the block and the pass's sale
    counter, through the share path's intent, risk check and submit. A market order that fills
    partly keeps the block current; the remainder goes at the next decision, and Filled comes
    once the unit's whole lot has moved (D5).
- **Records and attribution (N428).** No new table. An Asset block's fills are the run's Entry
  share fills; `assetTradesFromFills` rebuilds them, each Asset Sell with its fill less the
  shares' average cost just before, net of fees. The attribution gains `assetTrades`, in the
  total. Every move is a `strategy_transition` row as before; migration 0127 widens its
  outcome check with `filled`. A Buy fill moves the shares' average cost, so a later cost
  floor reads it; with U > 1 the floor reads the average cost of every share held (O289).
- **Editor.** The Action select adds "Buy shares" and "Sell all shares"; a Buy block can add a
  call or put leg (up to 4), each with its strike rule on Leg 1's expiry; switching a set to
  Sell drops its other legs (`changeBlockAction`).

## Consequences

- P3 renders leg sets, Asset blocks and share fills in the Process section and the sales
  table, with the Asset trades line.
- Short combos as blocks, limit prices on Asset blocks, strike-linking and quantities other
  than the unit lot stay out of scope (the amendment's own list).
