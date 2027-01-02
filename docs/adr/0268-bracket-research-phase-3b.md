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

2. **3b-2: a bracket Selection ranks after qualification** (Yong, 2 Jan 2027, 14:51; the count
   rule at 15:03, after the decision card). At each confirmation close the steps are:
   1. point-in-time members;
   2. the data-quality and eligibility checks: the frozen stop is available with its windows
      (3b-1), and the stock has no cycle open (not held, no working entry);
   3. the rank filter (`trade.filter`, such as beating SPY) and a ranking value;
   4. Enter when;
   5. rank the qualifying candidates;
   6. take the count;
   7. portfolio limits, reservations and sizing, in that rank order (ADR 0266).

   The rules for steps 5 and 6:
   - A well-ranked stock that fails Enter when, lacks the data, or has a cycle open never takes
     a slot.
   - Ties go by symbol, then instrument id, so the input order of the members does not matter.
   - **Count** (`bracketSelectionCount`): a fixed count is that count. A percentage is
     floor(qualifying × % ÷ 100), at least 1 when any candidate qualifies, and 0 when none does.
     For example, 20% of 30 is 6, and 20% of 5 or of 2 is 1. This is separate from the position
     and capital limits, which apply afterwards.
   - The report counts qualifying candidates that took no slot: `heldOrPending` and
     `rankedOut`.
   - A candidate the portfolio limits turn away (cash, exposure, minimum shares) is not
     replaced by the next one. Such backfill is not built: it would need Yong's decision.
   - Strategies without `bracket` still rank first and test Enter when afterwards (ADR 0073).

3. **3b-3: several stocks on one ledger, tested and reconciled as a portfolio.** The engine of
   ADR 0266 already runs every stock of a Selection through one ledger and one book. This PR
   pins it with synthetic multi-stock cases:
   - simultaneous entries sized from the same marked equity and funded in rank order;
   - insufficient cash and exposure: the next candidate gets only what is left, and there is no
     double allocation;
   - repeated confirmations open no second position;
   - one volume pool per stock per bar;
   - simultaneous exits;
   - a stock leaving the group;
   - a missing bar for one stock, and for every stock;
   - point-in-time membership through `runWorkPackage`;
   - identical results whatever the order the stocks are handed in.

   The `bracket` report's reconciliation adds the portfolio view: realized P&L (sale proceeds −
   the sold shares' average cost − all commissions), unrealized P&L (held shares at the last
   close − their average cost), cash and holdings value. The run fails unless realized +
   unrealized = net, cash = the ledger's cash, and cash + holdings = final equity, each to 1e-8
   dollars.

## Consequences

- An incomplete or off-calendar bar, however extreme, leaves every later indicator value, frozen
  stop, entry check and trailing level exactly as if the slot had no bar. Tests with extreme
  values prove this.
- With the provisional limit of 0, a single missing or incomplete slot within 14 hours of a
  confirmation skips the entry. The research limit is Yong's decision, once the measurement
  reports.
