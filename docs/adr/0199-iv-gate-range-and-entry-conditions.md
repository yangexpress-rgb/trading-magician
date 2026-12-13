# ADR 0199: The IV gate as a range, shown first as an Entry condition

- **Status:** accepted
- **Date:** 2026-12-13
- **Design refs:** N716–N720. Yong's IV gate range brief v0.1 (Drive, 2026-12-13), the P0 report the
  same day and his decisions (16:09Z): option A, R-a, IV range only, both P0 corrections. Amends
  ADR 0154 item 4 (the floor-only gate, N566) and PR #496's placement (N641).

## Decision

1. **A range with two optional, inclusive bounds (N716).** A block's `ivGate` keeps `minPercentile`
   as the lower bound and adds `maxPercentile` as the upper; at least one is set and the lower is no
   more than the upper. A reading equal to a bound enters. Neither set is no gate (the block has no
   `ivGate`). A gate saved as "at least X" is the lower bound X with no rewrite: S00188-ED parses to
   `{ minPercentile: 30 }` with the definition hash staging stored. No migration, no schema version.
   Judging is unchanged apart from the comparison: same point, same `signalAt` reading, unknown sits
   out. Skips name the reading and the bound ("IV percentile 62 on … is above 30, outside the range
   up to 30"); a floor-only gate keeps its words from before the range.
2. **Per block, inside each block (option A; placement amended 2026-12-13).** The condition stays on
   each block, so a Wheel can gate its puts and not its calls, and nothing is consolidated. First
   built as a strategy-level "Entry conditions" section listing one row per block (PR #575); Yong
   then asked for it inside each block, since the set-up is by block. Each options block card shows
   its own "Entry condition" first, under the block's name and action and before the contract it
   trades: "Enter only when the IV percentile is between [ ] and [ ]", an empty field meaning no
   limit on that side. A block added later offers it the same way, unset until the person fills it
   in. Minimum credit and the cost floor stay where they are; they are the named next candidates.
3. **A roll whose replacement the gate refuses says so (N717, R-a).** Rolls keep their mechanics: the
   buy-back frees the unit and the replacement opens through the ordinary open, which judges the
   gate. When it refuses, the sit-out reads "rolled out; the replacement sat out: …" with the
   reading and the bound. On paper the run state keeps `wheel.rolled {day, blocks}` from the roll's
   pass; in back tests the sit-out carries `rolled: true`.
4. **Gated back tests disclose what the gate judged (N718).** A gated run's Assumptions gain one line:
   the definition (1 year, known after 120 days; a missing day carries the last reading up to 5
   trading days, a stored row with no percentile is unknown), the decisions it sat out unknown, its
   first-known date and the decisions a known reading fell outside the range. The report's `ivGate`
   adds `aboveDays` and per-sit-out `outside`; `belowDays` keeps its name and counts every known
   reading outside the range.
5. **Process summaries drop the dead "Entry when" lines (N719).** An options process never reads its
   Entry and Exit condition groups, so the plain-words summary leaves out their "when" lines and
   names each block's range as an Entry condition.

6. **A passed entry keeps the reading it passed on (N720, Yong's note of 2026-12-13).** In back
   tests each gated entry's record (`readings.entries[].ivGate`) keeps the percentile, its signal
   date and the range as judged (`rolled` when it replaced a roll), and the cycle's Entered panel
   shows it in the sit-out lines' words ("SPY's IV percentile 28 on 2026-05-29, inside the range up
   to 30."). Runs made before it say "not recorded on runs made before Dec 13, 2026". Paper already
   kept it: every options Entry order stores the latest stored IV percentile and its date
   (`optionDetail.ivPercentile`, cycle-records brief §4.3), which on a passed gate is the row the
   gate read, and the decision's Why line holds the gate's pass words; paper is unchanged.
   Ungated entries' records are unchanged.

## Consequences

- Every saved strategy loads and decides as before (R1 S00188-ED, C4 S00172-ED: hashes match staging).
- Readers use range words: the strategy page card ("needs 20 to 40", "Above: sits out"), the
  process summary, the cycle story.
