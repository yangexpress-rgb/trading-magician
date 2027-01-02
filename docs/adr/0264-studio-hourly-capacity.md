# ADR 0264: The Mac Studio's hourly back test capacity

- **Status:** accepted (2027-01-02). Hourly back test plan v0.1, section 4. Yong approved this as a
  separate PR on 2027-01-02, with these settings: "Studio-only hourly workload cap of 2.3 million
  estimated bars. Maximum of two concurrent hourly research runs initially. Existing 8 GB child
  heap unchanged. Railway hosted limits unchanged. Include warm-up, auxiliary series and benchmark
  data in workload estimation."
- **Date:** 2027-01-02
- **Design refs:** N1003. Builds on ADR 0081 (the start-time workload check), N868 (back tests side
  by side on the Studio) and N947 (short runs only near the afternoon outlook runs). Measurement:
  Studio memory report v0.1 (Drive 10HWfFQxJ3-YfKGqLgYXV6SDsAV6dj8m46f19jHf_VKI).

## Context

A back test holds every bar in memory. Railway's worker has a 2 GB heap, so a run may hold about
1.2 million estimated bars (`MAX_BACKTEST_BARS`). The Studio runs each back test in its own child
with an 8 GB heap. It was measured on 2 Jan 2027 on hourly S&P 500 runs:

| Run                                          | Peak RSS        | Peak heap |
| -------------------------------------------- | --------------- | --------- |
| One year                                     | 5.7 GB          | 4.5 GB    |
| Two years (about 2.3 million estimated bars) | 7.0 GB          | 5.2 GB    |
| Two runs at once                             | 9.0 GB together |           |

None of these runs used swap. Four runs at once are only projected (22 to 24 GB), not measured.

## Decision

1. **The Studio limit.** `STUDIO_HOURLY_MAX_BARS = 2,300,000`.
   - **When it applies.** The limit is for hourly workloads on the Mac Studio: runs that read hourly bars and otherwise only daily or weekly ones (`isHourlyWorkload`, `studioMaxBars`). Other bar sizes keep 1.2 million there too.
   - **At start.** `startBacktest` uses the Studio limit when the run is headed for the Studio (`startBarLimit`): it is pinned there, or the setting is the Studio and the Studio's store serves the run.
   - **When the Studio claims the run.** `claimForStudio` builds the package with the same rule.
   - **What is counted.** The estimate counts every planned series over its whole read, so warm-up, benchmarks such as SPY, sector ETFs and other auxiliary series all count.
2. **Railway's limit is unchanged.** Railway's worker keeps 1.2 million. If the setting moves to Railway after a larger run is queued, Railway's worker refuses that run at build, in its usual words. It is never loaded.
3. **The child heap is unchanged.** `CHILD_HEAP_MB` stays 8192.
4. **Two hourly runs at once.** `STUDIO_HOURLY_MAX_PARALLEL = 2`, Yong's baseline. Every hourly
   workload counts, whatever its size (the 11-stock threshold in the first draft is gone).
   - **How the limit holds.** While two hourly runs are working, the companion asks only for
     short back tests, as near the afternoon outlook runs (N947). If the cloud then hands it a
     short run that is hourly too, the companion hands it back with the reason `hourly_limit`.
     The cloud marks it to wait, so short-only claims pass over it. Long runs wait in the queue
     as before. Every waiting run is claimed again as soon as one of the two ends.
   - **What counts toward the two** (`countsTowardHourlyLimit`). This is wider than the bar
     limit's rule, so the two-run limit can't be stepped around:
     - every run that reads an hourly series, whatever else it reads (a run mixing hourly with
       30-, 5- or 1-minute bars counts);
     - every run of a sealed research family (`definition.research`, N1000, so T01–T05 and
       their copies), whatever its bar sizes, daily or 30-minute included.
       Runs that read neither (daily, weekly or sub-hourly runs outside a sealed family) don't count.
   - **Mixed workloads and the bar limit.** A run that mixes hourly with finer bars counts toward
     the two but keeps the 1.2 million limit: 2.3 million is only for hourly runs with daily or
     weekly context, the workload that was measured.
   - **Side effect, accepted by Yong on 2 Jan 2027.** While the limit is reached, other long back
     tests (daily runs of a large group, for example) wait too.
5. **Research windows stay separate.** Independent research windows are reported separately unless exact portfolio and strategy-state continuation is built and verified (Yong, 2 Jan 2027). Nothing in this ADR joins them.

## Not covered

- **No more than two hourly runs at once.** Going higher waits for a new measurement after Phase 3b, with the full T05 feature set.
- **The companion's slot count is unchanged** (`backtestSlots`).

## Consequences

- No stored run or result changes. Runs that fit 1.2 million are built and run as before.
- The claim change works only once the Studio's companion runs this code. That needs a companion restart, on Yong's separate approval. Until then:
  - the Studio limit still applies when the Studio claims a run, because it is decided by Railway's build;
  - the companion does not yet enforce the two-run limit.
- The web side of the `hourly_limit` hand-back goes live with the staging deploy. A companion that sends it before then is refused with a 400, and the run stays where it is.
