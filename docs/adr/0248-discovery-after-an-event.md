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

## Step 2, part 2: what happened after the events (N970, 2026-12-31)

10. **One figure judged: the move over the window**, from the next bar's open to the close of the window's last bar (the tables' moves). Costs cancel in a difference, so the verdict is judged without them; the average trade after costs (the app's hold of the window, sold at the next open) is a line of its own. The spike share uses the app's own spike (a close at least X% above the entry fill).
11. **Each stock watched on itself**: the events' excess move against the average member on the same day, one equal-weight basket a day over every session (0 without events), its Newey-West t with the window's overlap; second yardstick the average of the members in the same tenth of their own 20-day volatility on that day; a month-block t beside it.
12. **A time series** (a named instrument watched on itself or on another, or on the basket of every member): separate events kept a window apart; first yardstick every other bar of the watched series; second the matched bars (same year, not an event bar nor inside an event's window, same VIX third, the 5 nearest by 20-day volatility; then the neighbouring years; then left out). More than 20% left out: the matched yardstick "can't be judged" and the event can't hold up. The VIX watched: paths only.
13. **Control**: 1,000 copies with each event moved to another bar of the same year in the same VIX third (each stock keeps its own count; a time series keeps a window apart), seeded by the run's id. A yardstick passes when its figure (t value, or the difference for a time series) is above the copies' 95th percentile and above zero; to hold up, both pass. The share of copies that would pass both is the run's chance pass rate; the tally line adds them over the event runs judged so far.
14. **The first screen**: the verdict sentence in four forms, the count line, the tally line, the average path beside both yardsticks with the window marked, the move, the spike share and the typical largest fall; then sections A (moves after 1 to 20 bars, only the window's tested), B (bars until ±2, 3, 5 and 10%, with the share that never got there), C (the way to the spike and the worst fall before it), D (year by year, without 2020, the share from the five largest events) and "How this was judged". Section E comes with step 3.
15. For each stock, what is watched is the same stock; the form refuses another choice.

## Step 2, part 3: events on the hour bar (N971, 2026-12-31)

16. **Hourly event runs.** An event run may use the hour bar: the event reads Pattern Lab's hourly bars (`lab.bar_1h`, 9:30 to 10:00 then on the hour) for SPY, QQQ and the members, and the VIX on its daily values (the last close before the bar). The ETFs have no hourly bars yet; the form says so. `markLabEvents` and the gate's back test take each instrument's interval, and the gate's CI cases now include hourly events.
17. **Matching and the control on hours** keep the part of the session too (first hour, middle, last hour) beside the VIX third, which is the day before's close. "Inside one session only" leaves out windows that would cross a night; otherwise a data note counts the events whose window crossed one. An hourly bar is named by its New York day and the time it ends ("2019-03-04 10:00").
18. `tm-companion lab-event parity --bar 1h` runs the gate on the ML host's hourly bars.
