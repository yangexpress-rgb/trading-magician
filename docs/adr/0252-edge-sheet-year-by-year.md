# ADR 0252: The edge sheet, finished: year by year, the five best trades, return per point of drawdown, 2016–2021

- **Status:** accepted (2026-12-31). Discovery value design v2 (agreed 2026-12-31, Drive 1yXJCHabKr2RVJpOFghv8YmmFO5cBU5ef), build B3.
- **Date:** 2026-12-31
- **Design refs:** N982. Adds to ADR 0224 (a back test against the market, N883) and N964 (what AI tools may read).

## Context

A back test's "Against the market" section already gave each trade beside SPY over the same days, its t value grouped by entry month, a timing figure and the split at the version date. Missing: year by year, how much the five best trades carry, and return per point of drawdown. Design v2 decision 1 also asks for 2016–2021 as its own block, "not confirmed as unseen", until the owner says whether those years were looked at when S00402 and S00429 were built. The read tools gave the difference without its t.

## Decision

1. A comparison gains `edge`: by entry year the trades, average trade and trades less SPY; the five best trades' returns summed beside all trades' (and the share, only when the trades sum to more than zero); the window's net return per point of its deepest fall, beside SPY bought and held; and the trades entered 2016-01-01 to 2021-12-31 with the usual figures (t needs 20 trades and 6 months).
2. The run page shows it under the per-trade table as "The edge, year by year".
3. The read tools' `vsSpy` gains `t`, the difference's t value grouped by entry month: a ratio, not a price. The edge's other figures stay out of the read tools (the allow-list names only what the design asks).

## Consequences

- Comparisons made before N982 have no `edge`; they are not rewritten. Running the back test again gives one.
- The 2016–2021 block keeps its label until the owner answers decision 1.
