# ADR 0154: Undefined-risk sold sets — modelled and back tested, a broker test, Start refused

- **Status:** accepted; item 3's "sold set only" scope widened by ADR 0171 (the credit-multiple stop on any sold block, single sold legs too)
- **Date:** 2026-12-04
- **Design refs:** N560, N561. Undefined-risk brief v0.2 (Yong, 2026-12-03), §1–§3; Claude's
  review of v0.1 (Drive 1fFlzpPOHYmFoRC4pjA6PMaNyCmLh_L4INKoLwAYPLsI) and Yong's settlements of
  2026-12-03. Builds on ADR 0127 (options processes), ADR 0132 (process back tests, sold sets
  never assigned), ADR 0139 (the one option reserve rule, O313).

## Context

S00110-SD "Short Straddle — SPY" sells an at-the-money put and call as one set. Sold-set
validation (N431) refuses any set that sells more of a right than it buys, so the strategy can't
be back tested. Alpaca, the only broker in the app that trades options, says it supports no
uncovered short options strategies, and its multi-leg orders are accepted only when every leg is
covered; the built-in paper broker trades no options.

## Decision

1. **P0b, the broker test (N561).** One naked SPY call, 1 contract, sold to open as a marketable
   limit on the options paper account, once, during market hours, under one fixed client order
   id (`tm-probe-uncovered-1`). A refusal is logged verbatim; a fill is bought back at once at
   market; an order unfilled after a minute is cancelled. It runs only while the worker's
   `UNCOVERED_PROBE_ACCOUNT` and `UNCOVERED_PROBE_DATE` are set, and they are unset afterwards.
   No run, intent or cycle is made: it tests the broker, not a strategy.
2. **P0a, undefined-risk sets modelled and back tested (N560).**
   - A block carries `allowUndefinedRisk` (default off, absent). Off: the two errors
     `process_set_naked_call` / `process_set_naked_put` stand word for word. On, on a set that
     sells more of a right than it buys: one standing warning `process_set_undefined_risk`, shown
     in the builder (with the stress estimate beside the setting), in the strategy's validation,
     and in its plain-words summary. On a defined-risk set it is an error; it is dropped when the
     block stops being a sold set.
   - **Stress loss** (`optionStressLoss`): the legs' intrinsic payoff at S × 0.85 and S × 1.15,
     the worse side, × 100 × sets, credit not counted, any debit added (the `optionReserve`
     convention). One SPY straddle at 739 with SPY at 739.22: 850.103 − 739 = 111.103 a share,
     $11,110.30 a set.
   - `soldSetReserve` returns the stress loss for such a set at the underlying's price, so back
     test buying power reserves it while the set is open and refuses an entry the cash can't
     fund, with the reason recorded. The builder's suggested limits become units × the stress
     estimate (every leg at the money) + 10%, rounded up to $1,000, in place of the notional.
   - **Start is refused** before any other step of the plan: "Alpaca does not accept uncovered
     short options." (`UNDEFINED_RISK_START_REFUSAL`, reason `undefined_risk`), until P0b says
     otherwise.

3. **P1, a credit-multiple stop on sold sets (N565).**
   - A block exit `optionStop` with `multiple` M (above 1, up to 100), on a sold set only
     (`process_stop_not_sold_set` otherwise). It fires when the set's buy-back cost reaches
     M x the credit, inclusive. The net loss at the trigger is (M - 1) x the credit, and every
     label says what the trigger is: "Close the legs when buying them back costs M x the credit
     (a net loss of M - 1 x the credit)".
   - The credit and the buy-back cost are the set's `setPosition` (O296): the legs' filled open
     prices netted, against what closing every leg costs now: the mids on paper (read on the
     profit target's cadence) and the day's closes in a back test. The close goes as one set
     order under the existing exit path (a failed set close goes leg by leg); a back test
     closes at the next open, as the profit target does.
   - Fixture (brief section 4): credit $6.20, M = 2.0 fires at $12.40 and not at $12.39; the net loss
     there is $6.20.

4. **P2, the IV-percentile entry gate (N566).**
   - A block setting `ivGate.minPercentile` P (0 to 100) on any options block (an error on an
     Asset block). The block opens only when the underlying's stored `iv_percentile_252d` is at
     or above P. No new table or series: it is the signal stock strategies read as the metric
     `options.iv_percentile_252d`.
   - The reading is `signalAt`, the stock-strategy rule unchanged: the latest stored day whose
     close has passed, at most 5 trading days old. A back test decides at the day's close and so
     reads that day's row; paper decides during the session and reads the previous close.
     Unknown (no row in 5 trading days, or a row still under 120 days of IV history) sits the
     day out.
   - A sit-out is recorded: in a back test as the decision's Why line and in the report's
     `ivGate` (unknown and below days, the first day a percentile was read, months unknown at the
     start); on paper as an `option_sit_out` row with the reading's words (uncounted for the
     reject pause), tallied in `ivSitOuts`, with a notification from the third day.
   - The strategy page shows the gate and the latest stored reading with its history depth.
   - Differences from section 5's wording, kept on purpose: (a) a missing day reads the last stored
     day for up to 5 trading days, not unknown, so SPY's 2026-11-20 to 27 gap (5 trading days)
     carries 11-19's reading; (b) the percentile is the share of the prior 252 days at or below
     today's (today not in the window), x100.

## Consequences

- Process back tests apply no strategy-exposure limit to any process (they never did); the
  stress loss reaches them through buying power. Account monitoring needs no change while no
  undefined-risk position can exist at the broker; if P0b ever passes, the Accounts card's
  per-expiry reserve (`openOptionGroups`) must read the stress loss where `optionReserve` is
  undefined, and the paper runtime's sold-set reserve must pass the underlying's price.
- Sold sets are never assigned in back tests (ADR 0132), so a short straddle's back test
  closes it on the session before expiry (2% rule) or on its block's exits.
