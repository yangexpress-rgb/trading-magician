# ADR 0197: Back tests side by side, admin accounts found by the worker, 50 news headlines

- **Status:** accepted
- **Date:** 2026-12-12
- **Design refs:** N711, N712, N713. Muse's limits review (Drive, 2026-12-12) and Yong's follow-ups
  A–C the same day. Amends ADR 0009 (back test queue), ADR 0196 §1 (admin accounts) and ADR 0180
  (ticker pop-up news). Keeps everything ADR 0196 kept.

## Decision

1. **Back-test slots (N711).** `BACKTEST_CONCURRENCY` (1–8, default 1) sets how many queue loops one
   worker runs. `backtestSlots` lowers it to what the heap holds at `BACKTEST_SLOT_BYTES` (1.6 GB:
   the largest run the 1.2M-bar cap admits peaked near 1.4 GB) and keeps 1 under
   `DEPLOY_PROFILE=production`. Railway sets nothing, so it stays at 1. Each loop claims under its own
   worker id (`worker#2`, …). The worker logs `back-test slots` with what it took.
2. **Why the lease changes with more than one slot.** A stock simulation runs without yielding
   (ADR 0081). While one runs, no other loop in the process can renew its lease (120 s while
   loading). A run waiting behind another's long simulation would lapse, be claimed again and count
   an attempt. With more than one slot every run is therefore claimed on the simulation's 10-minute
   lease. The cost: a worker that dies leaves its runs for 10 minutes before another takes them.
3. **What runs in parallel.** Bar loading, filings, options data and storing results overlap.
   Simulations take turns on the one JavaScript thread, so CPU-bound runs (long daily back tests)
   gain little. Several worker processes, or simulations on worker threads, would be the next step
   if that matters.
4. **Nothing shared prevents it.** Runs share no mutable state: the history provider is made per run
   and keeps no cache, options history is stateless, results are written per run id, and the Alpaca
   request budget is built for concurrent callers (ADR 0178).
5. **Admin accounts from the worker (N712).** The worker's login holds `tm_app`, which may execute
   `is_platform_admin()` (granted in migration 0050). ADR 0196's note that it couldn't was wrong.
   `hasRoomFor` now applies `ADMIN_EXEMPT`, so an account the worker discovers for an admin's
   workspace is turned on past the plan's cap. No new flag or migration.
6. **News (N713).** `NEWS_ARTICLE_LIMIT` is 50, one full Alpaca page.

## Consequences

The local install can run several back tests at once if its heap is raised (`NODE_OPTIONS`,
`deploy/local/worker.env.example`). Railway and production behave as before.
