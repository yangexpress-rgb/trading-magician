# Comparisons pass on a tolerance (N884, ADR 0225)

The owner's decision of 2026-12-26 (`comparison_tolerance_spec_v1.md`, Drive folder "Trading
Magician – Claude Code specs"): no gate asks for an exact match any more. A comparison that gates a
step passes when the two sides are the same within the tolerances below. Within tolerance the gate
passes and work goes on, with one line in the log (how many differ, the largest, where). Outside it,
it stops as before. Where it costs nothing, each report still says `exact: yes|no`.

Every number is in one file, [`packages/domain/src/tolerances/tolerances.json`](../packages/domain/src/tolerances/tolerances.json).
The market store, the companion and the app read it through `@tm/domain` (`TOLERANCES`, `samePrice`,
`priceGate`, `compareBacktestPair`, `sameProbability`, ...); Pattern Lab's Python reads the same
file through `apps/ml-trainer/lab/tolerances.py` (`TM_TOLERANCES_FILE` points elsewhere for a test).
Change a number there and every command uses it; each report prints the rule it used.

## The tolerances

| Class | Item                                      | The same when                                                                                                                                    |
| ----- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1    | a price (open, high, low, close)          | within the larger of $0.01 and 0.1%                                                                                                              |
| T1    | a volume                                  | within 1%                                                                                                                                        |
| T1    | a stock's days                            | at most 2 days a year held by one side only                                                                                                      |
| T1    | pass rule                                 | at least 99.99% of the bars compared the same, and no stock with more than 5 that are not                                                        |
| T1    | an index membership (proposed, see below) | at most 2 days a year missing, only in the store, or counted twice                                                                               |
| T2    | final equity                              | within 1%                                                                                                                                        |
| T2    | maximum drawdown                          | within 1 percentage point                                                                                                                        |
| T2    | trades                                    | at most 2% differ (one always allowed); a trade differs when its stock, entry day, exit day or shares differ; fill prices within T1 are the same |
| T3    | an outlook probability                    | within 0.5 points and on the same side of 50%                                                                                                    |
| T3    | a discovery run (Run 8)                   | at least 99.9% of trials equal, and the same rules hold up                                                                                       |
| T3    | a discovery run across a change of bars   | at least 99.9% of feature values within T3 and 99.9% of labels equal, and the same rules hold up (amendment below)                               |
| T3    | a feature value                           | within 0.1%, or within 0.000001 near zero                                                                                                        |
| T3    | a model score (AUC, accuracy)             | within 0.005                                                                                                                                     |

Drift: the nightly report gives the count within tolerance; above twice the average of the seven
nights before it says so (a note, not a stop).

## Every gate, and its class (spec section 5, step 2)

| #   | Gate                                                                                                           | Where                                                                                      | Was                                             | Class now                                                                                  |
| --- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | `compare --wide` (daily every stock, 5-minute sample)                                                          | market-store `cli.ts` `compareWide`, `compare-wide.ts` `gateOf`                            | exit 2 on any differing figure                  | T1                                                                                         |
| 2   | Full every-stock check after `backfill-daily`, `update`/`factors`, `sources --apply`, `tickers --split` (N875) | `run.ts` `checkEveryStock`, `everyStockStops`                                              | exit 2 on any stock with an unknown difference  | T1                                                                                         |
| 3   | Nightly price check and the app's alert                                                                        | `compare-wide.ts` `nightlyPriceCheck`; db `judgePrices`                                    | alert on any unknown difference                 | T1 (+ drift note)                                                                          |
| 4   | Factor guard: new factors fit worse, keep the old (N875)                                                       | `compare-wide.ts` `madeWorse`                                                              | counts every unknown difference                 | T1 (counts bars beyond tolerance)                                                          |
| 5   | `compare` end to end (rounding, series and data version)                                                       | `cli.ts` `compare`, `compare.ts` `compareSeries`                                           | every series identical incl. data version       | T1; data version is information                                                            |
| 6   | Index members (`compare --index-days`, nightly member check, N879/N880)                                        | `index-days.ts` `stayDays`, `tolerateDays`                                                 | prices and volume equal; any open range         | T1; membership days proposed (below)                                                       |
| 7   | Research readers' switch (`lab-bars switch store`)                                                             | ml-trainer `lab/bars/compare.py` `switch_blockers`                                         | exactly the same opens, closes and days         | T1 (owner's three exceptions kept)                                                         |
| 8   | `lab-bars compare` (report)                                                                                    | `lab/bars/compare.py` `compare_instrument`                                                 | verdicts on exact equality                      | T1 counts per figure (`beyond`)                                                            |
| 9   | Standing five after every store move; parity pairs before routing                                              | new `tm-market-store compare-runs A.json B.json` (`compareBacktestPair`)                   | by hand: fills, equity and summary hashes equal | T2                                                                                         |
| 10  | Run 8 repeated (`python -m lab.stability --run-id X --change 0`)                                               | `lab/stability.py` `compare`                                                               | equal digests, trials equal to the ledger       | T3 (`t3` verdict)                                                                          |
| 11  | `lab-features check`                                                                                           | companion `lab-stale.ts`                                                                   | rows differing beyond 1e-5                      | T3 verdict line; the repair still marks every differing row                                |
| 12  | `ml-features check`                                                                                            | companion `lab-ml.ts` `mlVolumeLines`                                                      | rows differing                                  | T3 verdict line; `correct` unchanged                                                       |
| 13  | Lab check "features equal the app's own measures"                                                              | companion `lab.ts` (`app_parity`)                                                          | within 1e-5                                     | T3, never stricter than before                                                             |
| 14  | Nine outlook trials before a companion install                                                                 | new `python -m lab.outlook_compare OLD NEW` (was `compare_trials.py` in the project files) | identical output, times aside                   | T3                                                                                         |
| 15  | Refit after price histories were read again                                                                    | outlook runs' refit reports                                                                | none built                                      | not gated: reported with the control's own move beside it (proposal of the outlook thread) |
| 16  | `compare-5m` / `compare-1h` source choice (`--apply`)                                                          | `compare-5m.ts` `recommendFive`                                                            | every field equal                               | stays exact (a choice of what back tests read, not a gate); T1 verdict printed beside it   |

