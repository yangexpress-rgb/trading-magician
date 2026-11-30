# ADR 0127: Options processes, the Wheel generalized

- **Status:** accepted (P1, P2 and P3 built; P3 awaits Yong's review). Amended by ADR 0128
  (leg sets and Asset blocks).
- **Date:** 2026-11-29
- **Design refs:** N417 to N419 (P1); O282 to O283. Yong's brief "The Wheel, Generalized:
  User-Defined Execution Processes" v0.1, reviewed 2026-11-29. Yong accepted the review the
  same day ("Go — build it, in your P1 → P2 → P3 order"), chose C1 A (one current block per
  unit), and accepted C2 to C4. Amends ADR 0126.

## Context

The Wheel (ADR 0126) let people tune its two legs (strike, expiry, units, cost floor), but
the flow between them was fixed in code: sell puts, sell calls after an assignment, sell
puts again after a call-away. The brief asks for that flow to be set up by the person: a
list of blocks, each one options step (Sell or Buy, Put or Call), and where each block's
outcome leads. The Wheel becomes the preset of this machine.

## Decision

- **The definition (N417).** `definition.wheel` becomes `definition.process`:
  `{ units, blocks: [{ id, name?, costFloor?, exits?, on: { expired, assigned?, closedEarly } }] }`.
  - At most 6 blocks.
  - Each block's leg stays in `entry.orders` under the block's id. The leg's side
    (`sell_short` or `buy`) is the action, its option right is the kind, and its strike and
    expiry rules are the block's. The leg fields, the options checks and the strategy type
    (ADR 0126 §12) keep working unchanged.
  - A target is `repeat`, `end` or `block` with a block id.
  - `assigned` is set on Sell blocks only: a sold put assigned, or a sold call called away.
  - Exits (`optionTarget`, `optionDte`, `optionRoll`) move from the strategy-wide
    `exit.rules` onto each block. A process has no strategy-wide exit rules.
- **Schema 7.** `migrateV6` reads a stored Wheel as the preset with its saved values:
  - Block 1 is the sold put and Block 2 the sold call.
  - Assigned moves between them, and Expired and Closed early repeat.
  - The cost floor sits on Block 2.
  - A saved roll moves onto both blocks.
  - Its migration note's effect is `same`. There is no data migration; S00075-ED opens
    unchanged.
- **Checks (N418).** `checkProcess` adds the process's own checks to the Wheel's
  process-wide ones (no Exit legs, one stock or ETF, no trailing stop, no session flatten,
  a regular-session decision time).
  - Errors: every outcome of a block has a target; no target leads to a removed block; the
    cost floor only on a Sell Call block; each exit set once; every Entry leg belongs to a
    block; one underlying; one account.
  - Warnings, from `processReach`, which walks every path a unit can take while tracking
    whether it holds shares (options only, so shares arrive only on a sold put's
    assignment and leave only on a sold call's call-away):
    - End reached while still holding shares (C2).
    - A Sell Call block reached with no shares (C4, PF5).
    - A Sell Put block reached holding shares (C4).
- **The editor (N419).** The Lab form shows the process as a vertical list of block cards:
  - Each card has an optional name, Action (Sell or Buy), Kind (Put or Call), the strike
    and expiry pickers, and the cost floor on Sell Call blocks.
  - Where each outcome leads is always visible, in sentences, with a list holding the other
    blocks, "Repeat this block" and "End the process".
  - Quantity and exits sit in a collapsed "Quantity and exits" layer.
  - Buttons add a block (up to 6), remove one (not the last) and move a block up or down.
  - The process's errors and warnings show on the card they concern.
  - The title says "The Wheel" while the process has the preset's shape, and "Options
    process" otherwise.
  - New strategy offers "An options process (Wheel preset)". (Since ADR 0131, N442: "An options
    process", with "For options trading" under it.)
  - The roll's label says "Days before expiry": it counts calendar days, as the rule always
    has. The old "Trading days" label was wrong.
- **P1 Start guard (O283).** Until the process runtime lands in P2, only a process in the
  Wheel's shape can start. That means two Sell blocks (put, then call), Assigned moving
  between them, the other outcomes repeating, and rolls as the only exit. Its values are
  free. It runs on the Wheel's planner (`isWheelShaped`), which now reads units, cost floor
  and each contract's roll from the blocks.
- **P3, the run view.** Built after P2 and the amendment: see "Amendment: P3" below.

## Amendment: P2, the runtime (2026-11-29; N420 to N423, migration 0126)

- **Tracks (N420, C1-A).** `state.process.tracks` holds one track per unit: its block, when
  it entered, the outcome that brought it there, and the block's order that opened its
  position with its place in that order. Every pass reads each unit's outcome from its
  sale's closes, oldest first, and moves it where the block's transition says.
  - A unit whose order ended unfilled, or filled short of its place, stays to try again.
  - A roll (a close whose reason starts "Rolled") is not an outcome (C3): the unit stays
    and the block opens again once the buy-back has filled.
  - A run started before P2 has no tracks yet: they are built once from its open sales and
    the lots it holds (`bootstrapTracks`), so a running Wheel carries on unchanged.
- **Sizing.** Once a day each block opens one order for its units with nothing open, in unit
  order, sold calls first, then sold puts, then purchases, each bounded by the book exactly
  as the Wheel's planner (§5): calls by the lots held, puts by U − lots − puts open and the
  cash at the strike, purchases by the cash at the ask. A block that can't act says why in
  the day's record (C4, PF5).
- **End (C2).** A unit that reaches End retires; its book stays in the run's. Once every unit
  has, the run stops itself (`stopStrategy` with actor `system`), with no new orders and
  nothing closed. The reason names what is still held, e.g. "The process ended at Block 2;
  100 SPY still held", and is the stop notice's body.
- **Moves (N422).** Every move is a `strategy_transition` row of kind `process`: from block,
  to block (or `end`), the outcome (`expired`, `assigned`, `closed_early`), the unit as
  `unit-N`, and the move in words. A move to another block or End is told once with
  `process_moved`. The plain Wheel's moves are told by its assignment and call-away notices
  already (O284). Migration 0126 widens the transition and notification checks.
- **Buy blocks (N421).** A buy to open is a long record of its block in `wheel_sale` (`side`
  `long`). A bought contract takes the standard expiry-day close from 15:00 (O1), which
  counts as Expired, as does one settled at 0. Any other sale is Closed early, recorded as
  `sold`. The §7.4 rule that a long waits for every short on the same stock is set aside for
  processes: each block's contract stands on its own. Long legs count in the attribution
  (`longLegs`).
- **Every sale records its block.** Migration 0126 adds `wheel_sale.block_id` and `side`.
- **Per-block exits (N423).** Each pass in the regular session, a contract with no order
  working is closed when its block's profit target is reached (on the quote's mid: premium
  captured for a sold contract, its gain for a bought one, as a percent of the opening
  price) or when it has the block's days to expiry or fewer. The close reason starts
  "Closed early", which is what makes it the Closed early outcome. A bought contract's roll
  goes on its days alone (O285); a sold one's only out of the money, as before.
- **P1's Start guard is gone (O283 closed).** `isWheelShaped` now only names the preset.

## Amendment: P3, the run view (2026-11-29; N429, N430, O291)

- **The Process section (N429, §6).** A process run's page gains a Process section above its
  sales, one card per run, read from the version the run is pinned to (a draft edited since
  does not change it). It has three parts:
  - **Now on.** At U = 1, "Now on: Block 2 — Sell call", then when the unit got there and the
    outcome that brought it ("after the put was assigned at Block 1 (Sell put)"). With U > 1,
    one line per unit (C1-A): "Unit 1: Block 2, Sell call", with the same detail and the lots
    the unit holds. A unit that reached End reads "ended at"; a stopped run names its reason.
    What an open position still waits for is said: a set's legs that didn't fill (D4) and an
    Asset block's shares still to move (D5).
  - **Blocks.** Every block in order with its action, its exits and cost floor in words, and
    each outcome's transition ("When the put is assigned, go to Block 2 (Sell call)."). The
    blocks units are on are marked "Now on" (with their units when U > 1). A set says its
    legs open and close together; an Asset block says what it buys or sells.
  - **Moves.** Every `strategy_transition` row of kind `process`, newest first: the day, the
    unit (when U > 1), and the move in the words the worker wrote (`listProcessRuns`).
- **Sales (N430, §5).** The sales section is "Sales" for a process, "Wheel sales" for a
  Wheel-shaped one (O291). Wherever the process has more than one block, the table has a
  Block column naming the block that opened each contract; a set's legs are each their own
  row under their block. A bought contract reads "Bought" with its cost as a signed premium
  and what its sale brought in. An Asset block's fills are a "Share trades" table (block,
  side, shares, price, fee, result), and the result gains "Long legs" and "Asset trades"
  lines where the run has them. The latest decision says how many contracts it bought.

## Consequences

- The Wheel behaves exactly as before. The worker Wheel suite (F1 to F9) passes unchanged
  against the preset.
- Since P2, a process of any valid shape starts and runs: the worker suite
  `process-runtime.test.ts` plays PF2 to PF7, and the Wheel suite is PF1.
