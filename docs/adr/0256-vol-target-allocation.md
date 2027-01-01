# ADR 0256: Vol-target allocation, a strategy kind of its own

- **Status:** accepted (2027-01-01). Brief "vol-target allocation" (brief-for-claude-vol-target-2027-01-01.md, Drive 1kn7jH3Sz4mQfisx0bnJiq8pPSi2_SrQv), built at Yong's "build what it asks for" (2027-01-01).
- **Date:** 2027-01-01
- **Design refs:** N994.

## Context

The brief asks for one strategy: leverage = target volatility ÷ the 1× instrument's realized volatility (21 trading days of daily simple returns, sample standard deviation, × √252, read at a close that its own return includes), floored at 0 and capped (default and most 3×). At L ≤ 1 it holds L in the 1× instrument and the rest in cash; above 1 it holds the blend a = (3 − L)/2 in the 1× and b = (L − 1)/2 in the 3× instrument, which is L× exposure. It rebalances weekly (the week's last close) or daily, fills at the next open, with 5 bps and cash at 0%. The brief keeps it apart from the state machine's states and rows.

## Decision

1. **Its own form.** `vol_target` (volTargetVersion 1) beside rules (schemaVersion 7) and `state_machine`. It stores `allocation` (both instruments, target %, window, cap 0 < cap ≤ 3, cadence, band in points, default 0) and reuses the state machine's `execution` and `risk` schemas. A carrier (as for a machine) lets the shared readers run it; it has no states, rows, replay or confirmation.
2. **Realized volatility is the existing `volatility` metric** (sample stdev of daily simple returns × √252) with `window` = the strategy's window. The decision function `volTargetDecision` is shared by the back test and the paper runtime.
3. **Weights are new; the rebalance arithmetic is shared.** `volTargetWeights` solves the blend; `planRebalance` (whole shares, the 0.5% leg band) turns it into legs, as for a state machine switch.
4. **Its own engine (`voltarget@1`) and paper runtime.** Decided at a close, sells at the next open, buys next from the cash the sells left, sized at the open's price. The first decision close before the run's first day sets the start blend (no extra trade on day one). Back tests run on Railway whatever the "Back tests run on" setting, since the Studio's engine install does not have this engine yet; a run pinned to the Studio is refused.
5. **UX.** The page leads with one plain line, "Target leverage 1.6× (21-day vol 15.6% vs 25% target): 70% QQQ / 30% TQQQ", then the parameters in words; fields, risk and each decision close are collapsed. The connector states the parameters but not the current leverage, which is built from prices (N964).
6. **Not built:** the cap-1 variant as a deliverable, a T-bill residual (BIL/SGOV is only an option), flatten-at-close timing.

## Consequences

- Rules and state-machine strategies, their engines and their runs are unchanged; existing back tests re-run to their old results.
- The band is there (0 by default, as in the offline results); at 2 points a weekly run skips a rebalance when every weight is within 2 points of its target.
- A daily loss limit in the back test halts rebalance buys for the day, as it halts entries elsewhere.
- Known difference from the brief's offline numbers: the offline script applies the new weights close to close with costs at the start of the effective day; the app fills at the next open and trades whole shares.
