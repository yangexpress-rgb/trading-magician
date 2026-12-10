# ADR 0187: Live figures for open cycles, one source per cycle

- **Status:** accepted
- **Date:** 2026-12-10
- **Design refs:** Yong's "Cycles list — live data for options cycles" brief v0.2 (2026-12-09,
  Drive 1bZ9daNhxoPs8nQXJu1ZcntRWvY1UBNnB; supersedes v0.1, 1JRDf-ZwDDC9CPNXVynjtybqKQd3B9c3y); P0 report 2026-12-10 (Drive
  1UW5pmwbSnnUQI9jms1HInBzbA3c7VAPaTPxCzGbKwJU); Yong's pick "Per cycle, one source"
  (2026-12-10 01:15Z); N675. Reads ADR 0184's stored options exit checks (N668) and ADR 0139's
  Positions prices (N513/N650/N653).

## Context

The cycle records (§12.9) showed an open cycle's entry and nothing about where it stands. The
brief asks for NOW, RETURN and NET P/L while open, a price ladder on options rows and matching
Details fields, from data the app already stores, with no second pricing path.

Two stored prices exist, and neither covers every cycle on its own terms (P0 §1): the options
exit check (`trigger_event`, `values.kind = option_exit`) is stored only for process blocks with
a priced exit, in session, while the run runs (S00102, S00083 have them; S00108's wheel and
stopped S00085 do not), and it reads the touch; Positions prices exist for every held leg but
read last trade or the broker's report, so for S00102 they gave $2.37 while its exit check said
$2.14. No stored price existed for an underlying that is not held.

## Decision

1. **One source per cycle, never mixed inside a cycle** (`cycleNow`, `packages/domain/src/
execution/cycle-now.ts`; `cycleNows`, `packages/db/src/cycle-now.ts`):
   - **Exit check**: the cycle's newest stored options exit check when the cycle is all options
     and the check's credit or debit equals the held set's own (to half a cent). For a stopped
     run's held cycle (brief §3 rule 5) Positions prices come first; the last stored check, with
     its time, only when a leg has no Positions price. NOW = −cost to close at the touch (credit) or +worth at the touch (debit), per set;
     RETURN = the check's own "% captured". A check that was not judged, or read no touch, gives
     "—" with its reason and time; a mid is never used.
   - **Positions**: otherwise every held leg's `positionPrice` (the price Execution › Positions
     shows). Single contracts, stock, and stopped runs' held cycles read here.
     A leg without a price gives "—".
     The stored check is read back from its own sentence (`readStoredExitCheck`); nothing new is
     stored and the worker's checks are unchanged.
2. **Units.** NOW has ENTRY PRICE's units and sign (closing cash flow; per share for one
   instrument, net per set otherwise). Value and open P/L are all contracts; open P/L is after the
   held lots' opening fees; NET P/L while open = realised so far + open P/L, shown as
   "+$X · open", or "+$X · open (incl. $Y realized)" when part of the cycle already closed.
3. **Ladder** from the held legs' filled open prices: cash-secured put and put credit spread
   short strike − credit; call credit spread short strike + credit; debit spreads long strike ±
   debit; straddle/strangle and iron condor/butterfly a range; a covered call is share cost −
   credit, its strike shown as the cap. One-sided ladders give a cushion (sold) or the move needed
   (bought); ranges give none.
4. **Underlying price** from `watch_quote.last` only: the regular session's last trade, or after
   the close the official daily-bar close (stamped at the close; shown as "official close").
   `extLast` is never read here. While Orders or a cycles list is open (`order_price_view`, now
   also touched by `GET /api/v1/performance/trades`), `watch_list_demand` (Core migration 0166)
   adds the underlyings of the person's options cycles that are not closed.
5. **Every live figure names its time and basis**, per row (the cycles' readings differ in time).
6. **Saved layouts** take a new column after its registry neighbour (ADR 0158 amended).

## Consequences

- List, Details, the strategy page's Cycles and Performance › Trades read the same `now`, so they
  cannot disagree; for an exit-check cycle they agree with the exit logic.
- A cycle whose run stopped before N668 has no checks; it reads Positions prices.
- After the close an exit-check cycle shows its last in-session check (up to 15 minutes before
  the bell), stamped as such.
- A change to the exit check's sentence must keep `readStoredExitCheck` in step (unit-tested on
  the exact sentence).

## Amendment (N678, 2026-12-10)

The price ladder and its "Prices as of" stamp move out of the Asset cell into their own
**Evaluation** column right after Asset (Yong: no extra information in an existing column). Asset
keeps the ticker and the structure line; rows without a ladder show "—". Saved layouts take the
new column after Asset (registry-neighbour insert).
