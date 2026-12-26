# ADR 0224: Every back test is set against the market, after it has run

- **Status:** accepted
- **Date:** 2026-12-26
- **Design refs:** N883; design doc §7.3. Migration 0203.

## Context

On 2026-12-26 two strategies earned 0.90% and 0.78% a trade, clear of zero, while SPY earned 0.95%
and 0.80% over the same days. The result page showed the first figure and not the second. The owner
accepted a proposal that every back test shows itself against the market, with four additions.

## Decision

1. **Per trade.** Each closed trade is set beside SPY from its entry fill to its exit fill, at the
   open or the close it filled at. Two figures follow: the trades less SPY (what the picks added),
   and SPY over the trades' days less SPY over every stretch of the same length in the window (what
   the choice of days added). A run without cycles counts each holding, from none to none.
2. **t values cluster by entry month.** Under 20 trades or 6 months there is none, and the page says
   "too few trades".
3. **Split at the version.** Every figure is given for the trades entered before and after the
   strategy version was created. Those after are out of sample. While most came before, the page says
   in words that the version may be tuned on this period.
4. **Benchmarks.** SPY always; QQQ too for Nasdaq-100 members and funds on that index. The one symbol
   a strategy trades counts for timing only, and a strategy that trades SPY itself has no figure in
   the list's "vs SPY per trade" column. For leveraged, inverse and volatility ETFs the same ETF
   over the same days comes first, and SPY and QQQ are marked as including leverage. Bought, inverse
   and sold-short trades are also shown apart; beside a short sale the benchmark counts as sold short.
5. **Over the window.** Net return and drawdown beside SPY bought and held with the same capital and
   costs, and beside SPY held at the strategy's average exposure with the rest in cash. The equity
   curve has the first as a grey line. Options strategies get this half only.
6. **Made after the run, in one place.** `completeRun` marks a run due wherever it ran; Railway's
   worker reads what the run stored and the benchmark's bars, and writes the figures beside the run
   (`backtest_run.vs_market`). The run's own result, which parity between the two runners compares,
   does not change.
7. **Not filled in for old runs**, except once for the standing runs of strategies running on paper.

## Consequences

- The proposal said the figures would come from the store's bars. They come from Alpaca through the
  app, on the run's interval and adjustment, which are the same bars (ADR 0223's nightly check). In
  the engine they would need a new Local Companion for each change, and the runs of the two runners
  would have to carry them alike.
- They follow the run by a few seconds; a failure is tried five times, ten minutes apart.
- A strategy saved again starts a new version, so its out-of-sample part starts again too.
