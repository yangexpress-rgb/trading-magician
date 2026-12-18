# ADR 0212: LightGBM series trained in Pattern Lab on the ml_v1 store

- **Status:** accepted
- **Date:** 2026-12-18
- **Design refs:** N766. Spec `docs/ml/ml_model_spec_v1.md` (Yong's v1 with his 2026-12-18
  decisions). Amends ADR 0086 (predictions are frozen data); builds on ADR 0210 (ml_v1 feature
  store, holdout from 2025-01-02) and ADR 0117 (companion pushes).

## Context

ADR 0086 runs one ridge series from worker snapshots: one run per monthly prediction date, one
day of predictions per run. Yong's model spec trains gradient-boosted trees on the ml_v1 Parquet
store on the ML host (the Mac), refits monthly and scores every trading day. Each refit's model
must stay the one that scored its days, the holdout must be looked at once, and the new series
must not leak into the snapshot pipeline, the ridge trainers or the strategy builder before it
has earned it.

## Decision

1. **A run serves a date range.** `ml_model_run.serves_to` (Core migration 0180) is the last day
   a run serves; each prediction keeps its own `as_of` in `[prediction_date, serves_to]`. One
   run = one fitted model. The row stays frozen except that an active run may move `serves_to`
   later (the daily stage scores the month's new days; stored predictions are never rewritten).
   `ml.score` is unchanged: it reads predictions by `as_of`. The picker's "latest scores" and
   `mlPredictionRange` read `coalesce(serves_to, prediction_date)`.
2. **Lab series stay apart.** `ml_model.source` is `registry` (ADR 0086's pipeline) or `lab`.
   The snapshot job, the cloud trainer and the companion's ridge mirror only handle `registry`
   models. `ml_model.feature_version` records `ml_v1`.
3. **Experimental until promoted.** `ml_model.stage` is `experimental` or `promoted`. The two
   new series (`ml_v1-lgbm-xs5-sp500`, `ml_v1-lgbm-xs5-sp500-noix`) start experimental: readable
   by key in strategies and back tests, left out of the builder's model list unless a strategy
   already reads one. Promotion is a separate, deliberate step after the holdout passes §7.
4. **The push.** `ml_run` takes `servesTo` and `[instrumentId, score, asOf]` predictions (up to
   30,000 a run). For lab series, scores for former members priced by ticker in Pattern Lab (no
   app instrument) are left out and counted; registry runs still refuse unknown instruments. A
   run whose days another active run already serves is skipped; a known run with a later
   `servesTo` adds only its new days.
5. **The trainer** is `python -m lab.model` in `apps/ml-trainer/lab/model.py`, run on the ML host
   by `tm-companion ml-model <stage>`, files under `<home>/lab/ml/models/<series>/`:
   - `cv` (2016-2021, three yearly folds, grid of §4, early stopping on weighted L2, choice by
     mean validation rank IC; frozen trees = median best iteration) writes `settings.json` once;
     the `-noix` series copies those settings;
   - `walk` refits on each month's first trading day from the first month with three years of
     usable data (2019-02-01) to 2024-12; purge (label ends before the prediction day) and a
     10-trading-day embargo; weights equal per day, averaging 1 per row; seeded, deterministic,
     fixed thread count; run ids are UUIDv5 of series, settings and day, so a rerun reproduces
     them;
   - `holdout` writes `holdout.json` before its first refit and refuses a second call; the
     walk-forward is closed after it;
   - `report` computes §5 and §6 for 2019-2024, 2022-2024 and the holdout (walk-forward rows only
     where the label ends before 2025-01-02), baselines (`−rev_ret_5_1`, `ix_capitulation`,
     mf-ranker-ridge where the local store has it), gain and SHAP (LightGBM `pred_contrib`) on
     the last walk-forward refit, January-model stability, the §7 verdict, `report.md`,
     `report.json` and `equity.svg`;
   - `daily` (after the holdout) refits at month starts and extends the month's run;
   - `repro` refits one stored month and compares (§10.2).
     `tm-companion ml-model publish` pushes run files and the report; push keys carry `servesTo`.
6. **Portfolio check (§6).** A sleeve's return is the mean `y_fwd_ret_5` (open t+1 to close
   t+5) of its names less 5 bp a side, spread evenly over its five days; one fifth of capital
   enters each day. SPY is close to close; the equal-weighted universe carries no costs.

## Consequences

- The Parquet files, the raw scores' inputs and the models stay on the Mac; only runs with their
  predictions and the report reach Core and the Research Store.
- A refit takes tens of seconds; the whole walk-forward is about 70 refits per series.
- LightGBM needs OpenMP on macOS (`brew install libomp`); the trainer first tries scikit-learn's
  bundled copy.
- Daily operation is a stage, not yet part of the lab job: it is wired in once the holdout is in.
