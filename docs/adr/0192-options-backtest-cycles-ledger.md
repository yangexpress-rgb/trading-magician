# ADR 0192: Options back test results, a Cycles ledger and one close vocabulary

- **Status:** accepted
- **Date:** 2026-12-11
- **Design refs:** N702. Options back test results brief v0.1 (Yong, cycle follow-through redesign) §3 P0,
  P1; Yong's P0 acceptance with corrections and P1 go (2026-12-11). Builds on ADR 0132 (process@1).

## Decision

1. **Read time only.** The ledger is built in the web app (`apps/web/lib/process-cycles.ts`) from the
   stored result: `fills[].cycle`, `process.sales`, `process.timeline`, `process.decisions` and `equity`.
   No engine, fill-model or decision-logic change; no migration.
2. **Cycle net** is the change in the timeline's running cash across the cycle's own rows, so cycle nets
   telescope to the run to the cent. Credit collected and paid to close are sums of per-fill cash effects,
   each rounded to the cent on its own, so credit − paid can differ from the closed net by a few cents;
   the ledger states the gap when it is 1¢ or more.
3. **Summary line** shows closed net · open P/L · run net. Open P/L = credit + the open set's value at the
   last close (final equity − final cash), only when exactly one cycle is open and no shares are held.
4. **Return** is on the reserve actually held at entry (timeline `after.reserved` after the last opening
   fill). **Days** are calendar days, stated once on the page.
5. **Skipped days** in a row with the same reason form one stretch row with its date range, expandable.
6. **Vocabulary:** "Closed at expiry — bought back at final value" (closing trade + 5% per leg, or intrinsic
   when no trade; a $0.00 leg may read expired worthless), "Closed at expiry-day open — short strike within
   2%", "Closed early — profit target / stop / days-to-expiry rule". Sales use the same labels and gain a
   Cycle column. Assumptions drop the assignment wording for sold sets.
7. Values the engine used but did not store (underlying close, deltas, daily exit readings) stay "—"; E1
   records them separately.
