# ML Feature Store — Spec v1 (price-based families 1–6)

For: Claude Code, Trading Magician (staging first) Goal: a daily, point-in-time feature table for every stock in the universe, used to train and score a gradient-boosted model (LightGBM) and, later, to publish a daily `ml_score` metric that strategies can use.

---

## 0\. Ground rules (apply to every feature)

1. **Timing.** Every feature for date `t` uses only data available at the **close of `t`**. Decisions using it happen at the **open of `t+1`** or later. No feature may read bar `t+1` or later.
2. **Prices.** Daily bars, split- and dividend-adjusted (`split_and_dividend`, same as the engine). Use the same SIP data source the back tester uses.
3. **Universe is point-in-time.** A stock is in the table on date `t` only if it was a member of the index on `t` (S\&P 500, Nasdaq-100; later R1000). Keep delisted / removed names in history. If historical membership isn't available yet, build it first (this is a blocker for honest training).
4. **Minimum history.** A feature is `NaN` (not 0\) until it has its full lookback. Do not forward-fill across missing bars more than 1 day. Keep `NaN`s; LightGBM handles them.
5. **Parity with the engine.** Where a feature matches an existing engine metric (`return_days`, `ma_distance`, `rsi`, `volatility`, `atr_pct`, `relative_volume`, `close_location`, `days_since_high`), compute it with the **same code** or assert equality in tests (tolerance 1e-9), so a model signal and a strategy condition mean the same thing.
6. **Units.** Returns and distances are fractions (0.05 \= 5%). RSI is 0–100.
7. **Naming.** `family_feature_param`, lower snake case, e.g. `mom_ret_126_21`.

---

## 1\. Momentum / trend (`mom_`)

| Name                      | Formula                                          | Notes                              |
| :------------------------ | :----------------------------------------------- | :--------------------------------- |
| `mom_ret_21`              | close\[t\] / close\[t-21\] − 1                   | 1 month                            |
| `mom_ret_63`              | close\[t\] / close\[t-63\] − 1                   | 3 months                           |
| `mom_ret_126_21`          | close\[t-21\] / close\[t-126\] − 1               | 6-month, skip last month           |
| `mom_ret_252_21`          | close\[t-21\] / close\[t-252\] − 1               | 12-1 momentum                      |
| `mom_ma_dist_50`          | close / SMA50 − 1                                | \= engine `ma_distance` period 50  |
| `mom_ma_dist_200`         | close / SMA200 − 1                               | \= engine `ma_distance` period 200 |
| `mom_ma50_vs_200`         | SMA50 / SMA200 − 1                               | golden/death cross as a number     |
| `mom_ma200_slope_20`      | SMA200\[t\] / SMA200\[t-20\] − 1                 | \= engine `ma_slope`               |
| `mom_days_since_high_252` | trading days since highest high of last 252 bars | \= engine `days_since_high`        |
| `mom_dist_high_252`       | close / max(high, 252\) − 1                      | ≤ 0                                |
| `mom_dist_low_252`        | close / min(low, 252\) − 1                       | ≥ 0                                |

## 2\. Short-term reversal / pullback (`rev_`)

| Name               | Formula                                           | Notes                                     |
| :----------------- | :------------------------------------------------ | :---------------------------------------- |
| `rev_ret_1`        | close\[t\] / close\[t-1\] − 1                     | the drop-day return                       |
| `rev_ret_5_1`      | close\[t-1\] / close\[t-6\] − 1                   | \= engine `return_days` lookback 5 skip 1 |
| `rev_ret_20_1`     | close\[t-1\] / close\[t-21\] − 1                  |                                           |
| `rev_ret_60_1`     | close\[t-1\] / close\[t-61\] − 1                  | the "beaten down 3 months" filter         |
| `rev_rsi_2`        | RSI(2), Wilder                                    | \= engine `rsi` period 2                  |
| `rev_rsi_14`       | RSI(14), Wilder                                   |                                           |
| `rev_ma_dist_5`    | close / SMA5 − 1                                  | the v3 "≥3% below 5-day average" signal   |
| `rev_down_streak`  | consecutive closes below prior close, ending at t | integer                                   |
| `rev_gap_open`     | open\[t\] / close\[t-1\] − 1                      | overnight gap                             |
| `rev_intraday_ret` | close\[t\] / open\[t\] − 1                        |                                           |

## 3\. Volatility / risk (`vol_`)

