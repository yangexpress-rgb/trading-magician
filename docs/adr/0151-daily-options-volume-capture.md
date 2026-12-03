# ADR 0151: Daily options volume capture

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N555; migration 0146. Yong's request of 2026-12-03 (capture only: no factor,
  no UI, no signal). Builds on ADR 0047 (the daily options recording), ADR 0115 (Core and Research
  Stores) and ADR 0134 (Alpaca's indicative chains).

## Context

The daily options recording stores each underlying's whole chain once per trading day in the
Research Store, and keeps raw chains only 90 days. A per-underlying daily volume series, kept
for good, is wanted for later research.

## Decision

1. **Table `option_volume_daily` (Core Store)**, modelled on `rates_daily` and `sentiment_day`:
   one row per underlying per day (primary key `underlying_id, date`) with `call_volume`,
   `put_volume`, `total_volume` (checked equal to their sum), `contract_count`,
   `contracts_without_volume` (rows whose source sent no volume field; counted as 0),
   `stock_volume` with `stock_volume_source`, `source`, `chain_as_of`, `chain_fetched_at` and
   `recorded_at`. It is small (about 550 rows a day) and must outlive the 90-day raw chains, so
   it lives in Core and is never pruned. The worker (`tm_secrets`) may select, insert and delete;
   the app login may only read.
2. **Source label on every row.** `source` is the stored chain's feed (`cboe`, `opra` or
   `alpaca_indicative`). Alpaca's indicative feed is labelled `alpaca_indicative`, never `opra`.
   A day whose chain mixes feeds is skipped with a warning rather than given a label it cannot
   back.
3. **From the day's own snapshot only.** The recording stores each day's chain under that day
   (16:45 New York, one retry). The capture sums the stored snapshot of day D into D's row and
   never fills D from another day's snapshot. Days before 2026-12-03, the first captured day,
   are never filled in.
4. **When.** The options loop captures a day once its evening session is over: 4 h 15 min after
   the close (20:15 New York; 17:15 on a half day), so the stock's daily bar is final. Days
   still missing are captured up to 10 days back.
5. **A re-run replaces the day.** Capturing day D deletes all of D's rows and writes them anew in
   one transaction. A day is due again when the day's snapshot is stored again, or an underlying
   is added by a retry, after its rows were written. A failed capture is tried again after 15
   minutes.
6. **Stock volume.** The app's price feed is Alpaca's free IEX feed, whose volumes are only the
   IEX exchange's share. The capture asks Alpaca for the consolidated (SIP) daily bar, which the
   free plan serves once it is more than 15 minutes old, and labels it `alpaca_sip`. If Alpaca
   refuses SIP (403 or 422) it takes the IEX bar and labels it `alpaca_iex`. No bar for the day
   leaves `stock_volume` null.
7. **Tie check.** After each day, the worker recomputes one underlying (SPY) from the stored
   snapshot rows one by one, apart from the SQL sum the capture used, and logs `options volume
captured` with the check, the row count, the source labels and the active underlyings that
   had no chain that day. A mismatch is logged as a warning.

## Consequences

- Nothing reads the table yet: no factor, metric, screen or page. Using it is later work.
- The volumes are whatever the chain source reports. On Alpaca's indicative feed a contract's
  volume is its daily bar only when that bar is from the session of the quotes (ADR 0134), so a
  contract that did not trade counts as 0.
- Contracts the recording leaves out (adjusted contracts after corporate actions) are not counted.
