# ADR 0183: Options back tests fill at the first 30 minutes' trades

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** review "Alpaca Plus data not yet used" (Drive, 2026-12-09), item 5; Yong
  2026-12-09, decision card "Alpaca has no historical option bid/ask. How should options back
  tests fill instead?": "Use real early trades"; N664. Amends ADR 0123 §11 and ADR 0132 (fills).

## Context

The review proposed filling options back tests at historical OPRA bid/ask. Alpaca keeps no
historical option quotes: its option history is trades and bars (from February 2024); only the
latest quote is served. Options back tests filled at the contract's daily bar open, the first trade
of the day, which for a thinly traded contract can be one lot hours after the open.

## Decision

1. **Fill price.** An options order in a back test (rules-form or options process) fills at the
   volume-weighted price of the contract's OPRA trades in the first 30 minutes of the session:
   Alpaca's 30-minute option bar that starts at the open, read for its `vw`. Slippage (percent of
   premium) applies on top, as before.
2. **No early trade, no fill.** A contract with no trade in those 30 minutes does not fill that
   day: the order waits as it does for a day with no bar (rules form: keeps working; processes:
   waits up to 5 trading days, then lapses; a sold set waits as one). Its daily close still marks
   and decides.
3. **Expiry and marks unchanged.** Closes at expiry, marks and decisions read the daily bars as
   before.
4. **Labelled.** Each such run carries the warning "Options fill at the volume-weighted price of
   each contract's trades in the first 30 minutes after the open (OPRA); a contract with no trade
   then doesn't fill that day and its order waits". Runs without it filled at the daily open.

## Consequences

- Fills reflect the trading near the open rather than one print, and back tests no longer fill
  contracts that did not trade early, which a paper order at the open could not have filled
  either.
- One more option bars request batch (30-minute bars, 13 per day per contract) for each set of
  contracts a run picks, well inside the Plus budget.
- Still trade prices, not quotes: results keep "Options priced from trade prices, not quotes".
