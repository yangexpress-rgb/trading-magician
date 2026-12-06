# ADR 0167: Three daily measures for the Zhikong QQQ strategy

- **Status:** accepted
- **Date:** 2026-12-06
- **Design refs:** "Brief v0.1 — Three new state-machine measures for the Zhikong (智空) QQQ
  strategy" (Yong, 2026-12-06; Drive file id `1_yJ1kBQsLI3SxYAnltPykG_wUw5cfu14`), N628 to N630.
  Builds on ADR 0124 (state machines) and N290 (52-week measures).

## Context

Yong's Zhikong QQQ timing strategy (TongDaXin formulas) needs three readings the metric registry
did not have: the slope of a double-smoothed EMA (控盘), a smoothed 55-day stochastic J line
(趋势线) and the days since the highest high of a 500-bar window. This step adds the measures
only; the strategy's machine comes after Yong confirms its interpretation points.

## Decision

1. Each measure is a registry metric (`category: 'price'`, daily bars, unit number) over a
   catalog indicator kept out of the builder's indicator list (`INDICATORS_WITH_A_METRIC`), as the
   52-week and drawdown measures are: `double_ema_slope` over `DEMA_SLOPE`, `stochastic_trend`
   over `STOCH_TREND`, `days_since_high` over `HIGHEST_AGO` with the window as its period.
2. Seeding follows the library: `ema()` is SMA-seeded and the TongDaXin SMA(X, N, 1) is the
   `wilder()` recursion, seeded with the simple average of its first N values. A composed series
   is smoothed from its first defined value. The look-backs load enough warm-up for the seeds to
   fade (DEMA 8 × period + 1 bars; the stochastic its window + 20 × (k + d + smooth)); a machine
   replays from the first loaded bar anyway.
3. The stochastic's smoothing constants are params (`k` 5, `d` 3, `smooth` 3), so the builder
   shows them with the brief's defaults.
4. Price bases: the slope and stochastic read split- and dividend-adjusted bars like the other
   price measures (`ma_distance` in the same machine); days since high reads split-adjusted highs
   like its 52-week sibling, so window 252 gives the same values as `days_since_52w_high`.
5. The brief's fixture bars (Yahoo, personal use) stay out of the repository, as with the A3 bar
   files: the §5 expected values are in `zhikong-metrics.test.ts`, which runs on the file when
   `ZHIKONG_QQQ_BARS` names it and is skipped otherwise. The tests that always run check each
   measure against a plain recomputation from the brief's formulas (TongDaXin seeding) on a seeded
   walk, warm-up, no lookahead, and a machine using the three (validation, replay, back test Why
   lines).

## Consequences

No existing metric, indicator or machine changes value. Before a measure's warm-up its reading
is undefined, so a row that needs it is unknown and the state stays (ADR 0124). With daily
history from July 2020 (the old IEX start) `days_since_high{500}` would have no value until
mid-2022; with SIP history from 2016 (ADR 0160, unverified) it has a value from about 2018.
