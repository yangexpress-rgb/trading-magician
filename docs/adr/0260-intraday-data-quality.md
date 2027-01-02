# ADR 0260: Intraday data quality, checked against the exchange calendar

- **Status:** accepted (2027-01-02). Hourly back test design v0.2, "Review response and T05
  addendum" (Drive 1XiqV-4yvBUxu_ehGZJJjY4YHY2kFa2_h), section 3 step 1; Yong approved this
  first release on 2027-01-02 ("Phase 1 is approved for implementation"). Engineering review v0.1:
  Drive 1udcGodnzC7axLcKeSbW1Yb7MWSaeuAbW8rxftfuy8V4.
- **Date:** 2027-01-02
- **Design refs:** N999; design doc §11.2. Builds on N788 (the Data quality section), N847 and
  ADR 0230 (clock-hour bars), N955 (4-hour bars), ADR 0217 (bars that stop).

## Context

The Data quality section (N788) checked daily series only: missing sessions and days without
volume. Hourly research (T01 to T05) reads hourly bars for every member of a group, and nothing
said whether those bars were whole. The design asks for missing, incomplete, duplicate, stale and
unexpected bars, kept apart from the calendar's own short sessions, with daylight saving changes
covered and the trades a finding touched named. It is a report: no order, fill, P/L or
fingerprint may change.

## Decision

1. **Expected bars come from the calendar** (`expectedSlots`, `packages/backtest/src/intraday-quality.ts`):
   the regular session of `regularSession` (NYSE holidays, 13:00 closes, New York wall time), cut
   the way the loaders cut it: 1, 5, 15 and 30 minutes step from 9:30; hourly bars are clock hours,
   9:30–10:00 then 10–11 up to 15–16 (7 a day, 4 on a 13:00 close); 4-hour bars are 9:30–13:00 and
   13:00 to the close (one on a 13:00 close). A daylight saving change moves the UTC instants and
   never the count.
2. **Six findings per series**, between its first bar and its last bar or the run's last day,
   whichever is earlier (as the daily gaps are): `missing_bar` (an expected bar absent on a session
   that has others), `missing_session` (no bar that session), `incomplete` (a bar inside one slot
   that covers only part of it), `duplicate` (a second bar with the same start), `stale` (no
   volume), `unexpected` (on no slot: before the open, on a closed day, past a 13:00 close, or
   across two slots). Sessions that closed at 13:00 and sessions after a clock change are listed
   apart: they are not findings.
3. **Trades touched.** Every finding carries the span it covers (`from`, `until`): the expected
   slot for a missing, incomplete, stale or duplicate bar, the session for a missing session, and
   the bar as received for an unexpected bar (it has no slot). A bar that arrived also keeps its
   own times apart (`observed`), so an incomplete bar missing its first half reports its received
   start while its span is still the whole slot. A trade whose first leg's stock has a finding
   whose span ends after its entry and starts before its exit (or the run's end, while still
   open) is listed with its cycle, how many findings and of which kinds, and the first one; a
   position that ends exactly at a slot's start, or starts exactly at its end, is not. Aborted
   cycles are not.
4. **Where.** `dataQuality()` adds `intraday`, one entry per intraday bar size the run read
   (regular session only), after the simulation, from the bars as loaded and the result's trades.
   Each plan's series is found by its exact `seriesKey` (stock, bar size, adjustment, session), so
   another session or adjustment of the same stock is never inspected in its place; two series of
   one stock read by the same run are each checked. The engine never reads it. Bounded for large
   groups: 50 stocks, 100 findings, 100 trades and 20 early closes kept, with the totals counted;
   whenever a list was cut the section says which, and of how many ("Detail stored is cut
   short: …"). The run's Data quality section shows it in words, times in New York time. (The
   daily checks of N788 keep their own lookup, unchanged, so no stored daily report moves.)
5. **Nothing else changes.** `simulate` is untouched; the corpus fingerprint already leaves
   `dataQuality` out (N788), so the regression and corpus fixtures stand as they are. Runs from
   before N999 have no `intraday` and read exactly as before; a daily-only run's section is
   unchanged. The Studio's result shape is loose, so it accepts the field; a Studio run carries it
   only once the companion runs this code (a restart, which needs the owner's yes).
6. **Verified field by field.** All 18 stored runs of the work-package identity test
   (`apps/worker/test/work-package-identity.test.ts`) were compared, every key of the stored
   status, engine and data versions, metrics, trades and whole result, between `main` and this
   change. One path differs: `result.dataQuality.intraday`, added to the four 5-minute runs.
   Orders, fills, cycles, positions, equity, contributions, conditions, warnings, the daily data
   quality, every trade and every metric are identical. The test's digest therefore covers the
   result without `dataQuality.intraday`, and still equals the digest recorded before N999; the
   report is stored in the golden file and compared in full on its own.

## Not covered

- **A joined bar missing a half hour.** Alpaca sends no 30-minute bar when nothing traded in it,
  and the joined hourly or 4-hour bar keeps its full slot's times, so such a bar cannot be told
  from a whole one here. Telling them apart needs the loaders and the Studio's store to say how
  many parts a joined bar has; that is a later change with a store install.
- Extended-hours series, daily and weekly bars (the daily checks of N788 stay as they were).
- Affected orders as such: the report names positions held across a finding, not each order.

## Consequences

- An hourly S&P 500 year adds about 3 seconds to a run (measured on 550 series × 2 years,
  1.9 million bars), against minutes of loading and simulating.
- A stock whose bars stop for good (ADR 0217) shows the rest of the run as missing sessions only
  up to its last bar; a reused ticker's gap before its next company shows as missing sessions,
  which is what the run read.
