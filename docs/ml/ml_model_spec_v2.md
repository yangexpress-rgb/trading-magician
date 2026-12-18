# ML Model Training — Spec v2 (rank-only rankers + event-conditioned models)

For: Claude Code, Trading Magician (staging)
Builds on: ml_model_spec_v1.md (as amended in the repo), ADR 0086, ADR 0210, and the v1 walk-forward
results (2019–2024): both v1 LightGBM series failed §10 (rank IC +0.004 / +0.007, not significant;
top-10 −3.9% / +0.9% a year) while the simple baselines did better (−5-day reversal IC +0.008,
top-10 +10.3% a year; S00429-style capitulation flag IC +0.015, t 2.99).

Everything in v1 still applies (frozen predictions, run date ranges, purge, 10-day embargo,
per-day weights averaging 1, seeds, ml.score, promotion state, report format) unless this spec
changes it. The 2025-01-02+ holdout is still untouched and stays that way until §6.

---

## 1. What v1 taught us (the reasons for each change)

1. Raw per-stock features (e.g. 200-day MA distance, 63-day momentum) change meaning with the
   market regime, and the model leaned on them: it learned "trend" while the 5-day target rewards
   short-term reversal (its bottom 10 made +17.3% a year).
2. Regression on a noisy 5-day return with tiny trees (23 trees after early stopping) mostly fit
   noise.
3. The only clearly significant signal is event-based (the capitulation flag). The edge lives in a
   small subset of stock-days, not across the whole universe every day.

## 2. Series to build (pre-registered; no others in v2)

| Key                       | Rows                    | Target                                             | Objective                          |
| ------------------------- | ----------------------- | -------------------------------------------------- | ---------------------------------- |
| `ml_v2-rank-xs5-sp500`    | all S&P 500 member-days | quintile of `y_fwd_ret_5_xs` within the day (0–4)  | LightGBM `lambdarank`, query = day |
| `ml_v2-rank-xs10-sp500`   | all S&P 500 member-days | quintile of `y_fwd_ret_10_xs` within the day (0–4) | `lambdarank`, query = day          |
| `ml_v2-event-hit10-sp500` | event rows only (§4)    | `y_hit_up3_dn3_10` (1/0, NaN dropped)              | binary                             |
| `ml_v2-event-fwd5-sp500`  | event rows only (§4)    | `y_fwd_ret_5_xs`                                   | regression (L2)                    |