| Name               | Formula                                                    | Notes                                 |
| :----------------- | :--------------------------------------------------------- | :------------------------------------ |
| `vol_20`           | stdev(daily returns, 20\) × √252                           | \= engine `volatility` window 20      |
| `vol_60`           | same, 60                                                   |                                       |
| `vol_ratio_20_60`  | vol\_20 / vol\_60                                          | volatility expanding (\>1) or calming |
| `vol_atr_pct_14`   | ATR(14, Wilder) / close                                    | \= engine `atr_pct`                   |
| `vol_beta_spy_120` | cov(r, r\_SPY, 120\) / var(r\_SPY, 120\)                   | daily returns                         |
| `vol_idio_60`      | stdev of residuals of r on r\_SPY over 60 days, annualised | stock-specific risk                   |
| `vol_max_drop_60`  | min(daily return over last 60 days)                        | worst day                             |
| `vol_ret_1_z`      | rev\_ret\_1 / (vol\_20 / √252)                             | today's move in standard deviations   |

## 4\. Volume / liquidity (`liq_`)

| Name                | Formula                                               | Notes                                          |
| :------------------ | :---------------------------------------------------- | :--------------------------------------------- |
| `liq_rel_vol_20`    | volume\[t\] / mean(volume, t-20..t-1)                 | \= engine `relative_volume`                    |
| `liq_dollar_vol_20` | log(mean(close × volume, 20))                         | log scale                                      |
| `liq_updown_vol_20` | sum(vol on up days, 20\) / sum(vol on down days, 20\) |                                                |
| `liq_close_loc`     | (close − low) / (high − low)                          | \= engine `close_location`; NaN if high \= low |
| `liq_close_loc_5`   | mean(close\_loc, 5\)                                  |                                                |
| `liq_amihud_20`     | mean(abs(r) / dollar volume, 20\) × 1e9               | illiquidity                                    |

## 5\. Relative strength (`rel_`)

Need sector for each stock (GICS sector, point-in-time if possible) and its sector ETF (XLK, XLF, XLE, XLV, XLY, XLP, XLI, XLB, XLU, XLRE, XLC).

| Name                | Formula                          | Notes                              |
| :------------------ | :------------------------------- | :--------------------------------- |
| `rel_ret_21_spy`    | mom\_ret\_21 − SPY's same return |                                    |
| `rel_ret_63_spy`    | mom\_ret\_63 − SPY's             |                                    |
| `rel_ret_21_sector` | mom\_ret\_21 − sector ETF's      |                                    |
| `rel_ret_5_sector`  | 5-day return − sector ETF's      | short-term over/under-reaction     |
| `rel_ret_1_spy`     | rev\_ret\_1 − SPY 1-day          | stock-specific drop vs market drop |

## 6\. Market regime (`mkt_`) — same value for every stock on date t

| Name                  | Formula                                                     | Notes                                |
| :-------------------- | :---------------------------------------------------------- | :----------------------------------- |
| `mkt_spy_ma_dist_200` | SPY close / SMA200 − 1                                      | the regime filter we used everywhere |
| `mkt_spy_ma_dist_50`  | SPY close / SMA50 − 1                                       |                                      |
| `mkt_spy_ret_1`       | SPY 1-day return                                            | "SPY down that day"                  |
| `mkt_spy_ret_20_1`    | SPY return\_days 20 skip 1                                  | capitulation filter                  |
| `mkt_vix`             | VIX close (instrument 6dacc9f2-b3d7-42aa-b602-026ec1192743) |                                      |
| `mkt_vix_chg_5`       | VIX\[t\] / VIX\[t-5\] − 1                                   |                                      |
| `mkt_vix_vs_ma20`     | VIX / SMA20(VIX)                                            | volatility spike                     |
| `mkt_breadth_200`     | % of universe members with close \> SMA200                  | computed from the table itself       |
| `mkt_breadth_ret_1`   | % of members up on day t                                    |                                      |
| `mkt_qqq_vs_spy_20`   | QQQ 20-day return − SPY 20-day return                       | growth vs broad market               |

---

## 7\. Cross-sectional transforms (add for every per-stock feature in families 1–5)

For each per-stock feature `f` on date `t`, also store:

- `f__rank` \= percentile rank of `f` among universe members on `t` (0–1, ties averaged, NaN stays NaN).
- `f__srank` \= percentile rank within the stock's sector on `t` (only if the sector has ≥ 10 members).

