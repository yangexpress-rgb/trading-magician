# ADR 0198: Options exits on a sold leg's delta and on expiry day

- **Status:** accepted
- **Date:** 2026-12-13
- **Design refs:** N714, N715. Yong's missing-exits brief v0.1 (Drive, 2026-12-13), the P0 report the
  same day and his decisions D1–D3 (13:44Z). Adds to ADR 0154 (block exits) and ADR 0171. Keeps the
  four existing exits (profit target, days to expiry, credit-multiple stop, roll) and their judging
  unchanged.

## Decision

1. **Delta exit (N714, Exit A).** A block exit `optionDelta {delta, scope?}` on a sold block (a
   single Sell Put/Call or a sold set; a bought block is refused with `process_delta_not_sold`). It
   fires when any sold leg's absolute delta reaches `delta` (inclusive). `scope` `set` (default)
   closes the whole set through the normal set close; `leg` closes only the touched sold legs and
   leaves the rest of the set held. A single contract always closes its contract.
2. **Which delta counts (D1).** On paper: the broker's snapshot delta, else the app's delta
   (implied volatility solved from the leg's quote mid, Black–Scholes at 4%, no dividend yield),
   the same order Entry uses. Each stored check names the source of every delta, `(broker)` or
   `(app)`. Paper Greeks are read at most once a minute per set (`DELTA_READ_MS`). Back tests have
   only the app's delta, from the leg's and the underlying's daily closes. A leg with no usable
   price (no two-sided quote on paper, no trade that day in a back test) or whose implied volatility
   cannot be solved is not judged: nothing fires and the check says why (`Delta exit not judged
for …`). The app never guesses a delta.
3. **Expiry-day close (N715, Exit B).** A block exit `optionPin {time, bufferPct}` on a sold block
   (`process_pin_not_sold` otherwise). On the contracts' expiry day, from `time` ET (default 15:00,
   moved earlier by the same amount on an early-close day), each sold leg that is in the money or
   within `bufferPct` % of its strike closes; legs out of the money ride to expiry. A bought leg of
   the same set that is in the money is sold too, so it is never exercised.
4. **B replaces the built-in 15:00 close for sets that arm it (D2, option b).** For those sets the
   built-in whole-set close at 15:00 ET on expiry day does not run; the day-before 2% rule still
   applies. Sets that don't arm B behave exactly as before. On paper B is judged every pass from its
   time, so a leg that moves into the money at 15:40 closes then. The block's other exits are still
   judged on expiry day until 15:00, as before.
5. **Partial sets.** After a leg-scoped delta exit or an expiry-day leg close, the set is held as the
   legs still open. Later exits judge those legs; a close of a partial set closes its legs one by one
   rather than as one combo.
6. **Back tests.** Exit A reads each held session's closes (after the existing exits; the first exit
   that fires wins) and fills at the next open, like the others; each exit check records the deltas
   it read. Exit B closes the due legs at the expiry day's close (closing trade ± the options
   slippage, intrinsic value if the leg did not trade) and the rest expire worthless; such a close
   is shown as "Closed at expiry — in the money at the close". Assumptions describe both exits when
   armed.
7. **Assumptions wording (D2).** A back test's Assumptions now carry, from the engine, the sold-set
   expiry wording the results page already showed in place of the older line: sold sets are never
   assigned or settled, each leg is bought back at its closing trade plus the options slippage, and
   the 2% rule. Text only; no judging changed.

## Consequences

A strategy that arms neither exit runs and back tests exactly as before (R1: S00172-ED, 3× stop
only). No migration: the new exits live in the strategy definition and the paper run state
(`legDeltas`).