`y_fwd_ret_10_xs` = `y_fwd_ret_10` minus that day's universe median; compute it in the trainer from
the labels files (don't change ml_v1). Its purge uses `label_end_date_10`.

S&P 500 only in v2. Nasdaq-100 waits until one S&P 500 series passes.

## 3. Features for the two `rank` series

- **Use only cross-sectional columns:** every `__rank` and `__srank` column of ml_v1.
- **Plus the four `ix_` flags** (0/1), as ranks would hide them.
- **Do not** use raw per-stock values or market-regime columns in the rank series. The regime is
  the same for every stock on a day, so it can't help order stocks within a day.
- `lambdarank` settings: `label_gain` = [0, 1, 2, 3, 4], `lambdarank_truncation_level` = 50,
  metric `ndcg@50` for early stopping; settings chosen by mean daily rank IC as in v1.
- Grid (small): `num_leaves` ∈ {7, 15}, `min_data_in_leaf` ∈ {1000, 3000},
  `learning_rate` ∈ {0.02, 0.05}, `lambda_l2` ∈ {1, 10}, `feature_fraction` 0.5,
  `bagging_fraction` 0.7, up to 800 trees with early stopping; **at least 50 trees** (if early
  stopping picks fewer, use 50 and note it).

## 4. Event rows and features for the two `event` series

- **Event row:** a member-day where any of these is true:
  `rev_ret_1 ≤ −0.04`, or `rev_rsi_2 < 10`, or `rev_ma_dist_5 ≤ −0.03`, or `ix_capitulation = 1`.
  Report how many event rows there are per year (expect a few thousand to ~20k a year).
- **Features:** all ml_v1 columns (raw per-stock, ranks, market regime, ix flags). Inside an event
  the raw values and the regime are meaningful (e.g. how deep the drop, how weak the market).
- Grid: `num_leaves` ∈ {7, 15}, `min_data_in_leaf` ∈ {100, 300}, `learning_rate` 0.03,
  `lambda_l2` ∈ {1, 10}, `feature_fraction` 0.7, `bagging_fraction` 0.7, up to 600 trees with
  early stopping (binary: log loss; regression: L2), at least 50 trees; settings chosen by mean
  validation AUC (hit10) or rank IC within event rows (fwd5).
- Weights: equal per day, averaging 1 per row, as v1.

## 5. Validation, baselines and the pass bar (all fixed before training)

**Walk-forward:** same as v1: monthly refits from 2019, expanding window from 2016-01-04, purge on
the label end date, 10-day embargo, settings chosen once by CV on 2016–2021 (validate 2019, 2020, 2021) and frozen. Report 2019–2024 and **2022–2024 alone** (the clean years after tuning).

**Baselines, same walk-forward and costs:**

- Rank series: (a) −`rev_ret_5_1` (reversal), (b) the v1 best series (`…-noix`), (c) equal-weighted
  universe, (d) SPY.
- Event series, within event rows: (a) all event rows taken equally (the rule itself), (b) the
  S00429 flag (`ix_capitulation`), (c) the S00402-style flag (`ix_oversold_uptrend`),
  (d) rank by −`rev_ret_1` (deepest drop first).

**Portfolio simulations (5 bp per side, entry next open):**

- Rank series: top 10 daily, 5-day hold (10-day for xs10), overlapping slices, as v1 §6.
- Event series: each day buy the **top 3 event rows by score** (fewer if fewer events), equal
  weight, $2,000 each on $10,000 capital, 5-day hold, max 5 open positions (the same shape as
  S00429). Compare with baseline (a) under the same limits (taking events in random order, seed
  fixed, averaged over 20 seeds) and with (b)–(d).

**A series passes only if, on 2022–2024 alone:**

1. its mean daily rank IC (event series: within event rows) is greater than the best baseline's
   and its Newey-West t-stat ≥ 2.0; and
2. its portfolio beats the best baseline portfolio after costs in annual return, with a max
   drawdown no worse than 1.25 × that baseline's; and
3. it is positive in at least 2 of the 3 years 2022, 2023, 2024.

A series that fails is reported and marked "not promoted". No re-tuning after seeing 2022–2024.

## 6. Holdout (2025-01-02 to the latest label)

- Score the holdout **once, only for series that pass §5**, with the frozen settings and the same
  monthly refits.
- If no series passes, **do not score the holdout.** Report and stop.
- Promotion (shown in the strategy builder) requires the holdout to keep at least half of the
  2022–2024 IC and to keep beating the best baseline's portfolio after costs.

## 7. Report (per series, plus one summary page)

Event counts per year; settings and CV grid; IC, t-stat and portfolio table for 2019–2024 and
2022–2024 beside every baseline; IC by year and by regime (SPY above/below 200-day, VIX
above/below 25); top 20 features by gain and SHAP; for event series, the share of each event type
(drop / RSI2 / MA5 / capitulation) among the top-3 picks; the pass/fail line for each §5 test; and
the holdout section only if it was run.

## 8. Run budget

Four series, one pass each. Expected run time on the Mac: minutes (v1 took about 80 s per refit).
If a bug is found after a run, fix it and re-run that series once, noting the bug in the report;
don't change settings, features or the pass bar.

## 9. Out of scope

Nasdaq-100, new feature families (earnings, options, fundamentals), deep learning, intraday data,
and automatic trading on scores.

---

## 10. Readings agreed before the build (Yong, 2026-12-18)

These record how the trainer (`apps/ml-trainer/lab/model.py`) reads the spec where it was silent
or didn't match the code. Agreed by Yong on 2026-12-18 before training.

1. **`ix_` columns in the rank series.** Only `ix_capitulation` and `ix_oversold_uptrend` are 0/1
   flags; they are used as they are. `ix_drop_x_relvol` and `ix_drop_x_regime` are continuous
   products of raw values, so the rank series use their within-day percentile ranks instead.
2. **Day weights under `lambdarank`.** LightGBM ranking weights apply per query (day), and every
   day already counts equally there, so v1's per-row day weights don't carry over. Nothing is lost.
3. **Hold length per series.** The hold length is a per-series setting: 5 days, or 10 for
   `ml_v2-rank-xs10-sp500`, which holds and purges on 10 days (`label_end_date_10`).
4. **Event portfolio simulator.** Each day the top 3 event rows by score, $2,000 each on $10,000,
   at most 5 open positions, 5-day hold, entry next open, 5 bp a side. The "all event rows" rule
   takes events in random order, averaged over 20 fixed seeds. Ties in the flag baselines break by
   the deepest 1-day drop (as v1).
5. **IC target for event series.** Each event series is scored against its own target (hit10:
   `y_hit_up3_dn3_10`; fwd5: `y_fwd_ret_5_xs`), and so are its baselines.
6. **Sparse event days.** The daily IC counts only days with at least 10 event rows; the report
   says how many days that leaves. A **pooled IC per month** (all event rows in the month ranked
   together) is reported as a secondary number. The §5 pass bar uses the daily IC.
7. **"Best baseline".** For the IC test, the baseline with the highest IC; for the portfolio test,
   the baseline with the highest annual return, whose drawdown sets the 1.25× limit. The "all
   event rows" rule has no score order, so it enters only the portfolio test.
8. **§5 test 3 ("positive in 2 of 3 years").** The series' portfolio annual return after costs.
9. **App registry.** v2 series are not registered in the app (no migration) until one passes §5; a
   passing series is registered before its holdout is published.
