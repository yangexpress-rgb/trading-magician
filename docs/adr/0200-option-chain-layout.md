# ADR 0200: Option chain layout, Standard or Mirrored, per person

- **Status:** accepted
- **Date:** 2026-12-14
- **Design refs:** N722. Yong's chain layout preference note v0.1 (Drive, 2026-12-14). Adds to
  ADR 0155 (the two-sided Option chain); its figures, strike window and divider rule are unchanged.

## Context

The two-sided chain (ADR 0155) follows the broker convention: calls left, puts right, strikes
rising down the page. Some readers scan prices like a chart axis, higher up, and find put prices
against strikes read upside down in that layout.

## Decision

1. **A Chain layout choice on the Option chain page**, beside Expiration, Strikes and Show:
   **Standard** (default) and **Mirrored**.
2. **Standard** is exactly the ADR 0155 table. **Mirrored** puts puts on the left and calls on
   the right, and turns the rows upside down so the highest strike is at the top. Each side still
   reads outward from the strike (Open int nearest it, Delta at the far edge), so the left side's
   columns run edge-to-centre whichever right it shows.
3. **The spot divider stays between the same two strikes.** `chainLayoutRows` only reverses the
   rows and moves the divider index with them; a strike equal to the price stays on the
   at-or-below side, which in Mirrored is just under the divider.
4. **Saved per person, server-side**: `profile.chain_layout` (`standard` | `mirrored`, default
   `standard`, migration 0171), written by `updateChainLayout` when the choice is clicked (the
   table switches at once) and read when the page renders, so it survives reload and sign-in
   again and touches no one else's view. It is not in the address, so a shared link opens in the
   reader's own layout.
5. **Rendering only.** No chain data, figure, strike window or ordering logic changes underneath.

## Consequences

- People who never touch the choice see no change.
- The strike column stays pinned while the table pans; when only the left side is shown it pins
  to the right edge, as Calls-only did before.
