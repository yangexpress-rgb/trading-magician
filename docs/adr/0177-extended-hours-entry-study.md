# ADR 0177: Extended-hours entry study on the Track B store

- **Status:** accepted
- **Date:** 2026-12-08
- **Design refs:** Yong's "Extended-hours vs regular-session entry — study brief v0.1"
  (2026-12-07, via Muse); P0 report (2026-12-08); Yong's choice 2026-12-08 01:07Z ("Finish QQQ
  first, then fetch"); N655. Builds on ADR 0153 (Track B S1) and ADR 0156 (study records).

## Context

The brief asks what a close-decided entry would have cost or gained at T 16:30 (B), T+1 09:00 (C)
or T+1 10:00 (D) against the current next open (A), on Track B's 144 SIP study days for SPY, then
QQQ. P0 found the stored days hold the full 04:00–20:00 session, but the sample is not
consecutive: 68 of 144 SPY T+1 mornings are not stored. Yong chose to let Track B's QQQ ingest
finish first, then fetch the missing mornings, 04:00–10:45 ET only.

## Decision

1. **Reuse Track B's route.** `tm-companion exthours-mornings --symbol SPY|QQQ` fetches each
   missing T+1 from 04:00 to 10:46 ET (10:00 + 15-minute fill window + 30-minute markout, plus a
   minute) through the same `trackb_sip` requests and 90-calls-a-minute pacing, and the symbol's
   daily bars once. It refuses to start until `selected-QQQ.json` exists (QQQ's S1 report has
   run), unless `--now`. A T+1 counts as stored only with an `ok` manifest; a day that failed its
   tie-out is fetched again as a morning. A morning cannot be tied out to the daily bar, so its
   manifest records the window, counts and first/last events, and a morning with events outside
   the window or out of order is fetched again (`trackb.exthours_morning`).
2. **One table, everything from it.** `tm-companion exthours-run` writes `pairs-<SYM>.json` (T,
   T−1, T+1 by the NYSE calendar, where T+1 is stored) and runs `trackb.exthours`, which writes
   one row per day × variant × side (`exthours/results/<SYM>/days.parquet` and `.csv`). The
   summary, the §6 judgement and the STUDY results recompute from that table only; `verify`
   checks it (acceptance check 4). The run stops before writing if the median calm-day spread at
   D passes 50 bps (acceptance check 3).
3. **Reading choices, stated, not tuned.** NBBO = a quote with bid > 0, ask > 0, ask ≥ bid;
   trades = S1's final tape, every condition; metric 4 is the brief's touch rule (a print at or
   through the mid within 15 minutes, compared within $0.000001); markout mids are the last valid
   quotes at or before the fill and the fill + 30 minutes; a signal-like day is |return of T| ≥ 1%
   or VIX close of T ≥ 25 (the plan's frozen Cboe file). Variant A also records the opening cross
   (largest Q print in the first minute) so the tie-out against the bar's open can explain any
   gap between it and the first print.
4. **The bar.** The STUDY record's bar is §6's first rule: per symbol × variant (B, C, D) × side,
   net edge (median advantage − median extra spread vs A) ≥ 10 bps and fill rate ≥ 90%, all
   within a scope, any scope. §6's second rule (±5 bps with materially wider IQR) and "any other
   shape" are reported in the record's notes with A's IQR and each variant's IQR ratio.
5. **Research only.** Nothing reaches production: the data and the per-day table stay on the Mac
   (rule A5); the companion's fetch path is already off under the production profile (ADR 0170).

## Amendment (2026-12-13): the study's own windows

Track B's folder on the Mac (all stored days, the day lists and the plan) was deleted at Yong's
request on 2026-12-13, before the study ran. Yong chose to fetch only what the study needs:
`tm-companion exthours-fetch --symbol SPY|QQQ` fetches, per study day, T's "afternoon"
(16:00–17:16 ET: 16:30 + 15-minute fill window + 30-minute markout + a minute) and T+1's
"morning" (04:00–10:46 ET), each a part with its own manifest (`trackb.exthours_window`), three
parts side by side (12 open pages), plus the daily bars. It stops after three failed parts in a
row (an outage) and is resumable. The 144 days with their strata and VIX closes are kept in
`apps/companion/src/exthours-days.ts`, copied from the Track B S1 report's appendix (the same
values the deleted plan held: VIX 14.00 to 35.89). Decision 1's whole-day reuse and the QQQ gate
are superseded; decisions 2 to 5 stand.

## Consequences

- The study waits on Track B's QQQ ingest (about 37 hours from restart), then about 8–9 hours of
  SPY mornings (an estimate) plus QQQ's.
- TQQQ, SQQQ and XLF need a separate go and their own fetch (brief §5).

## Amendment (2026-12-14): the results file is complete

The STUDY results schema needs `additions`, `conclusion` and `provenance`; the first results file
had none of them and the companion refused it before sending. `exthours-study results` now writes
an empty `additions` list and the provenance (brief, P0 report, PRs #513 and #571, N655, ADR 0177,
plus `--report-url`), and needs `--conclusion <file.json>` with finding, interpretation,
consequences and reaskIf. The conclusion is prose a person approves; the run never writes it.
