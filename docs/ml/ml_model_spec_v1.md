# ML Model Training — Spec v1 (LightGBM on the ml_v1 feature store)

For: Claude Code, Trading Magician (staging)
Builds on: ADR 0086 (predictions are frozen data, `ml.score`), ADR 0210 (ml_v1 feature store),
docs/ml/ml_features_spec_v1.md.
Goal: train gradient-boosted models on the `ml_v1` Parquet store, test them honestly (walk-forward,
purged, embargoed, costs, untouched holdout), and publish daily scores through the existing
`ml_prediction` table so strategies can rank and filter on `ml.score` like any other metric.

---

## Decisions (Yong, 2026-12-18) — this is what is built

The spec below is Yong's v1 as written; these decisions settle the points the pre-check raised and
win where they differ (ADR 0086 amended, ADR 0212).

1. **A run serves a date range.** One run = one fitted model. Its predictions for every day it
   serves (from the refit day to the day before the next refit) point to that run.
   `ml_model_run.serves_to` holds the last day served; each prediction keeps its own `as_of`.
   `ml.score` reads predictions by `as_of` as before.
2. **Training waits for the corrected store** (PR #640: early-2016 S&P members, IR/Trane) and a
   rebuilt `ml_v1` on the Mac.
3. **Per-day weights that average 1 per row**: each row's weight is (rows ÷ days) ÷ (rows that
   day), so every day counts equally and the mean weight is 1 (LightGBM's `min_data_in_leaf` and
   early stopping keep their usual scale).
4. **§10.4 is a daily 5-day hold of the top 10**, the same portfolio as §6 (not a weekly
   rebalance).
5. **Series keys.** The no-interaction variant is its own series, `ml_v1-lgbm-xs5-sp500-noix`,
   with the same frozen settings as `ml_v1-lgbm-xs5-sp500`.
6. **Promotion state.** `ml_model.stage` is `experimental` or `promoted`. Lab series start
   `experimental`: readable by key, shown in the builder's picker only once promoted (or when a
   strategy already uses it). Promotion is a separate step after the holdout passes §7.
7. **Early stopping on L2, settings chosen by rank IC.** Each CV fold stops on the validation
   set's weighted L2; the grid point with the best mean validation rank IC wins; the frozen tree
   count is the median best iteration of the chosen point's three folds.
8. **Baseline 2 is `−rev_ret_5_1`** (short-term reversal: a fall ranks high), since its IC is
   negative.
9. **2022–2024 reported on its own** beside the whole 2019–2024 walk-forward and the holdout.
10. **Lab models stay apart from ADR 0086's snapshot pipeline**: `ml_model.source = 'lab'`; the
    snapshot job, the cloud trainer and the companion's ridge mirror only handle
    `source = 'registry'` models.
11. **Labels near the holdout.** Walk-forward evaluation uses only rows whose label ends before
    2025-01-02, so nothing from the holdout is read before §7.
12. **Daily operation (§8)** is built as a `daily` stage of the trainer that runs only after the
    holdout has been scored; wiring it into the lab job follows once the holdout is in.

---

## 0. Ground rules

1. **Reuse ADR 0086.** Predictions stay frozen rows in `ml_prediction`; runs in `ml_model_run`
   with `max_label_end`; `ml.score` unchanged except as noted in §8. No model runs inside the web
   app, worker trading paths or the back test engine.
2. **Where it runs.** Training and scoring run in Pattern Lab on the ML host (the Mac), reading
   the Parquet store directly, as ADR 0210 decided for the features. Only predictions, run rows,
   evaluations and the report go to Core / the Research Store.
3. **Holdout is sacred.** Everything dated on or after **2025-01-02** is the holdout (the Pattern
   Lab lockbox, ADR 0210 §2). No model choice, feature choice or setting may look at it. The
   holdout is scored **once**, at the end (§7), and the result is reported whatever it is.
4. **One feature version per model.** A model series records the `feature_version` it trained on
   (`ml_v1`) and the manifest SHA-256s of the files it read.
