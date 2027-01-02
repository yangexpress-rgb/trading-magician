# ADR 0268: Bracket research, Phase 3b (indicator policy, ranking after qualification, group execution)

- **Status:** accepted (2027-01-02). Yong approved 3b-1, 3b-2 and 3b-3 for implementation on
  2027-01-02 at 14:51 New York time. Each is its own PR, and each merges only on his explicit
  approval.
- **Date:** 2027-01-02
- **Design refs:** N1007. Builds on N1005 (ADR 0266, bracket execution) and N999 (ADR 0260,
  intraday data quality).

## Context

Phase 3a (ADR 0266) runs bracket strategies on the exchange calendar's hourly slots. Its hourly
indicators still read every bar loaded, including incomplete bars (a missing half hour, N1002)
and bars that sit on no calendar slot. An incomplete bar understates ATR and can raise the
four-bar low, and both tighten the frozen stop that sizes the position. An off-calendar bar
could move every later value.

## Decision

1. **3b-1: indicators and rules read eligible hourly observations only.** An observation is
   eligible when it sits on an expected calendar slot (`expectedSlots(day, '1h')`: 9:30–10:00
   counts as one slot, then clock hours to the close, 13:00 on an early close, none on holidays,
   New York hours across daylight saving) and is complete (no `partsMissing`).
   - `BracketFeatures` leaves the others out of ATR14, EMA20 and the lowest low, as if missing.
     Nothing is reconstructed. A true range reaches back to the previous eligible close, so the
     move across a gap is kept.
   - A new entry needs the confirmation bar eligible and the `lowBars` window on consecutive
     calendar slots, each eligible (`low_window`). It also needs at most
     `BRACKET_ATR_WINDOW_MAX_DEFECTS` missing or left-out slots among the 14 calendar slots ending
     at the confirmation (`atr_window`). That limit is **0, provisionally**, until the 2016–2024
     completeness measurement sets the research value.
   - The Enter when rules of a bracket run read the same eligible hourly series: every
     regular-session 1h series of the run is filtered before the market view is built. Other bar
     sizes, such as the daily bars a ranking reads, are unchanged.
   - A trailing level comes only from a complete bar of the stock in its own slot. Slots it had
     no bar in are counted (`trailMissingSkipped`), as are incomplete ones
     (`trailIncompleteSkipped`). Protective stops and pending liquidations work on every bar,
     as ADR 0266 decided.
   - The report counts skipped signals by reason (`noStop`, `lowWindow`, `atrWindow`,
     `incompleteConfirmation`) and the observations left out (`indicatorLeftOut`), with
     warnings.
   - Scope: bracket runs only (`simulateBracket`). Strategies without `bracket` read their bars
     as before. The 18 identity runs are unchanged.

## Consequences

- An incomplete or off-calendar bar, however extreme, leaves every later indicator value, frozen
  stop, entry check and trailing level exactly as if the slot had no bar. Tests with extreme
  values prove this.
- With the provisional limit of 0, a single missing or incomplete slot within 14 hours of a
  confirmation skips the entry. The research limit is Yong's decision, once the measurement
  reports.
