# ADR 0257: Mass Test, a set of back tests over back-to-back periods

- **Status:** accepted (2027-01-01). Design "Mass Test for back tests" v0.2 (Drive 1it8d8OccDGR1SLLWfaiWnT3d7Y7dp0bBUY5v_2GXCvs), agreed by Yong on 2027-01-01.
- **Date:** 2027-01-01
- **Design refs:** N995.

## Context

One press of Run back test covers one period. Yong asked for a Mass Test that runs a strategy over several periods at once, with defaults by bar size: yearly runs for 5 years on daily and hourly bars, half-year runs for 6 on 30-minute and 5-minute bars, and 3-month runs for 8 on 1-minute bars. He chose back-to-back periods, a set that ends on Dec 31 of last year unless changed, the same defaults for the sizes he did not name as for the steps they run on, and boxes that always open at the defaults.

## Decision

1. **A set is ordinary runs tied together.** Each run is a normal back test of the same pinned version, queued through the same path as a single run (same checks, same runner choice, same engine). Four nullable columns on `backtest_run` (`mass_test_id`, `mass_test_run`, `mass_test_runs`, `mass_test_each`, migration 0218) say which set a run belongs to, its place (1 = latest period), the set's size and each run's length. No set table: the set is read from its runs.
2. **Periods.** `massTestPeriods` counts back from the set's end: run k ends the day before run k−1 begins, and month ends stay month ends, so a Dec 31 end gives calendar years, halves and quarters. A period that would start before the feed's first day (2016-01-04) starts on it; one wholly before it is left out, and the set is refused when fewer than two periods remain.
3. **Defaults by run interval** (`MASS_TEST_DEFAULTS`): 1d and 1h 5 × 1 year, 5m 6 × 6 months, 1m 8 × 3 months. Weekly rules run on daily steps, 4-hour on hourly, 15- and 30-minute on 5-minute, so they take those defaults. Each run's length is limited to what one run of the bars may cover (`MAX_RANGE_DAYS`).
4. **Whole or nothing.** The set's runs are queued in one transaction, after a check that the whole set fits the plan's limits on back tests at once and per day (`assertMassTestFits`); a refusal names how many the set needs.
5. **Reading a set.** A Mass tests box above the history shows each set with its progress, Cancel set, one row per period and a summary (periods positive, average, median, worst period, deepest drawdown) for the strategy and for SPY and QQQ held over the same windows. The comparison with the market (ADR 0224) now always reads QQQ and keeps QQQ bought and held over the window beside SPY (`window.qqq`, absent on older comparisons). Every run also stays in the history, tagged with its place.
6. **Not built:** rolling or overlapping windows, remembering the boxes per strategy, a Mass Test through Ask AI or the connector (`run_backtest` stays one run).

## Consequences

- Single back tests, their engine and their results are unchanged; the new columns are null for them.
- The page polls every active run (every 3 seconds when several are active) rather than one at a time.
- The market comparison fetches one more series (QQQ) per completed run.

## Amendment, Jan 1 2027 (Yong)

- The Mass Test box leads the Back test section, framed, with a large main button. The single run's End date, Look back, dates and Run back test button sit in a "One back test" section that starts folded. Capital, price adjustment, instruments and costs stay open between the two, since both use them.
- Enter inside the Mass Test box starts the set rather than a single run.
