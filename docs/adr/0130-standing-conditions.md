# ADR 0130: Standing conditions follow the pattern miner

- **Status:** accepted (Phase 1 built; Phase 2, quintiles across a group, to follow)
- **Date:** 2026-11-29
- **Design refs:** N437 to N440 (Phase 1), N441 reserved for Phase 2; O298 to O301; no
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

## Phase 2 (N441, to come)

A standings pass per Entry check, in the domain and shared by the back tester and the worker:
for each quintile metric, every member as of the day (before the filter), float32, bucketed by
`crossQuintiles`, read through the resolver's `crossStanding`. T00079's conditions go in the
group filter (O300): an unranked group checks Enter when only on its first N members. A1
reconciles the entry set with the scan's holdout occurrences, each difference in a class
written in the PR before the run: data drift between stored and recomputed values (O301),
occurrences counted every day of a run, occurrences ending 15 trading days before the holdout's
end, and risk limits.

## Consequences

The pattern miner stays the only definition: if its rules change, the pytest fails until the
fixture is regenerated and the port is shown to match. A day on which an instrument has no bar
still reads the latest value (as every metric does); the miner has no row that day. This only
matters when bars are missing and is to be itemised in A1 if it shows.
