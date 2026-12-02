# ADR 0143: The cloud stops reading its copy of the factor store

- **Status:** accepted
- **Date:** 2026-12-02
- **Design refs:** design v1.3 §17.4; N496. S2 cutover plan, step 5 (Yong 2026-12-02: "Yes, open a
  PR" on the code change that lets the cloud's factor copy be dropped). Builds on ADR 0115, 0119,
  0120 and 0122.

## Context

Since the switch to `RESEARCH_MODE=companion` (ADR 0121) nothing in the cloud writes the factor
store, yet its copy is about 2.75 GB of the Research Store's 4.2 GB and most of its memory. Three
cloud views still read it:

- a pattern's event study (`patternEventPaths`), which joins each occurrence to the instrument's
  factor rows for the days around it;
- the Patterns page's coverage report (`factorCoverageReport`), from `factor_coverage` plus a count
  and size of `factor_snapshot`;
- the daily S&P 500 membership log's coverage by year (`membershipCoverageByYear`).

Dropping the copy without changing them would leave those views empty.

## Decision

- **Each occurrence keeps its own path.** `pattern_occurrence.path` (`real[]`, migration 0136 and
  Research Store migration 0003) holds the occurrence's `close_ret` on each trading day from offset
  −9 to the scan's horizon + 5 (at most 60), null on a day with none. An empty array means the store
  had no row for the occurrence day, so it is not tried again. Fresh (decay) occurrences get none:
  the event study shows discovery and holdout only.
  - The worker fills missing paths from the factor store it can see (`startEventPathLoop`, 2,000
    occurrences at a time, a minute's budget per pass), in either mode. With no factor store left it
    says so once and waits.
  - The companion fills them on its own store before sending a scan, and each occurrence goes up
    with its path. Scan parts drop to 2,500 occurrences so a part stays under the 4 MB limit.
  - The event study reads stored paths and falls back to the factor store only for occurrences
    without one, so it shows the same numbers before and after the fill.
- **The coverage report comes from the companion.** A new push kind, `factor_coverage_report`,
  carries the report the cloud's own function makes, run on the companion's store, at most once an
  hour. The worker keeps the newest in `factor_coverage_report` (one row, with who made it). In
  companion mode the Patterns page shows that report and says which computer made it; before the
  first one arrives, or in cloud mode, the page reads the store as before.
- **The membership log leaves out the years** in companion mode (`factorStore: false`).

## Consequences

Once every occurrence has a path (the worker's first passes on staging) and a companion report has
arrived, the cloud's `factor_snapshot` and `factor_coverage` are read by nothing in companion mode,
and dropping them changes no page. The drop itself is a separate step that needs Yong's explicit
go-ahead (ADR 0122). Switching back to `cloud` after a drop would rebuild the factor store from its
first day.

Each occurrence's path costs about 30 floats (≈ 70 MB for today's 600,000 occurrences, against
2.75 GB for the factor store).
