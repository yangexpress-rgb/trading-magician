# ADR 0231: Discovery runs on 5-minute bars

- **Status:** accepted (2026-12-27; the owner agreed at 12:58 New York to build the hour bar first and 5-minute bars after it. Coverage, all stocks and years with 5-minute runs one at a time, was the recommended option, and the project's coordinator chose it at 15:42 New York because it is easy to change later.)
- **Date:** 2026-12-27
- **Design refs:** N915; design doc §16.9. Builds on ADR 0230 (hourly bars), whose tables, columns and labels it repeats at another bar size.

## Decision

1. **The same build at another bar size.** The hourly code takes a bar size, `1h` or `5m` (`IntradayBar`). A 5-minute bar is one of the app's 5-minute back-test bars: regular hours, 78 a day, or 42 on a 13:00 close, with 9:30–9:35 first. It is asked from the market store as traded, scaled by Pattern Lab's daily factors, and checked each day against the daily close, as the hours are. The tables are the hourly ones with `_5m`: `lab.bar_5m`, `bar_5m_state`, `feature_5m`, `feature_rank_5m`, `market_5m`, `column_manifest_5m` and `label_5m`. The commands are `tm-companion lab-hourly build|features|status --bar 5m`. The hourly tables and runs are unchanged.
2. **The columns** (`labIntradayColumns('5m')`) are laid out as the hourly ones: the library counted in 5-minute bars, then `bar` (the 5-minute bar of the day, in place of `hour`), then `since_open`, then the same twelve daily features at yesterday's close. After those come the ranks across each bar's members, SPY and QQQ in 5-minute bars, and VIX at yesterday's close.
3. **Size.** Every stock and year is about 156 million bars and about 120 GB of tables. The ranks are now worked out a month at a time, for both sizes, so a year of 5-minute rows is never in memory. The engine counts a run's rows first and then fills one feature matrix a month at a time (`load_dataset_intraday`). A three-year 5-minute search holds about 18 GB of features.
4. **One at a time.** A 5-minute run starts only when no other discovery run is working. While it works, nothing starts beside it, and the runs after it in order wait for it.
5. **Defaults on the form:** forward 12 bars (about an hour); triple barrier +1% / −0.5% over 39 bars; spike +1% within 12 bars. The engine's purge and control blocks are 78 bars a session long.
6. **On with a restart.** The companion says it knows `5m` only from this build. The tables are laid out with the CLI first, without a restart.

## Not yet

- Keeping the tables up to date each night.
- Scoring a 5-minute candidate in the lockbox.
- Each run's labels stay in `lab.label_5m`, about 3 GB for a three-year search, until they are cleared.
