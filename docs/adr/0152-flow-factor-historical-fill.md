# ADR 0152: A one-time per-stock fill of the two flow factors into the factor store

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N556 to N558. Flow signals brief v0.2 (Yong, 2026-12-03), §4 and §5; Yong's
  go-ahead for P1 on 2026-12-03 ("the §5 backfill decision is taken as written in the brief").
  Builds on ADR 0091 (factor store), ADR 0110 (market-level fill), ADR 0119 and ADR 0121
  (the factor store on the Local Companion).

## Context

P0 (N556) added `abnormal_volume` and `close_location` to the factor catalogue. The snapshot job
writes them for every day it stores from then on. Every row stored before P0 lacks them, and the
store is insert-only (ADR 0091). The only exception so far is the market-level fill of N322,
which adds one market-wide value per date. P2's evaluation needs both factors from 2020 on, and
the brief requires stored point-in-time values, never values worked out at display time.

Since the switch to companion mode (ADR 0121), the factor store that is written and mined lives
on the research producer's Local Companion, not in the cloud.

## Decision

1. **A one-time per-stock fill of these two keys only** (`packages/db/src/flow-fill.ts`). A row
   gains a key only when it lacks it (`new || values`, guarded by `not (values ? key)`). No value
   already stored changes, whatever its factor. The coverage counts grow by the rows that gained
   each key, in the same transaction, as the snapshot job and the market-level fill keep them.
   The insert-only rule is unchanged for everything else and for everything written later. The
   worker login's existing `UPDATE ("values")` grant (migration 0107) is enough; no migration.
2. **`close_location` from the stored ratios, no bars.** With p the previous adjusted close,
   each row stores `close_ret = c/p − 1`, `high_rel = h/p − 1` and `low_rel = l/p − 1`. So
   `(close_ret − low_rel) ÷ (high_rel − low_rel) = (c − l) ÷ (h − l)`, which is exactly the
   factor's formula on that row's own bar. In floating point the two agree to rounding (about
   1e-15), not bit for bit. Rows stay unknown where there is no ratio (an instrument's first
   stored day) or the high equals the low.
3. **`abnormal_volume` from bars fetched again.** The store keeps no volumes, so the fill fetches
   each instrument's daily bars once more through the same provider as the snapshot job: on the
   companion, the cloud's bars answer, which is Alpaca's IEX feed. It uses the same adjustment
   (`split_and_dividend`) and session (`regular`), from 120 calendar days before the
   instrument's first stored row to its last. It then runs the same `abnormalVolume` the job
   runs. A row's value reads that day's volume and the 50 stored days before it, nothing after.
   Split-adjusted volumes keep the window comparable across a split; check 8 tests this on real
   splits.
4. **It runs on the companion** as the `flow-fill` job, every five minutes until done, then idle:
   - each pass does up to 250 dates of `close_location`, then 4 batches of 10 instruments of
     `abnormal_volume`;
   - its progress (last date, last instrument, rows filled, rows left unknown) is the job's
     detail in `companion.sync_state`, so a restart resumes where it stopped.
     The cloud worker doesn't run it: in companion mode it has no factor store to fill. In cloud
     mode the same functions can be called from the worker.
5. **Fill date and inputs are recorded** in the P1 report (Drive), with the job's final detail:
   when it finished, the rows filled per factor and the rows left unknown.
6. **`flow-report`** (companion CLI) writes the P1 report's numbers: coverage over the §10
   universe and window, the flow-confirmed share of breakout events, and checks 6–8. Check 7 reads
   Yahoo Finance's public daily chart (consolidated volume and range) for comparison only. Nothing
   from it is stored or read by any factor.

   **Check 7 was turned off on 2026-12-22 (ADR 0218):** `flow-report` no longer reads Yahoo. Its
   result of 2026-12-03 stands in the P1 report.

## Strategy metrics (brief §4, N557)

The exact condition reaches strategies through the metric registry, not the miner:

- `relative_volume` gains a `basis` parameter (`mean`, the default, unchanged; or `median`);
- a new `close_location` metric reads the daily bar.

Their help text names the two together as the flow-confirmed proxy. The miner gains no
fixed-threshold atom.

## Consequences

- Updating about 4 million rows in place leaves dead row versions. The companion's Postgres
  autovacuum reclaims them, and the table grows on disk until it does.
- Rows whose instrument has no bars any more (a delisted former member the feed no longer lists)
  keep `close_location` from their ratios but stay without `abnormal_volume`. The fill counts them
  as unknown and the report shows the share.
- The fill is a one-off. Rows the snapshot job writes after P0 already carry both keys, and a
  repeat of the fill changes nothing.
