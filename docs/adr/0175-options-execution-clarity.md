# ADR 0175: Options execution reads answer first; attempts are not orders

- **Status:** accepted
- **Date:** 2026-12-07
- **Design refs:** "Options execution clarity — brief v0.1" (Yong, 2026-12-07; Drive file id
  `1igf6Vt-uHYAlRpFhYszW8bNHAVa2OBsH`), P0 figure inventory (Google Doc
  `1oP3QGDnXv0o4itY_hIUzL2akip-ED2lZmTbdvHVMk-Y`), N649. Builds on ADR 0164 (strategy execution
  page), ADR 0145 (liquidity-aware options entry and set walks) and the cycle-records brief.
  ADR 0174 is taken by PR #500.

## Context

S00085-ED's execution page on Dec 7 could not be read back into what happened: three different
objects were labelled "Open" (two held legs, a running cycle), the Orders list held three
"Rejected" rows that never reached the broker (one an options request-budget deferral recorded
against the underlying), and prices had no time or kind (a bare "+0.71" was the filled credit).

## Decision

1. **Attempts are not orders.** A record the app rejected before sending (state `rejected`, no
   submit time: risk-check refusals, quote refusals, `option_deferred`) is a decision event. The
   Orders list, its counts and column filters leave it out (`refusedBeforeSending`,
   `OrderFilters.includeUnsent` to keep it). Cycle records, run figures and order detail are
   unchanged.
2. **An options process's execution page has four layers**: Trade summary, Positions set-first,
   a Trade timeline per cycle and Orders (the broker record, a set as one order with its net
   price path). Sales and Campaigns are not shown for process strategies. Rules and state-machine
   pages are unchanged.
3. **One vocabulary per object**: orders Working / Filled / Canceled / Rejected; attempts Deferred
   / Refused (timeline only); positions and legs Held / Closed; cycles Running / Closed; money as
   Entry credit / debit, Current value, Open P/L, Realised P/L. "Open" is never a status of a
   leg, position or cycle.
4. **Presentation only.** The story is built from stored records by pure functions
   (`cycleTimelines`, `sentOrders`, `openingOrderBySymbol` in `@tm/domain`, records from
   `loadTradeRecords`). No figure is valued anew: a set's current value and open P/L are the sum
   of its legs' stored marks only when every leg has one, otherwise "Not priced". Yong chose (2026-12-07,
   option A) the one new figure: a credit set's max loss after its fill, (stored width − filled
   net credit) × multiplier × sets; a set with no stored width shows the max loss stored at
   pricing, labelled so. A live set value from option quotes is deferred as its own piece: it
   needs a marking basis (mid, last or bid) for every options position and spends the options
   request budget on each page load.

## Consequences

- Rules strategies lose their never-sent "Rejected" rows from Orders too (the shared rule); their
  refusals stay on the cycle records and run figures, and the order detail still opens by id.
- The `rejected` count on Orders (phone cockpit) now counts broker rejections only.
- Option contracts have no stored marks today, so S00085-ED's set shows "Not priced" until a
  valuation source for options is decided.
