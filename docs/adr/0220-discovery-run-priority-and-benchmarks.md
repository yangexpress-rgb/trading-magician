# ADR 0220: Discovery runs at normal priority, and repeating a finished run as a benchmark

- **Status:** accepted
- **Date:** 2026-12-23
- **Design refs:** N807; design doc §16.9. Builds on ADR 0208 (the ML host and discovery runs) and
  ADR 0209 (labels). The login agent is reading 32 of
  `docs/ml/ml_index_outlook_spec_v1.md`.

## Context

The companion starts at login from a macOS LaunchAgent whose `ProcessType` was `Background`. macOS
then holds the whole job, the companion, the Python engine and the local Postgres alike, at its
lowest priority and on the efficiency cores. Run 8 took 16,956 s that way on the MacBook. The same
search started from a shell on the Mac Studio took 705 s, with every trial equal. Small tests on
the Studio put the background setting's cost at 2 to 8 times, depending on the step. Raising only
the engine's priority from inside such a job changed nothing.

The owner decided on 2026-12-23: discovery runs start at normal priority on the Studio, and the
number to plan with is the same benchmark started from the app, through the companion. The app
could only start a new run, which draws a new seed, commits a new lockbox and rebuilds the labels,
so it could not repeat Run 8.

## Decision

1. **Priority.** The LaunchAgent's `ProcessType` is `Interactive`, the priority a program started
   from a shell gets. It applies to the whole companion, and takes effect the next time
   `agent install` is run on that computer.
2. **Run again as a benchmark.** On a finished discovery run an admin can repeat it while the ML
   host is online. The new `lab_run` row has its own number and `benchmark_of`, and reuses the
   source's objective row, seed, trial cap and most conditions. No new objective or lockbox is
   committed. One benchmark of a run can be open at a time, and a benchmark can't be repeated.
3. **Saved labels.** The host uses the source run's saved labels and never rebuilds them: prices
   are re-adjusted over time, so labels built later can differ. A host that doesn't hold them fails
   the run and says so.
4. **Its own ledger.** The tries go to `lab.benchmark_trial`, never to `lab.trial`, so they don't
   count toward the discovery record.
5. **The lockbox stays closed.** `lab_open_lockbox` refuses a benchmark, and its page has no button.
6. **Older companions.** The host is handed benchmarks only when its request says it knows them
   (`benchmarks: true`). An older companion would run one as a new discovery run.

## Consequences

- A discovery run now competes with whatever else the ML host is doing. Runs should stay clear of
  the index outlook's scheduled times.
- The discovery page lists benchmarks apart from discovery runs.
