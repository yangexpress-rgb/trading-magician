# ADR 0176: Close readings carry their source; Positions keep the close's price after the close

- **Status:** accepted
- **Date:** 2026-12-08
- **Design refs:** Yong's note "'Why this state?' close readings: three follow-ups" (2026-12-07),
  items 1 and 2; N652, N653. Builds on ADR 0165 (close readings, N619) and ADR 0139 as amended by
  N650 (one price read for Positions).

## Context

The first recorded close readings (Dec 7) showed values and calculations but not where the data
came from. The same note reported prices that changed between loads under one "Prices as of
Dec 7, 4:00 PM" label (S00069 QQQ, S00096 SQQQ). The readings' own values are stored and never
re-read (the Dec 7 readings returned QQQ close 644.16 and open 646.74 on every load); the moving
prices were in the **Current position** card below them. N650 counts a valuation mark as current
only while it is no more than 10 minutes older than the broker's latest positions report. The
account keeps syncing after the close, so after 4:10 PM the report ran ahead of the close's mark
and the broker's after-hours price was shown, still under the valuation's 4:00 PM time.

## Decision

1. **Source kept at decision time (N652).** When the worker decides a close it stores with the
   reading (`machine_close_decision.provenance`, migration 0161) when it decided and, for each bar
   series the rows read, the symbol, the series' interval, adjustment and session, the feed that
   gave it, and the newest bar read. The feed is the one that answered the instrument in that
   pass, else its route's primary (`RoutedHistory.feedOf`), with Alpaca's own data feed (SIP).
   Nothing is looked up again at display. Readings kept before this say their feed was not
   recorded and give the bars the rows read (from the definition) and when the reading was kept.
2. **The close's price overnight (N653).** The "10 minutes behind the report" test measures from
   `lastRegularPriceTime(report)`: the report time in session, else the latest regular-session
   close. After the close the session's last mark stays the price until the next session opens.
   A mark from an earlier session still gives way to the broker's report. A holding priced from
   the broker's report shows "(broker's price, time)".

## Consequences

- Readings from Dec 8, 2026 on carry a Source line. Dec 5 to 7 readings show "not recorded" for
  the feed rather than a reconstructed one.
- Positions prices hold still between the close and the next open. Pre-market and after-hours
  broker prices are not shown as current.
- No change to how closes are decided or to back tests.
