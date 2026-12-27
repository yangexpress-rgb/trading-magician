# ADR 0230: Discovery runs on hourly bars

- **Status:** accepted (2026-12-27; the owner said yes at 12:58 New York to building the hour bar first and 5-minute bars after it; plan in Drive, "Hourly bars in discovery: plan, 2026-12-27")
- **Date:** 2026-12-27
- **Design refs:** N912 (hourly bars), N913 (hourly features, ranks and market context), N914 (hourly labels, and period `1h` on in the objective, the form, the cloud and the engine); design doc §16.9. Builds on ADR 0228 (the common design reserved `1h`) and ADR 0227 (bars from the market store).

## Context

ADR 0228 reserved the period `1h` so that hourly runs would need no redesign. The Studio's market store holds 1-minute bars from 2016-01-04 and serves the app's own hourly back-test bars from them (N844, N847). What was missing were the bars, signs and labels per hour in Pattern Lab, and the engine running on them.

## Decision

1. **The bars are the app's hourly back-test bars.** They are regular hours on clock hours: 9:30–10:00, then 10–11 up to 15–16, so 7 a day and 4 on a 13:00 close. The first bar opens at the official opening auction. They are read through the store module back tests use, as traded, and scaled by each day's factors from Pattern Lab's own daily bars (adjusted close ÷ close as traded, the same for volume). So an hourly series joins its daily one exactly, every repair of the daily bars included. Only days `lab.bar` holds get hours, so the daily vetting (listings, former members, reused tickers) cuts the hours too. `tm-companion lab-hourly build` lays them out a stock-year at a time into `lab.bar_1h`. Each stock-year is recorded in `lab.bar_1h_state` with the store version it came from. Each day's last hourly close is checked against the daily close as traded, and the result is reported. It is not a gate: the 15:00 bar ends on the last trade, not the closing auction, so about 97% of days match within T1, and the largest differences are about 0.2%, on month-ends and expiry Fridays (trial of 2024 on the Studio, 176,046 days). For the same reason, the hours hold about 88% of the day's volume.
2. **New tables only.** Fit note 3 of ADR 0228 applies, so nothing daily changes and Run 8's fingerprint stays. The new tables are `lab.bar_1h`, `lab.feature_1h`, `lab.feature_rank_1h`, `lab.market_1h`, `lab.column_manifest_1h` and `lab.label_1h`. Feature rows are float32 `bytea`, so the engine reads a year of them with one `frombuffer`. That's 11 million rows, about ten times the daily ones.
3. **The columns** (`labHourlyColumns`):
   - The daily library's own families, counted in hourly bars.
   - `hour`, the bar of the day.
   - `since_open`, the move since the day's first open.
   - Twelve daily features as at yesterday's close (`day:…`).
   - The ranked families ranked across that hour's members.
   - The market context: SPY and QQQ in hours, VIX as at yesterday's close.

   Nothing reads a value from after the bar. `tm-companion lab-hourly features` works them out from `lab.bar_1h`.

4. **Labels** are the same `labLabels` over each stock's hourly bars: entry at the next hour's open, holding counted in hourly bars, nights skipped but held through. The long-gap test runs on the bars' New York days. A named rule may name only its period's columns.
5. **The engine's "days" are the bars.** Excess is over the stocks' average in the same hour, and the walk-forward years are the bars' years. The purge and the control's shuffled blocks are counted in sessions, so they are 7 bars a session long (`Dataset.bars_per_day`). The minimum counts of event days and holding periods stay in bars, so they are looser on hours. The shuffled control and the corrected score are what guard the verdict there. The search's screen keeps its sample of 150,000 training rows a year.
6. **On with a restart.** The companion says it knows `1h` (`LAB_ENGINE_KNOWS`) only from this build, so the cloud hands an hourly run only to a companion restarted on it. The hourly tables are laid out before that, with the CLI, without a restart.

## Not yet

- Keeping the hourly tables up to date each night. For now they are laid out again by the command.
- Scoring an hourly candidate in the lockbox.
- 5-minute bars.
