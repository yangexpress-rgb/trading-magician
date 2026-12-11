# ADR 0194: The options back test cycle story and the detail tables one level down

- **Status:** accepted
- **Date:** 2026-12-11
- **Design refs:** N704. Options back test results brief v0.1 §4.3 and §4.5 (P2); Yong's go and
  acceptance points (2026-12-11). Builds on ADR 0192 (the Cycles ledger, P1) and ADR 0193 (E1, the
  recorded readings).

## Decision

1. **Expanding a ledger row shows the cycle's story** in four beats, built at read time in
   `apps/web/lib/process-cycle-story.ts`:
   - **Entered:** decision date and close, fill date and open, how the entry came about (the cycle
     before it and any skipped sessions), the underlying close at the decision, per leg the contract,
     side, delta it was picked at, calendar days to expiry at the decision and at the fill, and fill
     price; the credit; the reserve at the decision (sized on that day's closes) and the reserve held
     at entry (on the fill prices, the return basis) as two separate, labelled lines.
   - **Held:** for each exit rule of the run's own version (read by `getVersion`, never the current
     draft), its firing reading or its closest approach; "No exits set — held to expiry" with the
     underlying's closing range when there are none; and the signed closest approach of a short
     strike (+ out of the money, − in the money).
   - **Disposed:** the one §4.4 label, the reading that decided it (the 2% rule's session-before-expiry
     reading; a target, stop or DTE rule's firing check), and each leg's closing trade + 5%. When the
     2% rule fired but a leg had no trade at the expiry-day open, the label stays the booked one
     ("Closed at expiry — bought back at final value") and a line says the rule fired and why the set
     closed at the expiry-day close instead.
   - **Money:** each leg's entry → exit → result, the cycle's slippage, net, and equity before → after.
2. **"—" for what the run did not record.** Runs made before E1 have no readings: delta, decision
   DTE, decision underlying, decision reserve and exit checks read "—"; everything else is as before.
   The underlying's close on expiry day is not recorded by E1 either and reads "—".
3. **Detail tables.** Process (Moves, Sales, share trades, undone decisions) and Positions move under
   a collapsed "Detail tables" disclosure below the ledger. Moves gains the cycle that closed that day
   and its §4.4 label; Sales prices show at full precision; Positions rows of a close read the cycle's
   label in place of the engine's reason. Saved layouts keep their list ids.
4. **Story and ledger at 2 decimals**, detail tables and CSV at full precision; results stay computed
   from unrounded values.
5. **Picking another run** in Back test history marks it "Loading…" and replaces the shown results
   with a loading line until its results arrive, so the old results never stand in for the new pick.

## Amendment (Dec 11, 2026, acceptance nits)

- On 2%-rule cycles each leg's Disposed line names its own close: "Bought back at the expiry-day open: opening trade $X + 5% = $Y", not the rule sentence again (the rule is stated once, above the legs).
- On runs without readings, days to expiry reads "— at the decision, N at the fill", matching how delta shows "—".
