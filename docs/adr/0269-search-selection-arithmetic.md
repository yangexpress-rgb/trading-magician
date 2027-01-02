# ADR 0269: Strategy Tune 2b-1, the search's selection arithmetic

- **Status:** Accepted (owner's word, 2 January 2027 15:31 NY: "Move forward with the rest of the planned work"; control on the table chosen 15:33 NY)
- **Numbers:** N1008; no migration
- **Design:** Strategy Tune design v3 (Drive `1-Chp_fVV8zLAh6PXvwhDUnfo2vhpV4sb`) §1 and §2 slice 2b; review round 2 (Drive `1QsPN4jgGSNVmNzpgYkwQOY-uyKiY6YpPDVG1omBj6Kc`) §4; build plan v0.1 (Drive `10eJ73lFAjKo2o3lOQbPa1x7o38EI1GAI6B3fKj-rUjY`).

## Context

The search runs each declared version of a strategy once, as a whole run, and must then pick without fooling itself. This slice is the arithmetic only, on one table kept per search: for each version and month, the trades entered and the sum of their returns less SPY. The Studio job that fills the table, the dials, the ledger row and the page come in 2b-2 and 2b-3.

## Decision

`packages/backtest/src/search.ts`:

1. **Grid.** 1 to 4 dials, each with two or more values; every combination, or past 300 a draw of 300 seeded by a number declared before the run.
2. **Differences.** Each version less the current one, month by month where both entered a trade (per-trade mean against SPY), so shared months cancel.
3. **Walk-forward.** Each year from 2019 takes the version best over all earlier months (ties to the current version); those picks' months are stitched and scored as in What if (ADR 0267): mean, t, floor 2.8 × se, also without 2020.
4. **Kept candidate** = the version best over the whole window 2016-2024.
5. **Plateau.** Every one-step neighbour on each dial that is in the grid keeps at least half the candidate's improvement; none present fails.
6. **Probability of overfitting** (CSCV): 8 blocks of months, 70 half-and-half splits, the share where the best in-sample is at or below the median out of sample; must be below 0.2.
7. **Deflated score** (Bailey and López de Prado): the candidate's monthly Sharpe on the scored years against the expected best of N tries, N = versions + the strategy's declared tries; must be at least 0.95.
8. **Table control** (owner's choice, Jan 2 2027: on the table, on every search, no reruns on shuffled prices). 19 copies of the difference table, months moved in blocks of 3 and each block's sign flipped, the same for every version; the real walk-forward improvement must beat every copy. **Planted answer:** one version of the first copy lifted by 1.5 × the real walk-forward floor; the pipeline must pick it every year, with t ≥ 2 and overfitting probability below 0.2.
9. **Gate** (v3 §1): the search is offered only where the smallest improvement the trades can show is at most half the current version's edge. Estimated before the run from the current version's monthly spread; checked after on the median floor of the versions' real differences.
10. **Verdict.** keep only if every check above passes and the candidate's worst drawdown is no deeper; otherwise none found with reasons, gate refused, or too few.

## Consequences

- The control cannot catch a flaw that lifts every version alike (data or engine); the standing known-answer and parity checks cover the engine.
- Percentages and counts only (N964). Seen years stay with the ledger.
