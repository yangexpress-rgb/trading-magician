# ADR 0248: discovery "After an event I choose", step 1: event marks by the app's condition code

- **Status:** accepted (2026-12-31). Agreed design v3 (Drive 1adrRkox3tLs_YHs0ws0WKmS8NZW0u7CG, the owner's go of 2026-12-28 after two review rounds), section 9 step 1.
- **Date:** 2026-12-31
- **Design refs:** N968. Builds on ADR 0208 (discovery runs), ADR 0228 (period and source), ADR 0049 (the trigger).

## Context

The owner wants a fourth type of discovery run: the owner names an exact event ("QQQ lower three sessions in a row") and the run finds what happened after it. The design asks that the event be built with the strategy condition builder and worked out by the app's own condition code on Pattern Lab's bars, so that a saved event later becomes a strategy that trades exactly the same bars. Step 1's gate is exact: the event marks equal an app back test's entries on the same bars.

## Decision

1. **A fourth source.** `LabSource` gains `{ kind: 'event', event, symbols, on, watch, count, cooldown, sessionOnly?, keep? }`. `event` is a strategy condition tree; `symbols` names the tickers of the builder's instrument ids. `on` is each S&P 500 stock or one named instrument (SPY, QQQ, the VIX, TQQQ, SQQQ, TLT, SVXY, XLE, IWM or an index member); `watch` is the same instrument, another named one, or every stock. `count` is the first bar it becomes true or every bar it is true. The cooldown is recorded with the run: the win's bars for a named instrument, 0 for each stock. Other types' runs and fingerprints do not change.
2. **What the form refuses.** `labEventProblem` refuses, in plain words, anything Pattern Lab's bars can't answer: quotes, VWAP, position values, metrics that need other data, standings across a group, yes/no metrics, other adjustments or sessions, another bar interval, and the VIX on anything but its daily values. Step 1 runs events on daily bars only.
3. **The same code as a back test.** `markLabEvents` (@tm/backtest) builds the back test's own market view over the same bars (carried bars left out, indices only watched), steps the engine's clock (every bar end of the instruments the event reads, inside the search period) and decides with the shared trigger code: the first bar is "as soon as it becomes true", every bar is "while it is true", and the window's wait is the trigger's cooldown (W + 1 evaluations).
4. **The gate.** `labEventBacktestEntries` runs the event as an app strategy's Enter when, each firing opening its own cycle, and returns its Entry firings and its counts of bars evaluated, true and unknown. CI compares both sides exactly on 23 cases (four events, four ways of counting, a named instrument, gaps, carried bars, VIX days missing). On the ML host, `tm-companion lab-event parity` makes the same comparison on its own bars for the design's first events.
5. **The run on the ML host.** The companion works an event run out itself, with no Python: it reads each series through the end of the search period only (no lockbox price), one stock at a time, keeps for each stock only the events on days it was a member, counts them at the run's start and stops at once with the count when there are too few (30 separate events in 3 years for a named instrument, the engine's 200 in 3 years for each stock). The result (`LabEventRunResult`) holds the count, up to 2,000 events with their entry days, the verdict line and the data notes; only dates and tickers go up. The cloud hands event runs only to a host whose `knows` names them.
6. **The ETFs.** TQQQ, SQQQ, SVXY and IWM join the context tickers the lake prices daily (TLT and XLE were priced already). SVXY is read from 2018-03-01 only.

## Consequences

- What happened after the events (the shared tables, the scorers, both yardsticks, the control, the first screen and the tally) comes with step 2; a step 1 run ends at the count and the list.
- The four ETFs also reach the ML feature store's instrument list as context rows; no existing row changes.
- The editor context gains an optional `contextName`, so "This instrument" reads "Each stock" on the run form.

## Step 2, part 1: the "what happened next" tables (N969, 2026-12-31)

7. **One table per bar size.** `lab.next_1d` and `lab.next_1h` hold one row per instrument and bar (@tm/domain `labNextRow`): the moves after 1, 2, 3, 5, 10 and 20 bars, the largest rise and fall within 10 and 20 bars, and the bars until ±2, 3, 5 and 10% were first reached, all from the next bar's open (the entry). Every row carries `window_end`, the day of its 20th bar: a search run reads only rows whose window ends inside its search period. A bar has no row while its 20 bars aren't in, when a long gap falls inside the window, or when a price it needs is missing.
8. **The basket.** `lab.next_basket_1d` and `lab.next_basket_1h` hold the S&P 500 members' average per bar (and the share that reached each level within 20 bars), for runs watched on every stock and for the average-stock yardstick.
9. **The refresh.** An instrument is worked out again from the first year whose bars changed, starting 21 bars before it: daily bars by a print of each instrument-year in `lab.bar`, hourly ones by when their stock-year was laid out (`lab.bar_state_1h`). The basket follows from the first changed day, or in full when the member list changed. It runs in the nightly intraday job after the intraday tables, inside the night window and never while a day run is loading; `tm-companion lab-event next [--bar 1d|1h] [--all]` does it by hand. A refresh equals a full build (CI).
