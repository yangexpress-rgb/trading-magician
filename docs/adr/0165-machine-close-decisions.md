# ADR 0165: Keep a state machine's decision at every close

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N619. Yong, 2026-12-05 ("Why this state?" should show the conditions' key data
  and which row decided, like back test details; he chose every close, with history). Builds on
  ADR 0124 (state machines), ADR 0147 (Start rows keep how the replay entered) and ADR 0164.

## Context

A run kept a row and its checks only for switches (`strategy_transition.why`) and, since N523,
for how the replay entered its starting state. A close that kept the state stored nothing, and a
run started before N523 showed "Not recorded", so the execution page could not say why the
strategy is in its state today.

## Decision

1. New tenant table `machine_close_decision` (migration 0155, RLS like `strategy_transition`):
   one row per run and close with the state coming in and after, switch or stay, a stay's
   reason, the deciding row, and `rows`: every row tested from the top with its truth and its
   `ConditionCheck[]` (values compared), up to the deciding row (all rows when none was true).
2. The worker computes it with the same `rowTruth` and `machineConditionChecks` as the decision
   and back test details, for the newest 10 closes of each pass (`KEEP_CLOSES`): a daily pass
   decides one close; the first pass replays years of history, of which only the end is kept.
   A close already kept is left as it was.
3. The execution page's "Why this state?" gets a Close picker (newest first) showing each row
   tested, its outcome, its conditions in words with values, and the deciding row highlighted;
   the last transition's record follows. Wording uses the strategy's current definition, as
   Strategy Lab's Why lines do.

## Consequences

Readings exist only for closes decided after this ships; earlier closes stay unrecorded. Rows
grow by one per run per session (small jsonb). No change to decisions or orders.

## Amendment (2026-12-08, N654)

A reading also keeps, after the rows tested in order, every row that a tested row's rule refers
to and that was not itself tested (`rows[].ref: true`), read at the same close. The display shows
the referenced row's conditions and values under each "rule of row N" line (nested up to three
deep), so a row's verdict can be reproduced from the lines under it. Yong's Dec 7 note found rows 8
to 10 of S00099-AD decided by such references while their numeric comparisons were True.