5. **Python 3.12, LightGBM, scikit-learn, pyarrow.** Add `lightgbm` to the trainer requirements.
   Fixed random seeds; record library versions on each run.

## 1. Model series (register in `ml_model`)

| Key                      | Universe | Target                                                           | Objective                                      |
| ------------------------ | -------- | ---------------------------------------------------------------- | ---------------------------------------------- |
| `ml_v1-lgbm-xs5-sp500`   | sp500    | `y_fwd_ret_5_xs` (5-day return minus that day's universe median) | regression (L2), predictions used as a ranking |
| `ml_v1-lgbm-hit10-sp500` | sp500    | `y_hit_up3_dn3_10` (1/0; NaN rows dropped)                       | binary, score = P(+3% before −3%)              |
| `ml_v1-lgbm-xs5-ndx`     | ndx      | `y_fwd_ret_5_xs`                                                 | regression                                     |

Start with the first one end to end (§2–§8); add the other two once it passes acceptance (§10).

## 2. Inputs

- **Features:** every per-stock column of `ml_v1` (families 1–5), their `__rank` and `__srank`
  columns, the market-regime columns (family 6) and the four interactions.
  Exclude identifiers (`date, instrument_id, symbol, universe, sector`); use `sector` only as a
  LightGBM categorical feature.
- **Also train a second variant without the four `ix_` interactions** (ADR 0210 §2: Yong asked
  for every result to be reported both ways). Same settings; report both.
- **Rows:** one per (date, stock) in the series' universe. Drop rows whose target is NaN.
  Keep NaN features (LightGBM handles them).
- **Sample weighting:** equal weight per **day** (each day's rows sum to 1), so busy days and the
  larger universe size later in the history don't dominate.

## 3. Walk-forward with purging and embargo

- **Refit schedule:** monthly, on the first trading day of each month, from the first month that
  has at least **3 years** of eligible training data (so the first predictions land in early 2019).
- **Training window:** expanding, from 2016-01-04 to the prediction date, minus the purge below.
- **Purge:** a training row (t) is usable for prediction date T only if its `label_end_date_10`
  (or `label_end_date_5` for 5-day targets) is **before** T. Record `max_label_end` on the run as
  ADR 0086 requires.
- **Embargo:** additionally drop training rows dated within **10 trading days** before T.
- **Scoring:** the refit model scores every member on every trading day from T until the next
  refit (daily predictions, each stamped with the run that made it).
- **Hyperparameters:** chosen once, with time-series CV **inside 2016–2021 only**: 3 folds by
  year (train ≤2018 → validate 2019; ≤2019 → 2020; ≤2020 → 2021), each purged and embargoed the
  same way. Search a small grid (§4), pick by mean validation rank IC, then **freeze** the
  settings for every later refit and for the holdout. Record the grid results in the report.

## 4. Model settings

Small, regularised trees (stock data is noisy; overfitting is the main risk):

- `num_leaves` ∈ {15, 31}, `min_data_in_leaf` ∈ {500, 2000}, `learning_rate` 0.03,
  `n_estimators` up to 600 with early stopping on the CV fold's validation set (use the frozen
  median best iteration afterwards), `feature_fraction` 0.7, `bagging_fraction` 0.7 with
  `bagging_freq` 1, `lambda_l2` ∈ {1, 10}, `max_bin` 255.
- Baselines in every report, same walk-forward and costs:
  1. the existing `mf-ranker-ridge` series (ADR 0086) where it overlaps;
  2. a **one-feature ranker** on `rev_ret_5_1` (short-term reversal), the strongest single
     feature in the verification (mean daily IC ≈ −0.011);
  3. the S00429 rule as a flag (`ix_capitulation`).
     A model that doesn't beat baselines 2 and 3 after costs has not earned a place.

## 5. Evaluation (per day, then averaged; walk-forward period 2019-01 to 2024-12)

- **Rank IC:** Spearman correlation between score and target, per day; report the mean, its
  t-statistic (Newey-West, 5 lags for overlapping 5-day labels) and the share of positive days.
- **Decile spread:** mean target of the top 10% of scores minus the bottom 10%, per day.
- **Top-decile hit rate** (for `hit10`) and calibration table (predicted probability bins vs
  actual hit rate).
- **By year and by regime:** the same numbers per calendar year and split by
  `mkt_spy_ma_dist_200 ≥ 0` vs `< 0` and by `mkt_vix` above / below 25.
- **Feature importance:** LightGBM gain importance and SHAP mean |value| on the last refit,
  top 20, with the no-interaction variant beside it.
- **Stability:** IC of each year's model scored on the following year only.

## 6. Portfolio simulation (inside the trainer, before any strategy work)

A simple, cost-aware check that the scores make money, not just correlate:

- Each trading day, from the S&P 500 members with a score: buy the **top 10 by score** at the
  next day's open, equal weight, hold **5 trading days** (overlapping sleeves: 1/5 of capital
  enters each day). Same for the bottom 10 (reported, not traded).
