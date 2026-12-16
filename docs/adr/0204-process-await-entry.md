# ADR 0204: Options process outcomes that wait for the Entry conditions

- **Status:** accepted
- **Date:** 2026-12-16
- **Design refs:** N734. Yong's feature request of 2026-12-16 (S00181-ED, Short Strangle SPY
  Δ0.20 DTE14). Builds on ADR 0127 (options processes), ADR 0132 (process back tests) and the
  trigger rules of ADR 0049.

## Context

A process block's outcomes (Expired, Assigned, Closed early, Filled) could only Repeat the block, go
to another block or End. Neither engine read `entry.condition` for a process, so Entry conditions
set on one (through the API) changed nothing: S00181's back tests with and without its SPY 200-day
and VIX ≤ 30 conditions were identical, and kept selling strangles through the April 2025 crash.
End stopped the whole run after one cycle.

## Decision

1. **New target `{ kind: 'awaitEntry' }`** on any block outcome. The unit's cycle closes, it opens
   nothing, and it waits at Block 1 (`ProcessTrack.waiting`). Repeat is unchanged (an immediate
   new position, no check).
2. **The start waits too.** When any outcome waits, every unit starts the run waiting, so the
   first position is gated like the rest. Processes without the target start as before.
3. **The check.** At each scheduled decision (the Entry check time, daily) while a unit waits, the
   Entry condition is evaluated and stepped through the Entry's own Fire when (`stepTrigger`).
   When it fires, every waiting unit starts again at Block 1 and that decision opens as usual. The
   cooldown counts decisions since the trigger last fired, held days included; "once per cycle"
   re-arms when a unit starts waiting.
4. **What it reads.** Paper reads the newest finished bars at the check (a daily value checked in
   the session is the last completed close; an index such as the VIX, `indicator_only`, reads its
   own last close). The back test decides after each day's close and reads every bar finished by
   the next morning, which is the same data; an index bar stamped after 16:00 counts that day.
5. **Recorded.** Each check while waiting is a row of the run's Entry condition log (back test
   `conditions.entry`, with left/right/truth per comparison; the check that started a cycle carries
   its cycle number, so `get_backtest` entryWhy shows it) and Why lines on the day's decision
   ("Entry check: SPY close ≥ 1.02 × SMA(200): 560.1 vs 571.3, false"). Paper keeps the newest
   check on the run state (`process.entryCheck`) and the lines in the decision's Why and audit.
6. **Validation.** `awaitEntry` without an Entry comparison is an error on the outcome: "Add an
   Entry condition to wait for" (`process_await_no_condition`). Entry conditions set on a process
   with no waiting outcome are a warning that they are not checked
   (`process_entry_condition_unread`).
7. **Builder.** The outcome select offers "Wait for Entry conditions, then start again"; the
   process form shows an Entry conditions section (conditions and Fire when) once an outcome waits
   or conditions are set.

No migration: the target is new JSON in `definition.process`, and the run state fields are
optional.

## Consequences

- Processes that don't use the target hash, run and back test exactly as before.
- With conditions that always hold, a waiting process matches Repeat cycle for cycle (tested).
- Entry conditions on a process read market and indicator values; metric reads (options signals,
  events, fundamentals, model scores) load their side data on paper; the back test supplies the
  options signals it already loads and reads the others as unknown.

## Amendment (N737, 2026-12-16)

The Back test panel no longer lists a decision whose Entry conditions qualified and started a cycle as a skipped day: its "Entry check" lines belong to that cycle and show in its Entered beat. Days the run kept waiting stay skipped days with their readings. `get_backtest` returns an options process run's cycles and skipped days (with `entryWhy`) under `process`, read from the same ledger as the panel.