### Kept exact (spec section 4)

1. No-look-ahead tests and sealed dates: companion `lab.ts` `no_look_ahead`, the store's golden
   fixtures (`ml-fixtures.test.ts`), `lab/bars/seals.py`, the engine's gap and purge tests.
2. Positions, orders and cash against the broker (reconciliation).
3. Hashes that identify a frozen definition or a file: the hash and column checks of
   `lab/outlook_*.py` against a pre-commit, the fingerprint that names a run's data, the frozen
   copy's SHA256SUMS, export and drill checksums.
4. Studies already frozen keep their rules: the HMM regime study, the overnight study
   (`outlook_preclose_model.py`, and the owner's conditions for naming its table), the volume-profile
   study, and the search-power study's rule from before its runs.

Also unchanged, as part of a definition and not a comparison: the stability gate's own change of one
part in a million and its four of five reruns; the owner's earlier exceptions (the 41 opens of
2021-10-25, days after index membership, the scaled stock, `ACCEPTED`, rounding ties).

### Where the proposed numbers do not fit

- **Index memberships.** Days without the company's bar, days only the store has, and a company
  counted twice fit no line of T1. Used: at most 2 such days a year per membership (the T1 line for
  a stock's days). Another company's prices still stop at once.
- **Discovery runs on data that differ.** "99.9% of trials equal" fits a rerun on the same data
  (code or machine changed). With every input moved by one part in a million, only 4 to 12 of Run 8's
  20 shown rules came back in each of five reruns, so it can't tell a fault from noise when the bars
  change. Settled by the amendment below.
- **Outlook refits.** T3's 0.5 points fits two runs on the same bars, not a refit after histories
  were read again: such a refit moved the shown model by up to 2.94 points and a candidate by up to
  4.71 with no correction at all, while the baselines moved 0.00. A live outlook run does no refit,
  so no install gate is affected. Refits are reported with the control's own move, not gated.
- **Feature checks near zero.** T3's 0.000001 near zero is stricter than the lab check's own 1e-5;
  the app-parity check takes whichever passes, so nothing that passed before stops now.

## Amendment: a discovery run across a change of bars (the reviewer, 2026-12-26)

For a discovery run compared across a change of bars (Run 8 when Pattern Lab's bars moved to the
market store, N896, and any later one), fixed before any result existed:

- **Gated:** (a) features within T3 (0.1%, or 0.000001 near zero) in at least 99.9% of values;
  (b) labels equal in at least 99.9%; (c) the same rules hold up, which is none for Run 8.
- **Reported, not gated:** the share of trials equal, the fingerprint, and exact yes or no.
- **Reason:** the stability runs showed that a change of 1e-6 already alters which rules the search
  tries, so trial equality can't tell a fault from noise.
- **When the store's own corrections cause the shortfall** (volume corrections, corrected companies'
  bars, dividend re-adjustments) and explain all of it, the switch stays on. It goes back only for
  differences left unexplained once those causes are counted. The report gives the shortfall by
  cause either way.

How it is counted (`python -m lab.compare_bars`): every value of all 84 columns, ranks and market
context included, over the member-days both sides hold in the run's search period; a label is equal
with the same win or loss and the same exit day. A value that differs is put down to the replaced
bars it rests on (`lab.bar_prior`): the stock's own in the 400 days before, for a rank those of the
day's members, for a label those up to its exit. A volume correction explains only what reads volume;
a stock whose own history was corrected (another company's days, days it lacked) explains all its
price changes. A price corrected for another reason is counted apart and does not explain the
shortfall by itself, and what rests on no replaced bar is unexplained.
