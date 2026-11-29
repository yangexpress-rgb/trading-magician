# ADR 0127: Options processes, the Wheel generalized

- **Status:** accepted (P1 built; P2 runtime and P3 run view to follow, each after Yong's review)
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
  - New strategy offers "An options process (Wheel preset)".
  - The roll's label says "Days before expiry": it counts calendar days, as the rule always
    has. The old "Trading days" label was wrong.
- **P1 Start guard (O283).** Until the process runtime lands in P2, only a process in the
  Wheel's shape can start. That means two Sell blocks (put, then call), Assigned moving
  between them, the other outcomes repeating, and rolls as the only exit. Its values are
  free. It runs on the Wheel's planner (`isWheelShaped`), which now reads units, cost floor
  and each contract's roll from the blocks.
- **Still to build.** P2: one track per unit in runtime state, outcomes and transitions,
  End as a Stop without Close, Buy blocks, per-block exits on paper, `wheel_sale.block_id`
  and a move notification. P3: the run view's Process section.

## Consequences

- The Wheel behaves exactly as before. The worker Wheel suite (F1 to F9) passes unchanged
  against the preset.
- A process saved in any other shape is kept and shows why it can't start yet.
