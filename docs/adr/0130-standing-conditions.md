# ADR 0130: Standing conditions follow the pattern miner

- **Status:** accepted (Phase 1 built 2026-11-29; Phase 2, quintiles across a group, built 2026-11-30)
- **Date:** 2026-11-29
- **Design refs:** N437 to N440 (Phase 1), N441 (Phase 2); O298 to O301; no
  migration. Yong's "Standing conditions in the strategy builder (pattern parity)" v0.1,
  reviewed 2026-11-29; Yong accepted all six review points and O298 to O301 the same day.

## Context

Pattern discovery verifies rules the strategy builder could not express. The worked example,
theory T00079-SD, reads 60-day volatility, EBITDA (TTM) and Days since earnings in the top
quintile of the universe, and the 10-year Treasury yield at or above the 90th percentile of its
own past year. The builder had the metrics (except EBITDA) but not the two standings. A
strategy built from a verified pattern should be the rule the scan verified, not a translation.

The miner, `apps/ml-trainer/miner/atoms.py` (Python, run unchanged on the Local Companion,
ADR 0120), is the reference definition. Nothing in it changes.

## Decision

- **The rules, ported unchanged (N437).** `packages/domain/src/patterns/standings.ts`:
  - values compared at float32, as `run.py` stores its grids (`Math.fround`, O299);
  - **quintiles** (`crossQuintiles`): rank = count of known values strictly below (ties share
    the lower rank); top when rank ÷ count ≥ 0.8, bottom when < 0.2; fewer than 50 known that
    day, none forms;
  - **own past year** (`ownStanding`): today's value among the _previous_ (up to) 252 known
    values, at least 120 of them, today not counted; percentile = (below + ½ × equal) ÷ count;
    high at ≥ 0.9, low at ≤ 0.1.
- **Parity proven from the Python.** `apps/ml-trainer/tests/standings_parity.py` runs the
  miner's own functions on grids built to hit every edge (49 and 50 known, tie blocks across
  both quintile edges, values that collapse in float32, point-in-time members, 119/120/121
  earlier values, gaps, step series, a market-wide series read in each stock's rows) and
  writes `packages/domain/src/patterns/standings-parity.fixture.json`. A pytest checks the JSON
  is still what the miner answers; the domain tests check the port, and the evaluator bar by
  bar, answer the same cell for cell. The fixture is left out of Prettier.
- **Standings are four unary operators (N437)**: `own_high`, `own_low`, `top_quintile`,
  `bottom_quintile`, on a metric with a number on the left, like `is_true` (N216). The
  condition keeps its shape: no new field, no schema version bump, no migration. Saved
  strategies load and evaluate as before.
- **Own standings in the evaluator (N437).** `ownStandingOf` walks the instrument's own daily
  bars back (up to 380, the miner's 400 calendar days), collecting the metric's known values.
  A market-wide value (a rate) is so read in each stock's own rows, as the miner reads it.
  `definitionSeries` loads 380 more daily bars for an own standing's metric. Engines keep a
  memo of the values by metric, instrument and bar end (`standingMemo`): one per back test, one
  per paper runtime in the worker, bounded at 400,000 entries.
- **Unknown, never false (O298).** A standing that can't be worked out (no value today, too
  few earlier values, no group pass) is unknown, so it stays unknown under NOT and never
  qualifies; under AND it gives the miner's answer.
- **EBITDA (TTM) metric (N438)**: `plain('ebitda_ttm')`, USD, the field EV/EBITDA and the
  EBITDA factor read. The factor itself is unchanged.
- **Where standings may be used (N439)**: Enter when and a group's filter only
  (`standing_not_here` elsewhere, a state machine's rows included); a metric with a number on
  the left (`standing_needs_metric`). Quintiles need a group (`standing_needs_group`), a value
  that differs by stock (`standing_market_wide` for the rates), and "this instrument"
  (`standing_needs_this_stock`). Until Phase 2, a quintile in a group says it comes in the next
  build (`standing_cross_not_yet`).
- **Editor (N440).** A "Standing" choice under a metric in Enter when and a group's filter:
  No standing, Top of its own past year (90th percentile), Bottom of its own past year (10th
  percentile). A standing replaces the comparison; the summary uses the scan's words ("… is at
  or above the 90th percentile of its own past year"). The back test's Why line states the
  value and its percentile among the earlier values, or that there were too few.

## Phase 2 (N441)

- **One standings pass per Entry check** (`packages/domain/src/strategy/cross-standings.ts`),
  called by the back tester's group selection and the paper worker's in the same place, before
  the filter and the ranking (A4). For each quintile metric in Enter when or the group's filter
  (keyed by metric, parameters and offset), it evaluates the metric for every member as of the
  day, stores it at float32 and places it with `crossSection`, the miner's `cross_quintiles`
  plus the day's edges. The result is read through the resolver's `crossStanding`.
- **The day's members.** The day is the latest daily bar any member has. A member whose latest
  bar is older has no row that day, as in the miner's grid, so it is unknown and left out of
  the count. This replaces the Phase 1 note below for quintiles: a missing bar no longer reads
  the previous value into the distribution.
- **Unknown, never false (O298)**, as for own standings: fewer than 50 members with a value,
  or no value for this member, and the quintile is unknown; the member does not pass.
- **Where it may be used.** `standing_cross_not_yet` is gone. A quintile in a group's filter is
  the intended place (O300). A quintile in a group's Enter when is allowed but warned
  (`standing_quintile_in_enter_when`): the ranks are still across every member, but an
  unranked group checks Enter when only on its first N members.
- **Editor.** In a group, a metric on "this instrument" that differs by stock also offers Top
  quintile of the universe and Bottom quintile of the universe.
- **Why line.** The value, the day's quintile edge ("top quintile from 0.41", "bottom quintile
  below 0.12") and how many members had a value; or that ties left the quintile empty, or that
  the day was not ranked.
- **Parity (SF3 to SF5).** The domain tests run the Python-generated cross cases (49 and 50
  known, tie blocks across both edges, float32 collapses, point-in-time member masks) through
  the pass and match the miner cell for cell. SF3 on the real scan: `t00079_export.py` (read
  only) exported T00079-SD's stored values on 2026-08-06 (498 members; Days since earnings with
  61 distinct values among 477, EBITDA 326 known, volatility 496) and the miner's buckets from
  the companion's store; `t00079-cross.test.ts` places every member as the miner did.
- **A1** reconciles T00079 built as an S&P 500 group (the scan's conditions in the filter, O300)
  with the scan's holdout occurrences; the expected difference classes are written in the
  Phase 2 PR before the run (O301).

## Consequences

The pattern miner stays the only definition: if its rules change, the pytest fails until the
fixture is regenerated and the port is shown to match. For own standings, a day on which an
instrument has no bar still reads the latest value (as every metric does); the miner has no row
that day. Quintiles leave such a member out (Phase 2). This only matters when bars are missing
and is itemised in A1 if it shows.