Do **not** add ranks for market-regime features (they're the same for every stock).

## 8\. Interaction features (pre-built, small set)

| Name                  | Formula                                                                                |
| :-------------------- | :------------------------------------------------------------------------------------- |
| `ix_oversold_uptrend` | rev\_rsi\_2 \< 10 AND mom\_ma\_dist\_200 ≥ 0.20 (0/1)                                  |
| `ix_capitulation`     | rev\_ret\_1 ≤ −0.05 AND rev\_ret\_5\_1 ≤ −0.03 AND mkt\_spy\_ret\_20\_1 ≤ −0.035 (0/1) |
| `ix_drop_x_relvol`    | rev\_ret\_1 × liq\_rel\_vol\_20                                                        |
| `ix_drop_x_regime`    | rev\_ret\_1 × mkt\_spy\_ma\_dist\_200                                                  |

These reproduce S00402 and S00429 entry logic, so the model starts with our known edges as inputs.

---

## 9\. Labels (separate table; never joined into features at training time by date `t+k`)

For each stock and date `t`, entry at **open of t+1**:

| Name               | Definition                                                                                     |
| :----------------- | :--------------------------------------------------------------------------------------------- |
| `y_fwd_ret_5`      | close\[t+5\] / open\[t+1\] − 1                                                                 |
| `y_fwd_ret_10`     | close\[t+10\] / open\[t+1\] − 1                                                                |
| `y_fwd_ret_5_xs`   | y\_fwd\_ret\_5 minus the universe median of y\_fwd\_ret\_5 on t (market-neutral)               |
| `y_hit_up3_dn3_10` | 1 if price touches \+3% (high) before −3% (low) within 10 days, 0 if −3% first, NaN if neither |

Store the label horizon in the row so purging can use it (`label_end_date`).

**Long gaps (owner, 2026-12-21).** A label is left empty when its window, `t` to its end day, crosses a gap of more than 20 sessions without a bar in that instrument's bars. Tickers are reused, and the bars after such a gap are often another company's (EMC stops on 2016-09-06 and returns on 2023-05-15 as a fund). The barrier label's window is all 10 days, also when a barrier was touched before the gap. The row and its end days stay, and an empty label is not in the universe median. Gaps of up to 20 sessions (long halts) change nothing. Labels stored before the rule are counted, and emptied on `--apply`, by `python -m lab.label_gaps`: it first writes every label it will empty, with its old value, and each file's sha256 to a new `--record` folder that no cloud service syncs.

## 10\. Storage

- Parquet, partitioned by year, columns: `date, instrument_id, symbol, universe, sector, <features…>`.
- One row per (date, instrument\_id, universe).
- `feature_version` string in a manifest file; bump it on any formula change. Never overwrite an old version used by a trained model.
- Coverage: S\&P 500 and Nasdaq-100 from 2010-01-01 (or earliest with point-in-time membership) to today. Rough size: \~3.5M rows × \~120 columns; fits comfortably in Parquet \+ DuckDB.

## 11\. Daily job

- Runs after the close (e.g. 17:30 ET) as a separate Railway service (Python, Polars or pandas \+ DuckDB).
- Appends date `t`; recomputes nothing older unless `feature_version` changes.
- Writes a status row: date, rows written, % NaN per feature, run time. Alert if row count drops \> 5%.

## 12\. Tests (must pass in CI)

1. **No look-ahead:** for 50 random (stock, date) pairs, recompute every feature with bars truncated at `t`; results must equal the stored values exactly.
2. **Engine parity:** features marked "= engine …" match the engine's metric output (1e-9).
3. **Survivorship check:** at least one known removed member (e.g. a 2015–2020 S\&P 500 deletion) is present for its member dates and absent afterwards.
4. **Rank sanity:** every `__rank` column is within \[0, 1\] and its daily median is ≈ 0.5.
5. **Labels:** no label uses data from on or before `t`'s close except the entry definition above.

## 13\. Out of scope for v1 (later families)

Earnings events, analyst revisions, options-derived (IV, skew, put/call), fundamentals, short interest, insider trades, news sentiment, calendar effects. Leave room in the schema (new column families with new prefixes) but don't build them yet.

## 14\. Next step after this spec

Model training (separate spec): LightGBM on `y_hit_up3_dn3_10` and `y_fwd_ret_5_xs`, walk-forward by year with purging by `label_end_date` and a 10-day embargo, costs included, final holdout \= last 12 months. Then publish `ml_score` as an engine metric so strategies can rank and filter on it.
