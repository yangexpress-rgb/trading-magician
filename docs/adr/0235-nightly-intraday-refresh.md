# ADR 0235: The hourly, 5-minute and 1-minute discovery tables catch up each night

- **Status:** accepted (2026-12-28; the owner asked at 20:20 New York: "can you make the daily pick up job to cover all these bars as well?")
- **Date:** 2026-12-28
- **Design refs:** N938; design doc §16.9. Builds on ADR 0230, ADR 0231 and ADR 0232.

## Context

Pattern Lab's daily bars catch up after each night's store update: the companion copies the store's daily bars into lab.bar and works out the daily features. The hourly, 5-minute and 1-minute tables were built in one go from the command line, so they stopped at the day they were built. Their bars are scaled by lab.bar's daily factors, so a corrected close or a dividend that re-adjusts a stock's history also leaves them behind.

## Decision

1. **A companion job, `lab-intraday`.** Every 15 minutes it looks whether a bar size is owed a refresh: a copy into lab.bar (lab.bar_copy) newer than its last finished refresh, once the daily features are in for the newest daily bar. It starts only between 22:00 and 05:00 New York and never near an outlook window, and it runs in the background, one bar size after another (1h, 5m, 1m), so the hello and discovery runs never wait on it. `tm-companion lab-hourly refresh [--bar …]` does the same by hand.
2. **Which stock-years are laid out again.** This year's, every night, so the new session comes in and a new member gets its year. An older stock-year only when the print of its daily bars changed since it was built: each stock-year's state row now keeps an md5 of its year's daily closes and volumes (as adjusted and as traded). A stock-year built before prints were kept takes the current print as its own, unless a copy replaced one of its daily bars after it was built (lab.bar_prior), in which case it is laid out again.
3. **Features from the first day that can have changed.** Per stock: from the first day of its earliest changed year, or from the last day already written for this year's new session. The stock's whole history is read, and only the rows from that day on are written again, so they are the very bytes a full rebuild writes. Then the ranks, a month at a time, and the market context, from the earliest such day on.
4. **Cut off by a restart.** The stocks still owed features are kept in lab.intraday_refresh and done by the next pass; the copy counts as done only once they are written.

## Costs

Most nights: this year's stock-years (about 3 minutes hourly, 12 minutes 5-minute, 6 minutes 1-minute) and the features and ranks of the newest days. A night with dividends lays out every year of those few stocks again and ranks every month again, about an hour more for 5-minute bars.

## Not yet

- A stock that would enter or leave a year's 100 most traded after a correction keeps its 1-minute year as chosen.
- Labels are worked out by each run, so nothing changes there.

## Amendment 2026-12-29: the whole history is read

The first version read only 1,500 bars before the refreshed day. The Studio's test on the live hourly tables (store version 49) found 16 of 918 stocks whose refreshed features differed from a full rebuild: the 16 whose older years were laid out again. Running sums and Wilder's smoothing started from a later bar round differently in the last bit, and over a year of rows some float32 values came out one step apart. A refresh now reads each stock's whole history and writes only the rows from its day on.

## Amendment 2026-12-30: refreshes and discovery runs take turns (N951)

A refresh rewrites a bar size's bars, features and ranks in place, and a discovery run on that bar size reads them, so the two must not overlap. Now:

- The nightly job does not start a bar size's refresh while a discovery run on that bar size is working (`LabRuns.busyOn`). That bar size stays due, since its copy is not marked done, and a later pass of the same night does it. If the run lasts past 05:00, the refresh is done the next night.
- A discovery run on hourly, 5-minute or 1-minute bars does not start while a refresh of its bar size has begun and not ended (`intradayRefreshing`, from `lab.intraday_refresh`). It says why on its page and starts by itself afterwards. A refresh that was cut off by a stop counts as ended after 8 hours; the next night's refresh then finishes what it still owes.
- Daily runs are not affected.

## Amendment 2026-12-30: owed stocks written as text (N952)

On the Studio, every nightly pass from 22:05 NY on Dec 29 failed with `The "string" argument must be of type string…`. The companion's connection is shared with drizzle (`localDatabase`), which replaces postgres.js's JSON serializers, so `sql.json(...)` sent an unserialised object. `lab.intraday_refresh.owed` and `result` are now written as `JSON.stringify(...)::text::jsonb`, as the rest of the companion does. The test runs on a connection that has gone through drizzle.

## Amendment 2026-12-31: dates too, fixed at the connection (N967)

The first refresh after N952 worked through the hourly bars, features and ranks and then failed on its last statement, which marks the bar size done: it handed a `Date` to the same shared connection. So the hourly refresh stayed owed, the 5-minute and 1-minute ones never began, and each later pass would have done the hourly work again and failed the same way.

The fault is the connection's, not the statement's: `localDatabase` lets drizzle replace the connection's date and json serializers with ones that pass a value on untouched. It now sets them to write a `Date` or an object as text and to pass text on, which is what drizzle hands over, so no query on the shared connection can fail this way again. Reading is unchanged: a timestamp comes back as text there, and code that needs a date makes one. A test runs a whole refresh of the three bar sizes on such a connection, from its first statement to its last.

## Amendment 2026-12-31: months read by their index, and stock-years that left the 1-minute list (N978)

Agreed with the owner on Dec 31 (design "Faster dividend nights", Steps 1 and 1b). That morning's 5-minute refresh took 2 hours 17 minutes and the 1-minute one 1 hour 28 minutes, with the disk busy and the processor nearly idle.

- **Months.** The ranks are worked out again a month at a time from the first changed day, which on a dividend night is 2016. Each month's rows were asked for by `day`, which has no index, so every month read the whole feature table. They are now asked for by `ts` as well, which has one, a day wider on both sides. The rows, and so the ranks, are the same.
- **Stock-years off the 1-minute list.** A corrected price can take a stock off a year's 100 most traded. Its 1-minute bars stayed, but the refresh laid out only stocks on the list, so such a stock-year counted as changed every night, was never laid out again, and had that year onwards ranked again each time. A refresh now lays out every stock-year the table already holds. This replaces "Not yet", first point: such a stock-year stays as chosen, and follows the daily bars.
- **Times.** Each refresh notes how long its steps took (`stepSeconds` in `lab.intraday_refresh.result` and in the log).

Still open, only if a dividend night takes more than an hour: ranking several months side by side, and the 5-minute and 1-minute refreshes side by side.
