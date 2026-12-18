# ML Meta-Labeling — Spec v1 ("Should we take this signal?")

For: Claude Code, Trading Magician (staging)
Builds on: ADR 0086 (frozen predictions, `ml.score`), ADR 0210 (ml_v1 store), ml_model_spec_v1/v2
(walk-forward, purge, embargo, pass bar, sealed holdout), the reconciled event simulator (PR #674).

Why: v1/v2 showed that ranking the whole S&P 500 on price features doesn't beat simple rules. The
rules (S00429 capitulation, S00402 pullback) already find the opportunities. Meta-labeling keeps
the rules as the signal and trains a model on one narrow question: **will this particular signal
make money?** The model can then skip weak signals (e.g. First Republic on 2023-03-13) or size them.

Everything from the v1/v2 specs (as amended in the repo) applies unless changed here: point-in-time
universe, purge by label end, 10-day embargo, settings chosen once on 2016–2021 and frozen, pass bar
fixed in advance, holdout 2025-01-02+ scored once and only for a series that passes.

---

## 1. Signal rules (the "primary model")

Generate candidate signals from the ml_v1 store, one row per (rule, stock, signal day). A signal fires
on the first day its conditions are true after a day they were false (on_transition, as the app).

| Rule id                   | Universe | Conditions (ml_v1 columns)                                                                                 | Trade (label)                                                                                            |
| ------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `cap_strict` (= S00429)   | sp500    | rev_ret_1 ≤ −0.05, rev_ret_5_1 ≤ −0.03, mkt_spy_ret_20_1 ≤ −0.035, rev_ret_60_1 ≤ −0.14, mkt_spy_ret_1 < 0 | buy next open, sell open after 5 bars                                                                    |
| `cap_ndx` (= S00431)      | ndx      | rev_ret_1 ≤ −0.05, rev_ret_5_1 ≤ −0.03, mkt_spy_ret_20_1 ≤ −0.035, mkt_spy_ret_1 < 0                       | same                                                                                                     |
| `cap_loose`               | sp500    | rev_ret_1 ≤ −0.04, rev_ret_5_1 ≤ −0.02, mkt_spy_ret_20_1 ≤ −0.02                                           | same                                                                                                     |
| `pullback_v3b` (= S00402) | sp500    | mkt_spy_ma_dist_200 ≥ 0.05, mom_ma_dist_200 ≥ 0.20, rev_rsi_2 < 10, rev_ma_dist_5 ≤ −0.03                  | buy next open; exit at the next open after close > SMA5 or RSI2 > 70 or close < SMA200, or after 10 bars |
| `pullback_loose`          | sp500    | mkt_spy_ma_dist_200 ≥ 0, mom_ma_dist_200 ≥ 0.10, rev_rsi_2 < 10                                            | same as pullback_v3b                                                                                     |

- The exits for the pullback rules need the stock's later RSI2, SMA5 distance and SMA200 distance,
  which are in the store (rev_rsi_2, rev_ma_dist_5, mom_ma_dist_200 on later days), plus open
  prices for the fills (use the same bars the reconciled simulator uses).
- Check: `cap_strict` signals must match S00429's app signals (pick days and symbols) for 2022 and
  2023, and `pullback_v3b` must match S00402's for its last-12-month run, before any training.
  Differences only from the app's exposure limits (signals refused for lack of room) are expected:
  the label set uses **every** signal, funded or not.
- Report signal counts per rule per year (2016–2024), and win rate and mean net return per rule.

## 2. Labels

For each signal row, simulate the trade with 5 bp per side:

- `y_ret` = net return of the trade (exit price / entry price − 1 − costs).
- `y_win` = 1 if `y_ret` > 0, else 0.
- `label_end` = the exit day. Purge and embargo use it.

## 3. Model

- One pooled model across all rules (more training rows), with `rule_id` as a categorical feature.
  Also report per-rule results.
- Features: all ml_v1 per-stock columns, `__rank`/`__srank`, market regime, `ix_` columns, plus
  three signal features: how many conditions had margin (e.g. rev_ret_1 minus its threshold), the
  number of other signals the same day (crowding), and days since the stock's previous signal.
- Target: `y_win` (binary). Secondary series on `y_ret` (regression) for sizing; report both.
- LightGBM, small trees: `num_leaves` ∈ {7, 15}, `min_data_in_leaf` ∈ {50, 150},
  `lambda_l2` ∈ {1, 10}, `learning_rate` 0.03, `feature_fraction` 0.7, early stopping on log loss,
  at least 50 trees. Weights: equal per signal; if one rule supplies > 60% of rows, weight rules so
  each counts at most 50%.
- Minimum data: if fewer than 1,500 signals exist before the first refit, start refits later and say
  so.

## 4. Walk-forward

Monthly refits from 2019 (expanding from 2016), purge by `label_end`, 10-day embargo, settings by
CV on 2016–2021 (validate 2019, 2020, 2021) by mean AUC, then frozen. Score every signal in the
walk-forward period with the model in force on its signal day.

## 5. How the score is used (decided in advance)

- **Filter:** take a signal only if its probability ≥ threshold `p*`. `p*` is chosen once in the CV
  (the value maximising Sharpe of the filtered rule portfolio in the validation folds) and frozen.
- **Size (secondary):** two tiers, $2,000 if p ≥ `p*_high`, $1,000 if `p*` ≤ p < `p*_high`, chosen
  the same way. Reported only; the pass bar uses the filter.

## 6. Portfolio test (reconciled simulator, app-shaped)

For each of `cap_strict`, `cap_ndx` and `pullback_v3b`, using that strategy's real settings
($10,000 fresh each calendar year, $2,000 per trade, max $10,000 exposure, its own ranking for
which signals get funded, 5 bp): compare **rule as is** vs **rule + filter**. Report per year
2019–2024: return, max drawdown, Sharpe, trades taken, win rate, and the trades the filter removed
with their outcomes (largest 10 losses avoided, largest 10 wins missed).

## 7. Pass bar (2022–2024 alone, fixed before training)

A rule's filtered version passes if **all** of:

1. Pooled out-of-sample AUC on that rule's signals ≥ 0.55, and above 0.5 with p < 0.05
   (block bootstrap by month).
2. Sharpe of the filtered portfolio ≥ rule-as-is Sharpe + 0.2.
3. Max drawdown of the filtered portfolio ≤ the rule's max drawdown.
4. Total return of the filtered portfolio ≥ 90% of the rule's.
5. Positive in at least as many of 2022, 2023, 2024 as the rule.

## 8. Holdout and publishing

- Holdout 2025-01-02+ scored once, only for rules whose filter passed §7. Promotion needs the
  holdout to keep criteria 2–4.
- Publish as `ml_prediction` series `meta-v1-<rule_id>` with a score for each signal row (stock,
  signal day), so a strategy can add the condition `ml.score(meta-v1-cap_strict) ≥ p*` beside its
  own rules. Days/stocks without a signal have no value (the condition is false), as `ml.score`
  already handles.
- Strategies aren't changed automatically. If a rule passes, I'll decide whether to add the
  condition to S00429 / S00431 / S00402.

## 9. Report

Signal counts and base rates per rule and year; CV grid and chosen `p*`; AUC by year and rule;
calibration table; feature importance (gain, SHAP); the §6 tables; the §7 pass/fail lines; holdout
section only if run. Put it in the Drive folder "Trading Magician – Claude Code specs".

## 10. Out of scope

New data sources, other rules, automatic changes to running strategies.

---

## 11. Readings agreed with Yong (2026-12-18)

Yong agreed all six decisions and the 23 smaller readings in the pre-build checks (Drive: "ML
meta-labeling v1 and regime timing v1: checks before building"), plus four app-side points. The
ones that change this spec:

1. `pullback_v3b` keeps S00402's ranking filter: the day's top 20% of S&P 500 rows by
   `mom_ret_252_21` (12-month return skipping the last month), count rounded down, ties by symbol.
2. Signals: the model trains on the first true day (§1). Scores are made for **every** day a rule
   is true, and the portfolio test buys as the app does: on any true day while the stock isn't held,
   so a signal not funded one day can be bought on a later true day.
3. Pass or fail is judged on 2022–2024 only; 2019–2021 are shown, labelled "used for tuning". If
   `cap_strict` fails, the report says whether that is for lack of data (43 signal days in 2022–2024).
4. Series keys use hyphens only: `meta-v1-cap-strict`, `meta-v1-cap-ndx`, `meta-v1-pullback-v3b`.
5. Meta scores count only on the day they were made (no 45-day carry-forward); an ml_model registry
   row is added only for a series that passes.
6. The portfolio test is the app-mode account (`python -m lab.meta account`): fills sized at the
   fill against the day's close, $10,000 exposure, the strategy's ranking, whole shares, and the
   daily loss limit ($1,000; S00402 $400). Close vs SMA5 / SMA200 is compared with a 1e-9 relative
   tolerance.
7. No holdout price is read for results: bars stop at 2024-12-31 and trades exiting later have no
   label. A name without a bar on its exit open is sold at its last close; no bar at the entry
   open means no trade.
8. Three false signals from bad vendor adjustments after 2020 spin-offs (RTX 2020-04-03 in
   `cap_strict` and `cap_loose`, ARNC 2020-04-02 in `cap_loose`) are left out of training and
   testing and named in the report; stored prices are unchanged (Yong, 2026-12-18).

### Build readings (model code, 2026-12-18; told to Yong with the PR)

9. The filter cut-off `p*` and the $2,000 tier `p*_high` are chosen per portfolio rule (`cap_strict`,
   `cap_ndx`, `pullback_v3b`), by the mean Sharpe of that rule's app-mode account over the 2019,
   2020 and 2021 folds (ties go to the lower cut-off), **only if the rule's first true days in
   2019–2021 fall on at least 30 distinct signal days** (Yong, 2026-12-18: `cap_strict`'s are almost
   all in March 2020, so its own cut-off would be tuned on one event). A rule with fewer uses the
   pooled cut-offs: the same `p*` (then `p*_high`) applied to the app-mode accounts of **all five
   rules** (`cap_strict`, `cap_ndx`, `cap_loose`, `pullback_v3b`, `pullback_loose`), chosen by the
   mean Sharpe over rules and fold years, each rule-year counting once (so `pullback_loose`'s many
   signals don't outweigh the others). The report lists each rule's distinct signal days in
   2019–2021, which cut-offs it uses (own or pooled) and its own cut-off for reference. Candidate
   cut-offs: 0.30 to 0.70 in steps of 0.025 for `win`, −2% to +2% in steps of 0.25% of predicted
   return for `ret`. Measured on the Mac store before cv: `cap_strict` 19 days, `cap_ndx` 17 (both
   pooled), `pullback_v3b` 152 (own). A fold year the cut-off leaves without trades counts as
   Sharpe 0 (cash), so a strict cut-off can't win by trading in fewer years; the report lists each
   rule's trades per tuning year as is and at its cut-off. A candidate cut-off must keep at least
   40% of the trades over the tuning years (the rule's own trades for an own cut-off; all five
   rules' trades together for the pooled one), so the cash years can't make a near-empty filter
   win; if no candidate keeps 40% the lowest is used and the report says so. The report gives the
   share kept at the chosen cut-off (Yong, 2026-12-18). The CV folds score with the refits' tree
   floor: early stopping's best count, but at least 50 trees, so the cut-offs are tuned on the
   score scale the walk-forward uses (the first Mac run's 2019 and 2020 folds kept 1 tree).
10. The 2022–2024 portfolio for §7 is the three fresh-$10,000 years chained day by day: Sharpe and
    max drawdown over the 3 years together, total return compounded. "Positive years" counts
    2022, 2023 and 2024 separately.
11. §7 test 4 when the rule loses over 2022–2024: 90% of a negative total would ask the filter to
    beat the rule, so it reads "no more than 10% of the rule's total worse" (filtered ≥ rule −
    0.1 × |rule|). For a positive total it is exactly 90%.
12. Signal features: a margin per tested column (beyond the threshold, positive when met), the
    smallest margin scaled by its threshold, crowding = other true days of the **same rule** that
    day, days since the stock's previous first true day of the same rule.
13. §3 rule weights: when one rule has more than 60% of a training set, its rows share 50% of the
    weight and the other rules share the rest in proportion; mean weight 1.
14. AUC for §7 test 1 and the calibration table use first true days with a label (the training
    rows); the bootstrap draws 2,000 resamples of calendar months.
