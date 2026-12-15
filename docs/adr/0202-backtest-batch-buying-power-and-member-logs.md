# ADR 0202: Back test buying power counts unfilled opening orders; group Entry logged per member; run_backtest refuses unknown inputs

- **Status:** accepted
- **Date:** 2026-12-15
- **Design refs:** N728, N729, N730. Yong's back test reporting note v0.1 (Drive, 2026-12-14) on
  S00393-SD / S00394-SD and the mechanism report (Drive, 2026-12-15). Amends ADR 0138 (fit at the
  fill) and N537 / ADR 0148 (capital is the version's own) only as stated.

## Context

An external agent's runs of two S&P 500 groups showed three problems:

1. "Rules and full logs" reported every "this stock" Entry condition as no data on every bar and
   "fired 869 times", and the API's `get_backtest` gave every group cycle "Not decided" Why lines,
   while the cycle card showed real values. The rollup was recorded once a day, only on days with
   an entry, against the group view with no member bound; the API read that row.
2. S00394 averaged 207.5% exposure under a no-leverage rule. The back test's buying-power check
   counted filled positions only, so every buy decided on one close passed against the same cash,
   and the fill re-check capped at the strategy exposure limit, not equity. On 2025-12-16 ten
   $10,000 buys filled on $10,000. Paper already counts working orders (N278).
3. `run_backtest` silently dropped an `initialCapital` the agent sent.

## Decision

1. **N728.** The back test's pre-trade check adds the unfilled part of working opening stock orders
   (not closing, flatten or options combo orders), valued at the price they were decided at, to the
   gross exposure for the strategy exposure and buying-power checks, and for risk-sizing caps. At the
   fill, `fitAtFill` also cuts an opening order to equity minus what is held (marked at that bar's
   closes), recorded as `cappedBy: 'buying_power'`. The Assumptions line states this rule.
   Options orders keep their own reserve rules (unchanged).
2. **N729.** For a group whose Entry reads "this stock", each selected member is recorded with
   `withContext` (the same binding the decision and `pick.enterWhen` use); the decision reads that
   row's truth. Counts are member checks (stock-days); `fired` counts stocks entered, with the
   cycle number on the row; `perMember.days` / `firedDays` say over how many days. Only true rows
   are kept (memory stays bounded on big groups); a true member not entered is marked
   `cycle_open` (held) or with the halt. `get_backtest` reads `pick.enterWhen` when a cycle has one,
   so older runs read right without a re-run.
3. **N730.** `run_backtest`'s input is strict: `initialCapital` is refused with a message naming
   `update_strategy`; any other unknown field is refused by name. Stored capital stays the only
   source (N537).

## Consequences

Strategies that decided several opening orders on one close with too little equity now fill fewer
of them; nothing in the recorded corpus did (all 348 back test tests pass unchanged; the corpus
fingerprint maps the reworded Assumptions line to the old wording). Old group runs keep their old
rollup until re-run; their API Why lines are fixed at once. The REST start route still ignores a
capital the web form never sends.
