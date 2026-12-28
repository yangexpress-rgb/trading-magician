# ADR 0232: Discovery runs on 1-minute bars, on each year's most traded members

- **Status:** accepted (2026-12-27; the owner picked "100 most traded stocks, all years" at 18:11 New York, from the options in Drive, "1-minute bars in discovery: options, 2026-12-27")
- **Date:** 2026-12-27
- **Design refs:** N916; design doc §16.9. Builds on ADR 0230 and ADR 0231.

## Context

The store holds 1-minute bars for every stock from 2016. Every stock on 1-minute bars would be about 780 million bars and 600 GB of tables, and a three-year search would need about 90 GB of memory, more than the Studio's 64 GB.

## Decision

1. **Stocks.** Each year, 1-minute bars cover the 100 S&P 500 members with the most dollar volume a day (as traded) over the year before, chosen among the members on the year's first session (`minuteUniverse`). SPY and QQQ are added for the market context. The choice uses only days before the bars, so it looks at nothing it then tests. The first year, 2016, has no year before: its first 20 sessions choose, and its bars start the session after them. A run's ranks are across these stocks. A member-day without a bar is counted as unpriced only for a chosen stock.
2. **Bars.** Regular hours, 390 a day, or 210 on a 13:00 close, as traded from the store's 1-minute bars and scaled by Pattern Lab's daily factors. The app's bar provider has no 1-minute bars, so the store module gains `minutes(symbol, from, to)`. It reads the store's own Alpaca-shaped 1-minute route. The first minute opens at its first trade, not at the opening auction.
3. **Everything else is the 5-minute build at another size.** The tables are `lab.*_1m`, the column `minute` takes the place of `hour`, and the commands are `lab-hourly … --bar 1m`. A 1-minute run runs alone, like a 5-minute one. The form's defaults are forward 30 bars, triple barrier +0.5% / −0.25% over 60 bars, and spike +0.5% within 30 bars.
4. **Size.** About 160 million bars and about 120 GB, about the same as all stocks on 5-minute bars. A three-year search holds about 18 GB.

## Not yet

- Every stock on 1-minute bars. That would need an engine that reads a year at a time, which is option 2 of the options document.
- Keeping the tables up to date each night, and the lockbox for 1-minute candidates.

## Amendment 2026-12-28: missing minutes are carried

The Studio's 2024 trial found that the store's 1-minute bars leave out minutes with no round-lot
trade: 8,422 of 25,234 full stock-days had fewer than 390 bars, and BKNG averaged 150 a day.
Features and labels count bars, so for such a stock "N bars back" meant N trades back. The build
now fills each minute after the day's first trade that has no bar with the bar before's close
(open, high, low and close) and no volume, up to the session's close. Minutes before the day's
first trade stay out, since filling them would need a later price. Hourly and 5-minute bars are
unchanged.
