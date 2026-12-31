# ADR 0250: Discovery tests a rise, a fall or either

- **Status:** accepted (2026-12-31). Discovery value design v2 (agreed 2026-12-31, Drive 1yXJCHabKr2RVJpOFghv8YmmFO5cBU5ef), build B2, moved to the front and extended by the owner on 2026-12-31: "named and search runs report a fall with its own verdict too".
- **Date:** 2026-12-31
- **Design refs:** N980. Builds on ADR 0248 (discovery after an event, N968-N978) and the search engine's verdicts (O322, O315, N876).

## Context

Every verdict was one-sided: an event passed a yardstick only when its figure was above the shuffled copies' 95th percentile and above zero, and a search or named rule held up only when its out-of-sample t beat the control and it was positive in enough years. Runs 13, 15, 18 and 19 (one-day return in the top tenth) showed the stocks behind the average in 0 to 2 of 8 out-of-sample years, t from -1.6 to -2.8, and the page said only "nothing holds up".

## Decision

1. **Event runs** get `source.side`: `rise`, `fall` or `either` (absent = rise, so stored runs and their fingerprints are unchanged). A fall passes a yardstick when its figure is below the shuffled copies' 5th percentile and below zero. "Either" holds up on whichever side passes both yardsticks; its control's pass rate is the share of shuffled copies that pass either side, and it counts as 2 tries in the tally. The run form asks "Tested for"; the run page names the side and the percentile used.
2. **Search, named and precursor runs** read every out-of-sample candidate as a fall too, with its own verdict beside the rise's (`candidate.fall`), which is unchanged ("Holds up" keeps its bar). The fall's bars mirror the rise's: t below the control's 5th percentile (never above minus its 95th), negative in 75% of out-of-sample years, deflated Sharpe of the negated series at least 0.95, and the missing-member bound filled at the best 1% of excess moves. Reading each rule both ways is a second test of it, so the fall's deflated Sharpe counts twice the out-of-sample tries (Claude Code's reading). The stability reruns (N876) still check rises only.
3. **Older hosts** never get a fall or "either" event run: the ML host lists the feature `event-side`.

## Consequences

- The run line reads "No rise holds up; 1 holds up as a fall" where a fall holds up.
- Section E (what set the good cases apart) still looks for signs of a better move; on a fall run it is shown as is.
- A search result gains `candidate.fall` and `control.p05`, so its shape differs from runs before N980.
