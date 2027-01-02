# ADR 0261: Sealed research years, enforced before any bar is read

- **Status:** accepted (2027-01-02). Hourly back test plan v0.1, flag F9 and item 2.4 (Drive
  1SMrFSG993usQEs5FnSexpiTjKA2axAxnic-YjlcZ-dI). Yong approved F9 on 2027-01-02: "Enforce the
  T01–T05 research restriction before data loading, including warm-up, derived date ranges and
  strategy variants. Keep 2025–2026 sealed."
- **Date:** 2027-01-02
- **Design refs:** N1000. Design v0.2 Q12 (2025–2026 treated as spent for T01–T05). Builds on
  ADR 0081 (the start-time workload check) and N814 (one work-package code path).

## The T01–T05 boundary

Yong set the T01–T05 boundary to **2025-01-01** on 2027-01-02 (it was 2025-01-02, the first
session). Every T01–T05 strategy is created with `sealedFrom: '2025-01-01'`, and the same boundary
applies to non-price records: a filing, event, rate or model score dated 1 January 2025 or later is
left out.

## Context

T01–T05 research may read 2016–2024 only. Until now that was a rule people kept: nothing in the
app stopped a T01 run, or a copy of it, from reading 2025 bars. A run's own dates aren't the only
way in either. Warm-up reaches back from `from`, and some series are planned over their own
ranges, so a guard on the dates alone would miss reads.

## Decision

1. **The seal lives in the rules.** `StrategyDefinition.research = { family, sealedFrom }`,
   optional. Absent on every other strategy, so older definitions parse and hash unchanged. A
   copy (Duplicate, or any variant made from the rules) carries it, so the family's variants are
   held to it without a list to keep.
2. **Checked on every series, before loading.** `sealedYearsProblem` (`packages/backtest/src/sealed.ts`)
   refuses a run when the run's dates or any planned series (warm-up included) reach `sealedFrom`
   or later. It runs in three places:
   - `startBacktest`, before the run is queued. Every start goes through it, Mass Test windows
     included. The refusal is `invalid_state` with `reason: 'sealed_years'`.
   - Railway's `buildWorkPackage`, before the package is built for either runner.
   - `runWorkPackage`, before the first bar is loaded, as a second line where the package runs.
3. **The seal only tightens.** `updateStrategy` refuses a save that removes the seal or moves
   `sealedFrom` later. Moving it earlier seals more, so it is allowed.
4. **Held again after loading (Yong, 2027-01-02: "including warm-up, auxiliary series,
   benchmarks, sector ETFs, pending orders, position exits, duplicated strategies and Mass
   Test").** `sealLoadedData` runs in `runWorkPackage` once the data is loaded, before the
   simulation:
   - A bar that runs into the seal in any series stops the run. It is judged by the New York day
     of its last moment, not its start, so a weekly bar that starts on 30 December 2024 and ends
     with the 3 January 2025 close is refused (the loaders already leave out a week that ends
     after the run's last day; this is the second line). That covers the traded
     series, warm-up, benchmarks such as SPY, sector ETFs and every other auxiliary series,
     since they are all bar plans. The plans should never ask for one, so this is a second line,
     not a filter.
   - Filings, options signals, earnings (announcements and the calendar), deals and their
     status changes, rates, short interest and model scores are prepared outside the bar plans,
     so their records dated on or after the seal are dropped. A model score is dropped too when
     its model trained on sealed days. The run warns how many were left out. Prices are never
     changed.
   - Pending orders and position exits can fill only on loaded bars. With no bar on or after
     the seal, an order still working at the end of the test, or a position still open, is
     never filled or closed on a sealed day; it is reported open as today.
5. **Words.** "This strategy belongs to the T01–T05 hourly pullback research, whose days from
   2025-01-01 are sealed: a back test may read bars only before then, warm-up included. End the
   test before 2025-01-01."

## Not covered

- A new strategy written from scratch without the seal is not in the family. The T01–T05
  strategies are created with it (Phase 4), and copies keep it.
- Studies in `apps/studies` read the store directly and keep their own guards (for example the
  A2 study's `sealedFrom`).
- The owner opening a sealed year for one named try (the lockbox rule) is done outside the app,
  as before. The app has no switch for it.

## Consequences

- A sealed run whose rules read a calendar or event dated after the test sees none beyond the
  seal (for example, no next earnings date in January 2025 on 31 December 2024).
- A T01–T05 run ending in 2025 or later fails at start with the words above, and nothing is
  queued or loaded.
- No stored run, result or fingerprint changes: strategies without the field behave as before.
