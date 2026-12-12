# ADR 0196: Limits lifted for platform admins and for Alpaca Algo Trader Plus

- **Status:** accepted
- **Date:** 2026-12-12
- **Design refs:** N707, N708, N709, N710. Limits inventory report (Drive, 2026-12-12) and Yong's go
  the same day. Amends ADR 0022 (plan limits for admins), ADR 0025/0026 (rate limits), ADR 0063
  (5-minute back test range), ADR 0029 (price chart ranges), ADR 0030 (screener) and ADR 0101 (watch
  list). Builds on ADR 0160 (SIP and OPRA) and ADR 0178 (per-key budget that follows the plan).

The app-key Alpaca account moved to Algo Trader Plus on 2026-12-05 (SIP history from 2016,
10,000 market-data requests a minute; the trading API stays at 200). The request budget already
follows each key's reported limit (ADR 0178). A number of other limits were still sized for the
free plan or for members, and held the admin's research back.

## Decision

1. **Admins (N707).** `connectedAccounts` joins `ADMIN_EXEMPT` (in the app: connecting or turning
   an account on; the worker's account discovery can't call `is_platform_admin()` and still lists an
   extra account off, to be turned on by hand). `ADMIN_ALLOWANCES.concurrentBacktests = 25`, so a
   batch can be queued; the worker still runs one back test at a time. Every per-minute limit of the
   web API is multiplied by `ADMIN_RATE_FACTOR = 10` for an admin (changes 120 → 1,200, back test
   starts 20 → 200, screens 10 → 100, …), and an admin's AI agent connection gets 600 calls a minute
   instead of 60. Feature gates and paper risk limits still apply to admins.
2. **Back test ranges (N708).** `MAX_RANGE_DAYS` is 11 years on daily bars (back to 2016-01-04), 3
   on hourly and 184 days (any six calendar months) on 5-minute, for everyone. A 10-year look-back
   is offered. New runs still open on a year (a month on 5-minute bars), so a default run is no
   bigger than before. `MAX_BACKTEST_BARS` (1.2M) is unchanged and still refuses a run too big for
   the worker's memory, naming what to shorten.
3. **Speed (N709).** A stock screen sends 12 requests at once (`SCREEN_PAID_CONCURRENCY`) on a key
   whose replies reported a market-data limit above the free plan's 200, otherwise 3. A back test
   loads 8 series at once (`LOAD_CONCURRENCY`); results are kept in plan order. A failed optional
   member leaves all its series out.
4. **Charts and watch list (N710).** Price charts gain a 10Y range (daily bars), 5-minute bars up to
   1M and hourly up to 1Y (`price_chart_range` check gains '10y', migration 0170); a chart's view may
   hold 2,600 bars. Watched prices are asked for every 2 seconds in the session (was 5).

## Kept

The memory caps (`MAX_BACKTEST_BARS`, `MAX_PAPER_BARS`), which protect the shared worker; the 5 s
runtime pass (each pass also calls the trading API, still 200 a minute); the quote hub's 2 s REST
fallback (Plus keys use the stream); the IEX and delayed-SIP fallbacks; the 60 s stale-price rule;
Cboe's delayed index quotes (Plus has no index data).

## Consequences

An admin's queue can hold 25 runs ahead of a member's. Longer single runs take longer and come
closer to the bar cap. A member's own free key keeps the old screen pace and is refused recent SIP
as before.
