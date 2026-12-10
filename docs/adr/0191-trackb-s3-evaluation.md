# ADR 0191: Track B S3, θ frozen on in-sample days, then the evaluation

- **Status:** accepted
- **Date:** 2026-12-10
- **Design refs:** N699. Track B brief v0.2 (Yong, 2026-12-03) §5 to §7, §9 checks 7 and 8,
  §10 S3; Yong's S2 acceptance and sensitivity measure (2026-12-06); Yong's go 2026-12-10.
  Builds on ADR 0153 (stored days) and ADR 0168 (minute features).

## Decision

1. **Two commands, one direction.** `python -m trackb.s3 freeze` reads only the in-sample days
   (the §3.1 roles over S1's selected days), scores Arm B over θ ∈ {1.5, 2.0, 2.5} by mean net
   15-minute direction-adjusted return (ties to the larger θ) and writes `theta.json` with every
   grid value and the freeze time. It refuses to run twice, and the selection function asserts
   every day it sees is in-sample. `evaluate` refuses to run without `theta.json` and never
   changes it.
2. **Arm A** (§5.1): long when the minute return is positive and the minute-end mid is the
   highest of the 15 minute-end mids ending at m (ties count as highest), with at least 15 prior
   minute-end mids; short is the mirror. **Arm B** and confirmation use z_imb and z_ofi against
   θ (short: ≤ −θ). **Arm E** uses the fixed 2.0 and the stored median |minute return|.
   Cooldown: 30 minutes per direction per symbol, applied to each arm's own events.
3. **Outcomes** are direction × fwd_h less the §6 cost (half the recorded spread at entry and at
   exit, 1 bp a side). An event whose label or either spread is null is counted, not dropped.
4. **Statistics:** confirmed-minus-unconfirmed is an OLS of the net return on a confirmation dummy
   with day-clustered (CR1) errors; means carry clustered standard errors. "Combined" pools both
   symbols, clustered by date.
5. **Report** (§7.2): per symbol and combined, horizons 5/15/30 with 15 primary; regime,
   time-of-day and long/short splits; the secondary filtered view; Arm B and its legs; Arm E in its
   own EXPLORATORY table; the signing-excluded share by role; null labels; the §4.2 caveat with
   any null; the 13-day out-of-sample stressed caveat wherever stressed results appear. Every
   section is given twice: with the primary imbalance ratio and with the pre-declared
   signable-volume ratio (z_imb_signable) in its place. The §7.3 verdict uses the primary only.
