# ADR 0265: Strategy Tune 1c, the diagnosis of a traced group run

- **Status:** Accepted (owner's word, 2 January 2027)
- **Numbers:** N1004 (builds on N998, ADR 0259)
- **Design:** Strategy Tune design v3 (Drive `1-Chp_fVV8zLAh6PXvwhDUnfo2vhpV4sb`), slice 1c = design v2 (Drive `1uVi2Tju3u0wAs7MEvTsuBs9e47OizGG-`) §4 items 1 to 4; results also without 2020 (v3 §1).

## Context

Slice 1b keeps, for a traced Selection group run (S00402), each session's groups and their next returns. The owner asked for the diagnosis on top of it: is the strategy entering late or leaving early, what each Entry comparison does, what the trades leave behind, and where the result comes from. He also asked (2 January 2027) that each listed name's next session be split at its open, overnight and daytime, with each group's means, as part of this slice rather than on its own; and that S00402's standing evaluation cover 2016-2026 in one run on the Mac Studio.

## Decision

1. **The next session split at its open.** The tracer keeps every member's open beside its close. Each listed name keeps `first` = [overnight, daytime] (the decision's close to the next open, then that open to its close, in %), and each group its mean of both per session (`firstMeans`); `groupReturns` pools them (`first`).
2. **Trades for the diagnosis** (`traceTrades`, percentages only, kept in the result). For each cycle: the decision close, fills, sessions held, net return; the trade open to open with its entry moved 3, 2 and 1 sessions earlier and later (`shifts.entry`) and the same for its exit (`shifts.exit`), and SPY over each span where the run loaded SPY's bars; the best and worst close while held; the closes 1, 5 and 10 sessions after the exit. On the Studio the companion adds each trade's VIX level on its decision day from Pattern Lab's stored market context (the same feature-day rule as the features).
3. **Item 1, timing.** `timingCurve` gives, for each shift, the trades it can be read for (a one-session trade has no exit moved earlier), their mean, and their mean change against their own real timing, raw and less SPY's change. Earlier entries are labelled "not tradable: the signal wasn't there yet" and are never a dial.
4. **Item 2, what each comparison does.** In the same traced job the run is simulated again, untraced, once for each Entry comparison taken out (`traceRemovals`): net return, worst drawdown, closed trades, mean trade, and trades less SPY with t grouped by entry month (the app's own `compareWithMarket` on the SPY bars the run loaded). A comparison under "any of" or "not" is listed and not run, because taking it out changes the logic rather than dropping a filter. The near-miss table of 1b stands beside it.
5. **Item 3, what it left behind** (`leftBehind`): the mean trade, best and worst close while held, what was given up from the best close to the exit, the closes after the exit, and trades that fell more than 5% and still ended up.
6. **Item 4, where the result comes from** (`resultSources`): by year of the decision, by VIX thirds of the trades' own VIX levels, by trade length, and the five best trades' share of the sum.
7. **The view** ("Diagnosis", under the group table) reads all of it for the year picked, with a "Without 2020" switch.
8. **The Studio's own bar limit for daily runs.** A daily workload headed for the Mac Studio may hold 2,300,000 estimated bars (`STUDIO_DAILY_MAX_BARS`). S00402 runs 2016-01-04 to 2026-12-23 in one run (about 2.21M: 727 point-in-time members over 144 months with warm-up). First set to 2.3M (ADR 0264's hourly size); then measured on 2 Jan 2027: that traced run with its four removal runs peaked at 5,384 MB heap and 6,209 MB RSS of the child's 8 GB heap. The run was first reported as about 1.41M bars (a refusal from before the point-in-time member list) and the owner set 1.7M on that figure; with the corrected 2.21M, which 1.7M refused along with the 2016-2024 What if runs (about 1.73M), the owner set 2.3M again the same day. It is raised only on a new measurement. Daily runs do not count toward the two hourly runs at once. Railway's limit is unchanged at 1.2M: the rule is the Studio's only (queued with the Studio's limit only when the run is headed there, checked again where the Studio claims it, and Railway's worker checks with its own).

## Consequences

- A traced group run takes longer by one whole run per Entry comparison (S00402: four). Its memory peak, removal runs included, is reported with the first 2016-2026 run: each Studio back test child now writes one log line at its end (`backtest_child_memory`: peak V8 heap used, sampled each second, and the process's peak resident size).
- Moved timing is open to open before costs, so its shift 0 differs from the cycle's net return by the costs and the fill's slippage; the figures compare shifts with each other.
- VIX thirds exist only for runs on the Studio.
- Not built here: "What if" (2a) and the search (2b); the tree model (item 5) goes with 2b.