- Costs: 5 bp per side (same as our back tests).
- Report: annual return, volatility, Sharpe, max drawdown, turnover, by year; versus SPY and
  versus the equal-weighted universe.
- Variant with a regime filter: only enter when `mkt_spy_ma_dist_200 ≥ 0.02` (the filter that
  worked in our strategies).

## 7. Holdout (2025-01-02 to the latest label)

Run **once**, after §3–§6 are final and the settings frozen:

- Continue the same monthly refits through the holdout (expanding window, same purge, embargo
  and settings) and score every day.
- Report the same §5 and §6 numbers for the holdout alone, beside the 2019–2024 walk-forward.
- If the holdout rank IC is below half of the walk-forward IC, or the §6 top-10 portfolio loses
  to the equal-weighted universe after costs, say so plainly in the report: the model is **not**
  promoted (§8), whatever the walk-forward showed.
- Do not change anything and re-run the holdout. A new idea becomes a new model series and waits
  for new data as its holdout.

## 8. Publishing scores and `ml.score`

- Predictions for every day from the first refit (2019) onward go into `ml_prediction` under the
  series key, frozen as ADR 0086 requires, each with its run, `max_label_end` and
  `feature_version`.
- `ml.score` reads them as today: latest prediction on or before the bar, visible from that day's
  close. Daily predictions make the 45-day staleness limit irrelevant, but keep it.
- Back tests of strategies using `ml.score` then cover 2019 onward (S&P 500), with the holdout
  results clearly marked in the report.
- **Promotion:** a series is shown in the strategy builder's metric picker only after its holdout
  passes §7. Until then it is readable by key for testing but marked "experimental".
- Daily operation: after the feature store's daily build (ADR 0210 §9), score the new day with the
  current month's model; refit on the first trading day of each month. Status line pushed like the
  feature store's (last scored day, rows, run number, any failure).

## 9. Report (`ml_report` and Markdown, per series)

One page per series with: data window and manifest hashes; settings and the CV grid; §5 tables
(walk-forward and holdout side by side); §6 portfolio table and equity curve figure; feature
importance (with and without interactions); baselines; a plain verdict line:
**promoted / not promoted, and why.**

## 10. Acceptance (what I'll check)

1. No training row has a label ending on or after its prediction date (purge), and none is within
   the 10-day embargo. Test in CI on a synthetic set and assert on the real runs' stored
   `max_label_end`.
2. Re-running the trainer for a past month reproduces the same predictions (seeded, frozen
   settings, same files).
3. The holdout was scored once: its run rows' creation times are after the settings were frozen,
   and no settings changed afterwards.
4. Back test of a simple strategy, "rank the S&P 500 by `ml.score` (`ml_v1-lgbm-xs5-sp500`), hold
   the top 10, rebalance weekly", matches the §6 simulation within costs and timing differences.
5. Report shows both the with- and without-interactions variants and all three baselines.

## 11. Out of scope for v1

Deep learning, intraday features, the later feature families (earnings, options, fundamentals,
sentiment), per-user models, and automatic trading on scores. Strategies keep their own rules and
risk limits; the score is one more input.
