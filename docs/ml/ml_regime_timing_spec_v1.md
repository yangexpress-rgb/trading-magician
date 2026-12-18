# ML Regime Timing — Spec v1 ("When should each strategy be on?")

For: Claude Code, Trading Magician (staging)
Builds on: ADR 0086 (frozen predictions, `ml.score`), ADR 0210, ml_model_spec_v1/v2 (walk-forward,
purge, embargo, pass bar, sealed holdout), the reconciled simulator (PR #674),
ml_meta_label_spec_v1.md (signal rules and trade simulation).

Why: picking stocks with ML failed, but our hand-built results show that **when** a strategy trades
matters a lot (S00429 makes most of its money in stressed years; S00181's entry filters and the
wait-for-conditions setting cut its 2025 drawdown from 55% to 17%). A market-level model has one
decision per day, can use long free histories, and can be compared directly with the simple gates we
already use (SPY ≥ 1.02 × SMA200, VIX ≤ 30).

All v1/v2 rules apply unless changed here: point-in-time data, purge by label end, embargo, settings
frozen before the evaluation years, pass bar fixed in advance, holdout 2025-01-02+ scored once and
only for a series that passes.

---

## 1. What is predicted (one row per trading day)

| Series key            | Label (for day t, decided after t's close)                                                                                                                                       | Label end                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `regime-v1-spy20`     | 1 if SPY's return from open t+1 to close t+20 > 0 and its max drawdown inside that window is > −5%, else 0                                                                       | t+20                      |
| `regime-v1-cap`       | 1 if the `cap_strict` rule (S00429) trades started over t+1..t+20 have positive total net P&L; NaN if no trades start                                                            | last exit of those trades |
| `regime-v1-pullback`  | same for `pullback_v3b` (S00402)                                                                                                                                                 | same                      |
| `regime-v1-putspread` | 1 if a 14-day Δ0.20/Δ0.10 SPY put credit spread sold at t+1 (as S00446, held to expiry) makes money; from the model estimate before 2024-02-01, from the app's option bars after | expiry                    |

Strategy trades come from the meta-label spec's signal generator and trade simulator (§1–§2 there),
so the timing and meta-label work share code.

## 2. Features (market level only; all known at t's close)

From the ml_v1 store (family 6) and the market series already on the Mac:

- SPY: return over 1/5/20/60/120/250 days, distance from SMA20/50/200, SMA200 slope, realised vol 20/60,
  drawdown from its 252-day high.
- VIX: level, change over 1/5/20 days, VIX / SMA20, VIX percentile over 252 days.
- Breadth: share of S&P 500 members above SMA200 and above SMA50, share up on the day,
  20-day change in the share above SMA200.
- QQQ vs SPY over 20 days; equal-weight universe vs SPY over 20 days.

New, free, public series (fetched daily, stored point-in-time with a one-day publication lag):

- ICE BofA US High Yield OAS (FRED `BAMLH0A0HYM2`): level, 20-day change.
- 10-year minus 2-year Treasury yield (FRED `T10Y2Y`): level, 60-day change.
- VIX3M (Cboe) for the VIX / VIX3M ratio, if a free history is available; otherwise leave it out
  and say so.

No stock-level features.

## 3. History

- `regime-v1-spy20` can train from 1997 (when the high-yield series starts) using CBOE SPX ÷ 10 as
  a SPY proxy before SPY's own bars, and the CBOE VIX history. Breadth is only available from 2016:
  train two variants, (a) 1997+ without breadth, (b) 2016+ with breadth, and report both.
- The strategy series (`cap`, `pullback`, `putspread`) train from 2016 (when the stock store
  starts).

## 4. Models (keep them small: about 2,500–7,000 rows, heavily overlapping labels)

- **L1 logistic regression** on standardised features (C chosen by CV), the main model.
- **LightGBM** as a challenger: `num_leaves` 7, `min_data_in_leaf` ≥ 200, `max_depth` 3,
  `learning_rate` 0.03, `lambda_l2` 10, early stopping, at least 50 trees.
- Refit yearly (first trading day of each year), expanding window, purge by label end,
  embargo 20 trading days.
- Settings chosen once by CV on the years before 2019 (validate 2016, 2017, 2018 for the 2016+
  series; 2005, 2010, 2015 added for the 1997+ variant), then frozen.

## 5. How the score is used (decided in advance)

- **Gate:** a strategy may open new positions on day t+1 only if its regime probability on day t
  ≥ `g*`. `g*` is chosen once in CV (maximising Sharpe of the gated strategy in the validation
  years) and frozen. Open positions are not closed by the gate.
- **Scale (secondary):** exposure 100% if p ≥ `g*_high`, 50% if `g*` ≤ p < `g*_high`, 0% below.
  Reported only.
- `regime-v1-spy20` is tested as a gate on all three strategies; each strategy series is tested on its
  own strategy.

## 6. Baselines (same simulator, same years)

1. Strategy always on (as it runs today).
2. Simple gate A: SPY close ≥ 1.02 × SMA200 and VIX ≤ 30 (the S00181 filter).
3. Simple gate B: VIX ≤ 25.
4. For the capitulation strategy only: its own built-in market conditions already act as a gate,
   so baseline 1 is the main comparison.

## 7. Pass bar (2022–2024 alone, fixed before training)

A gated strategy passes if **all** of:

1. Out-of-sample AUC of its series ≥ 0.55 over 2019–2024 and above 0.5 with p < 0.05
   (block bootstrap by quarter, as labels overlap).
2. Max drawdown ≤ 75% of the always-on strategy's, and ≤ the better simple gate's.
3. Sharpe ≥ the best of baselines 1–3 + 0.15.
4. Total return ≥ 80% of the always-on strategy's.
5. Not worse than always-on in more than one of 2022, 2023, 2024.

## 8. Holdout and publishing

- Holdout 2025-01-02+ scored once, only for series that pass. Promotion needs it to keep criteria 2–4.
- Publish as daily `ml_prediction` rows on the SPY instrument under the series key, so any strategy
  can add `ml.score(regime-v1-…) of SPY ≥ g*` as an entry condition (for option strategies, with the
  wait-for-entry setting). If `ml.score` can't yet read a market-level series in a group strategy's
  conditions, say what's needed.
- No running strategy is changed automatically.

## 9. Report

Label base rates per year; CV results and chosen `g*`; AUC by year and by variant (1997+ vs 2016+);
coefficients (logistic) and SHAP (LightGBM); for each strategy, the gated vs baseline table per year
(return, drawdown, Sharpe, days gated off, trades skipped and their outcomes); the §7 pass/fail lines;
holdout only if run. Put it in the Drive folder "Trading Magician – Claude Code specs".

## 10. Order of work

Build after the meta-label spec's signal generator and trade simulator exist (shared code). Run
`regime-v1-spy20` first (it needs no strategy labels), then the three strategy series.

## 11. Out of scope

Intraday data, stock-level features, automatic changes to running strategies.
