# ADR 0184: Pause and Unpause by a person

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** Yong 2026-12-09, "Feature — Pause and Unpause for a running strategy"; N667.
  Builds on ADR 0096, ADR 0097, ADR 0103 (the app's own pauses and their automatic resume) and
  N666 (run strip with Stop).

## Context

On Dec 9 S00085-ED was stuck in an exit retry loop and needed freezing at once. The only control
was Stop execution, which ends the run: Start again is a new run with an empty book that does not
adopt the stopped run's positions, so the held EEM spread was orphaned to stop a loop. The app
already paused runs itself and resumed them; a person could not.

An app pause keeps the run deciding (cycles move, a state machine switches) and only drops the
orders, so it can resume at once. A person's pause has to freeze the run instead, and must not
make up for what it missed when it is lifted.

## Decision

1. **Who and where.** `strategy_runtime.paused_by` and `paused_at` (migration 0164) mark a pause
   made by a person; a check keeps them on paused runs only. Pause and Unpause are per run, beside
   Stop on the execution page's run strip and in the Strategy Lab Execution card, paper and live.
   A run the app paused can be paused by hand ("Keep paused"); its automatic resume then ends.
2. **Pausing.** In one transaction, after taking the per-person lock the worker holds for a pass
   (so a pass under way finishes first): the run is paused with reason "Paused by you", its
   pending scheduled legs are canceled and its working orders get cancel requests. Positions are
   not touched. Audited as `strategy.run_paused` with the account and the count canceled.
3. **While paused.** The worker still claims the run, reads broker updates, sends the cancels and
   reconciles, but skips the rules, options process and state-machine planners entirely: no
   decision, no order, no state transition. The automatic resume paths never lift it:
   `resumeRuntime` only lifts a hand pause when a person asks (`byPerson`).
4. **Unpause.** One tap (and the existing Resume buttons, which are a person too). The same run
   goes on with its book, cycles and state. `resumeRuntime` stores the moment as
   `state.skipThrough`, and `dropDueLegs` for the first pass:
   - rules form: the newest bar and the Entry and Check Exit schedule periods due at that moment
     are marked decided without evaluating; the mark clears once a bar from after it is in;
     legs that were already due (waiting for a price, next leg of a plan) are dropped once;
   - options process: the daily decision due at that moment is marked made (a pending retry
     with it);
   - state machine: closes at or before it are marked decided without a switch.
     So the run acts only from its next decision moment; nothing is caught up. `resumedAt` is set
     as for any resume, so the repeated-rejects count starts again. Audited as
     `strategy.run_unpaused`.
5. **Wording.** "Paused by you · since <date, time> ET · for <elapsed>" and "While paused, the app
   is not checking this strategy's entries or exits."; the app's pauses read "Paused by the app —
   <reason>" with "· resumes automatically" when they do. The strategy's Status history lists
   each Pause and Unpause "by You" from the audit log.

## Consequences

- Stop stays available while paused; stopping clears the hand-pause marks.
- A transition a state machine had begun before the pause keeps its existing rule: its orders
  were canceled, and a new round starts at a later close.
- Stops that are checked on every pass (an options process's set exits) act from the first pass
  after Unpause, since that is their next decision moment.
