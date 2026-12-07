# ADR 0168: Track B S2, minute features and labels from the stored SIP events

- **Status:** accepted
- **Date:** 2026-12-06
- **Design refs:** N631. Track B brief v0.2 (Yong, 2026-12-03), §4, §6, §8, §9 checks 3 to 6,
  §10 S2; Yong's S1 acceptance and S2 go on 2026-12-06. Builds on ADR 0153 (the stored days).

## Context

S1 stored 144 SPY days of the final SIP tape and NBBO quotes as Parquet, each tied out exactly to
the SIP daily bar. S2 turns each day into the 390-minute grid of brief §4: trade signing,
signed imbalance, order-flow imbalance (OFI), spread and displayed size, price confirmation,
time-of-day z-scores and forward-return labels. It runs on the Local Companion, in Python, and
writes nothing to the app's database.

## Decision

1. **One time rule everywhere.** A minute is `[start, start + 60 s)` ET; a quote stamped exactly on
   a boundary belongs to the minute it opens; "the state at boundary T" is the last quote strictly
   before T. So the minute-end mid uses only quotes inside the minute or earlier, the 09:30
   minute's return is against the last quote before 09:30:00, and a label's exit mid is the
   minute-end mid of minute m + h (null when m + h passes the 16:00 close).
2. **Exact prices.** Prices are held as integer ten-thousandths of a dollar, so "above / below /
   at the mid" (twice the price against bid + ask) and OFI's price comparisons are exact.
3. **Signing exclusions** (brief §4.2, the code list the brief asks the report to name): the
   conditions that, in Alpaca's Market Data FAQ ("How are bars aggregated?"), may not set a minute
   bar's last price, read per tape: on any tape C, H, M, N, P, Q, R, T, U, V, Z, 4, 7, 9; on tapes
   A/B also B (average price); on tape C also G (bunched sold) and W (average price). Odd lots (I)
   are signed: their price is current, and Alpaca's minute bars skip them for the SIP's last-sale
   rule, not for a stale price.
4. **Quotes with a zero bid or ask price** are not NBBO states and are left out of every quote
   computation; the count is reported.
5. **OFI** is summed per quote update against the state before it (the first update of the day
   contributes 0), which makes the first update in a minute count against the state prevailing at
   the minute's start. A minute with no quote state at all has a null OFI.
6. **Time weighting** covers only the part of the minute in which a state prevails.
7. **Range position** uses the 15 prior minute-end mids plus the minute's own (so it stays in
   [0, 1]); null if any of the 16 is missing or the range is zero.
8. **z-scores** take the median and IQR (numpy's linear percentiles) over earlier sampled days
   that have a value at that clock-minute, baseline-only days included; fewer than 10 values or
   IQR 0 gives null. The same machinery stores the Arm E baseline (median |minute_return|).
9. **Costs (§6)** are a function applied at evaluation: direction × fwd_return less half the
   quoted spread at entry and at exit (each against its own mid) and 1 bp a side.
10. **Outputs** stay on the companion: `<home>/trackb/features/<SYM>/<day>.parquet`, `diag.json`,
    `s2-report-<SYM>.md`. The report prints the audit tables from plain scans of the stored files
    (bisect), not from the feature code, so the hand checks are independent of it.

## Consequences

- `python -m trackb.s2 --home <companion home>/trackb --symbol SPY` computes, stores and reports;
  `--reuse` re-reports from stored features. QQQ runs the same code after its S1.
- The fixtures of brief §8 and the three no-lookahead tests of §9 check 4 are automated in
  `apps/ml-trainer/tests/test_trackb_features.py`.

## Amendment (2026-12-06): signable-volume sensitivity

Yong accepted S2 and pre-declared one sensitivity measure. The brief's `imbalance_ratio` (signed
over total volume) stays the primary measure. Beside it, each minute stores `excluded_volume`,
`imbalance_ratio_signable` (signed over total minus signing-excluded volume; null with no
signable volume) and `z_imb_signable` (same baseline rule as `z_imb`). S3 reports both wherever the
primary ratio appears, with each day's signing-excluded share; a material disagreement is
reported as a finding and never resolved by switching the primary formula.
