# ML spec — Daily index outlook (SPX, NDX) v1.4

Owner: Yong · Author: Claude · Date: 2026-12-18 · Status: for build
Change in v1.1 (owner decision): the targets are the S&P 500 index (SPX) and the Nasdaq-100 index (NDX) themselves, not the SPY/QQQ ETFs. ETFs are not used as targets or as stand-ins anywhere. The pre-open view is built bottom-up from the member stocks.
Change in v1.2 (owner input): most days are near 50/50, but some setups are much more predictable (example: the owner was over 70% confident before the Dec 17 open that both indexes would rise, and they did). The design must let high probabilities through when history supports them, find and show those setups explicitly, and log the owner's own pre-open call so the two can be compared. New sections 6a, 6b and 10a; changes in sections 6, 8, 10 and 11.
Change in v1.3 (owner input): keep a permanent record of every day's predictions vs what happened, and feed it back to the ML on a schedule so it can find what would make predictions more accurate. New section 10b (feedback loop, champion/challenger); section 9 step 4 changed.
Change in v1.4 (owner input): the purpose is to build up, over time, the kind of judgment an experienced trader uses on setup days, and get it right most of the time on those days. Besides testing setups the owner names, the system must discover setups on its own. New section 6c; section 10b monthly job extended. Also adds the owner's first named setup, "Healthy-market dip" (section 6a).
Related: ADR 0086 (frozen predictions), ADR 0210 (ml_v1 store), ml_regime_timing_spec_v1.md, ml_ui_spec_v1.md

## 1. Goal

Every trading day, before the 9:30 ET open, show for SPX and NDX:

- the probability that today closes up (for example "Up 58%"),
- the expected range for the day (± move),
- the model's live track record, scored every day after the close.

The model is trained on all available history. Every daily prediction is frozen before the open and scored after the close. We judge it on that forward record, not on back tests alone.

## 2. Expectations (put this in the UI's info text too)

On an average day, index direction is close to a coin flip, and over all days a good model reaches about 52–56% accuracy. But the edge is not spread evenly: it sits on a minority of days with a clear setup (for example after a sharp multi-day drop with high VIX and a strong member pre-market bounce). On those days 65–75% can be real. The design therefore aims to be (a) close to 50% and honest on ordinary days, and (b) confident on the setup days where history backs it. Calibration still comes first: a day shown as 70% must be up about 70% of the time across such days.

NDX and SPX move together (daily correlation about 0.9), so the two predictions will usually agree.

## 3. Targets (four series)

| Key             | Index                        | Label                 | Meaning                                         |
| --------------- | ---------------------------- | --------------------- | ----------------------------------------------- |
| index-v1-spx-cc | SPX (S&P 500 index level)    | close(t) > close(t−1) | "Is today an up day?" (what people mean)        |
| index-v1-spx-oc | SPX                          | close(t) > open(t)    | "Does the session itself go up after the open?" |
| index-v1-ndx-cc | NDX (Nasdaq-100 index level) | close(t) > close(t−1) |                                                 |
| index-v1-ndx-oc | NDX                          | close(t) > open(t)    |                                                 |

- Labels come from the official index levels (the published daily open and close of SPX and NDX), loaded the same way VIX was (index instrument, indicator-only). **SPY and QQQ are not used for labels, features or display.**
- If official SPX/NDX daily history is not available for the full training period, rebuild the index return from the members: point-in-time membership (already in the store) × point-in-time index weights (free-float market cap from shares outstanding × price, capped per each index's rules where known). Validate the rebuild against the official levels on every day where both exist and report the daily return correlation and the up/down agreement rate. Train on official levels wherever they exist.
- Index open: note that the official index "open" is often close to the prior close, because many members have not traded yet at 9:30. Define open(t) as the index level at 09:35 ET if intraday index bars exist; otherwise as the member-rebuilt level from each member's first trade. State which one is used.
- Ties (exact zero return) count as down.
- Also store the realized return for each label, used for scoring and the range display.

Added 2026-12-18 (owner, reading 24): a third series per index, `index-v1-spx-co` and `index-v1-ndx-co`, the overnight move from the prior close to the rebuilt 09:35 level, predicted in the close snapshot only.

The close-to-close series is the one the owner asked for. But the pre-market moves of the members already contain part of that day's answer, so it **must** beat the "implied pre-market index move" baseline (section 7). The open-to-close series is the honest test of whether we know anything about the session itself.

## 4. Two snapshots per day

| Snapshot | Time (ET)    | Uses                                       | Purpose                                                          |
| -------- | ------------ | ------------------------------------------ | ---------------------------------------------------------------- |
| close    | 16:30 on t−1 | data through the t−1 close                 | evening view; available even if the Mac is asleep in the morning |
| preopen  | 09:10 on t   | the above plus pre-market data up to 09:05 | the main daily prediction                                        |

Both are frozen into ml_prediction (ADR 0086) with `as_of` timestamp, snapshot name and model run id. If the 09:10 job misses, the UI shows the close snapshot and labels it so. A prediction written after 09:30 is invalid and must never be shown or scored as preopen.

## 5. Features (all known at snapshot time)

Lag anything published with delay (FRED etc.) by its real release lag. Each feature gets a family tag so the report can show the gain from each family.

1. **Own index (SPX / NDX levels, and the other index):** returns 1/2/5/10/20/60d; distance from SMA 10/20/50/200; RSI(2), RSI(14); 5/20-day realized vol; up-day streak; gap of the t−1 open; NDX−SPX 5d return spread.
2. **Volatility:** VIX level, 1d and 5d change, VIX / 20-day average; VIX9D and VIX3M term ratios if available; VVIX if available.
3. **Member stocks (from ml_v1, point-in-time membership and weights)** — the index is its members, so this is a main family:
   - breadth: % of members above 50d and 200d average; advance−decline share; new 52-week highs minus lows;
   - weight-aware: cap-weighted vs equal-weighted 1d/5d/20d member return (concentration effect); return and RSI(2) of the top-10 weights as a group; share of index weight that is oversold (RSI(2) < 10) or overbought (> 90);
   - sector contributions: each GICS sector's weight × its 1d and 5d return;
   - earnings: share of index weight reporting after the prior close or before today's open, and that group's pre-market move (preopen snapshot).
     All of it for SPX members and NDX members separately.
4. **Cross-asset (daily ETFs):** TLT, HYG, LQD, GLD, UUP, USO 1d/5d returns; HYG−LQD spread change; FRED BAA10Y and 10y−2y (lagged).
5. **Calendar:** day of week, turn of month (last 1 / first 3 days), OPEX week and day, FOMC day and the day after, CPI and NFP days, half days, days after a holiday. Keep a static, versioned table of event dates in the repo.
6. **Pre-market, built from the members (preopen snapshot only):** the index itself does not trade before 9:30, so compute an **implied pre-market index move** = Σ weight_i × (last pre-market price_i / prior close_i − 1) over members with a pre-market trade, at 09:05. Also: share of index weight that has traded pre-market (coverage), weighted pre-market volume vs its 20-day pre-market average, the dispersion of member pre-market moves, and the same for the top-10 weights alone. Members without a pre-market trade count as 0% move and lower the coverage figure.
7. **Optional, only if obtainable cleanly:** ES/NQ futures overnight return (best pre-open signal); overnight Asia/Europe index returns. Do not add a new paid vendor without asking.

Data checks Claude Code must do before training:

- **Official SPX and NDX daily open/close:** source, start date, and whether intraday (5-minute) index bars exist. Same lookup path as VIX (instrument-lookups).
- **Index weights:** do we have point-in-time shares outstanding (or float) for members since 2016? If not, what is the best approximation, and how well does the member rebuild match the official daily index return?
- Does our Alpaca feed give **member pre-market bars for 2016+**? IEX-only data has thin pre-market volume; say which feed is used and the typical share of index weight with a pre-market trade by 09:05, by year. If pre-market history starts later, train the preopen model only on the period that has it, and report that.
- How far back official SPX/NDX and VIX history goes. More years matter a lot with about 250 rows a year; pre-2016 index-level history can feed the own-index and volatility families even where member data starts in 2016.

## 6. Models

For each of the four series and each snapshot:

- **Main:** L1-regularized logistic regression on standardized features.
- **Challenger:** small LightGBM (depth ≤ 3, ≤ 200 trees, strong min_child_samples).
- **Calibration:** Platt scaling fitted inside each walk-forward fold, on that fold's last training year only.
- **Shrink:** final p = 0.5 + k·(p_cal − 0.5), with k ≤ 1 chosen in CV to minimize log loss. Report it, but also test a version without a global shrink where calibration is isotonic or fitted with a spline, so that confident tails are not flattened. Pick the version with better log loss **and** better calibration in the ≥ 65 / ≤ 35 buckets. A global shrink must not be what keeps the model from ever reaching 70%.
- The LightGBM challenger is where interactions live (e.g. "oversold × high VIX × positive implied pre-market move"); keep depth ≤ 3 but allow it.
- Walk-forward with yearly refits, a 1-day purge and a 5-day embargo. Settings (C, k, LightGBM params, feature families) frozen on 2016–2021 CV, the same convention as the other specs.

## 6a. Setup library (explicit, rule-based conditional probabilities)

Alongside the model, keep a small library of named pre-open setups, each a plain rule using section 5 features, for example:

- **Washout bounce:** index 5-day return ≤ −3%, RSI(2) ≤ 10, VIX ≥ 20, implied pre-market move ≥ +0.3%.
- **Capitulation follow-through:** prior day down ≥ 1.5% with VIX up ≥ 10%, and implied pre-market move ≥ +0.3% with ≥ 60% of index weight traded.
- **Strong pre-market against trend:** implied pre-market move ≥ +0.8% (or ≤ −0.8%) with top-10 weights moving the same way.
- **Overbought exhaustion:** index 5-day return ≥ +3%, RSI(2) ≥ 95, implied pre-market move ≤ 0.
- **Event day:** FOMC/CPI/NFP day with VIX ≥ 20 (expected to be _less_ predictable; useful as a "low confidence" flag).
- **Healthy-market dip** (owner, from his Dec 17 read), three variants frozen now:
  - Loose: ≥3 down days in last 5; 5d return ≤ −1.0%; VIX 13–32; BAA10Y 20d change ≤ +0.20; ≥35% of members above 200d.
  - Middle: ≥3 down days in last 5; 5d return ≤ −1.5%; VIX 15–30 and 1d VIX change ≤ +20%; BAA10Y 20d change ≤ +0.15; ≥40% of members above 200d.
  - Strict: ≥4 down days in last 5; 5d return ≤ −2.0%; same VIX/credit filters as Middle; ≥50% of members above 200d.
    Outcomes: next-day close-to-close (main) and next 3-day return. Pre-2016 tested without the breadth filter, reported separately.
- Plus any setup the owner names (section 6b).

For each setup and each of the four series, report on 2016–2024 (and pre-2016 where index-level data allows): number of days, up rate, Wilson 90% interval, average return, and the same split by year. A setup is "established" only if it has ≥ 40 days, its interval's lower bound is above 55% (or the upper bound is below 45% for down setups), and it holds in at least 2 of 3 of 2022–2024. Freeze rule thresholds on 2016–2021 like everything else; no tuning thresholds on 2022–2024.

Setups are not traded and not added to the model as hand-made labels. They are features the model may use, and a separate, explainable display.

## 6c. Automated setup discovery

The machine searches for setups itself, so the library is not limited to what people think of.

**Search space.** Rules of 1 to 3 conditions, each a threshold on one section 5 feature at fixed quantile cut points (10/20/30/70/80/90th percentile from the training period), combined with AND. Optionally a 4th condition from the pre-market family only. Use a rule learner (e.g. shallow decision trees on many bootstrap samples, or RuleFit/SIRUS-style extraction) to propose candidates; brute force over a capped list is fine too. Log the total number of candidates tried.

**Three stages, never reused:**

1. _Discover_ on 2016–2020 (member-free rules may use 1990–2020): keep candidates with ≥ 60 days and an up rate ≥ 60% or ≤ 40%.
2. _Confirm_ on 2021: keep those whose up rate stays on the same side of 55/45 with ≥ 15 days. Then collapse near-duplicates: rules whose fired days overlap > 70% keep only the simplest.
3. _Validate_ on 2022–2024: Wilson 90% interval clear of 55% (or 45%), holds in 2 of 3 years, and Benjamini–Hochberg at q = 0.10 over everything that reached this stage. The adjustment must also reflect the size of the stage-1 search, so report the expected number of false finds.

A rule that passes all three becomes an established setup under a plain-English name and description written from its conditions (for example "Down 4 of 5 days, VIX 18–28, credit calm, ≥ 60% of weight up pre-market"). It is then treated like any other section 6a setup: shown on the card when it fires, used as a model feature, tracked live, and retired if its live and updated history falls below the section 6a bar.

**Cadence.** First run with the Phase 2 model. Then the monthly job (section 10b) reruns discovery once a quarter with the window rolled forward; new finds start as "candidate — live check" and need ≥ 30 live firing days before they show as established on the card. The holdout (2025-01-02+) is never used for discovery or validation until a series passes.

**Report.** Each run writes a note to the Drive specs folder: how many candidates were tried and how many survived each stage, the survivors with their full history, the near-misses, and how the owner's named setups compare with the machine's.

## 6b. Owner's pre-open call

The owner wants to test his own read against the model. Add an optional input on the card, available until 09:30: direction (up/down) and confidence (55/60/65/70/75/80%) for SPX and NDX, plus a short free-text reason. It is frozen at entry time, after which it cannot be edited, and scored like a model prediction. If the owner tags a reason often, Claude Code proposes it as a section 6a setup so it can be tested on history.

The Dec 17, 2026 owner read ("over 70% up for both before the open") is the first example to test: reconstruct the 09:05 features for that morning and report which established setups fired and what the model would have said.

## 7. Baselines (every metric is reported against all of these)

1. **Base rate:** p = share of up days in the training window (about 0.53–0.55).
2. **Yesterday:** p = base rate ± 0.02 toward the sign of yesterday's return.
3. **Implied pre-market index move (preopen cc series only):** logistic model on the member-built implied pre-market move alone (section 5.6). This is the bar the cc series must beat.
4. **VIX-only:** logistic on VIX level and change.

## 8. Pass bar (judged on 2022–2024; holdout 2025-01-02+ stays sealed)

A series passes only if all of these hold:

- Brier skill score vs the base rate > 0, with Diebold–Mariano t ≥ 2 on the daily Brier differences.
- Log loss better than **every** baseline in section 7 (for cc preopen, specifically the implied pre-market baseline).
- Calibration: slope of outcome on predicted p between 0.7 and 1.3; no 10-point probability bucket with ≥ 30 days off by more than 8 points.
- At least 2 of 3 years (2022, 2023, 2024) beat the base rate on Brier.
- Calibration in the tails: in 2022–2024 the days with p ≥ 0.65 or ≤ 0.35 (if ≥ 20 such days) must have an actual rate within 10 points of the average prediction. If the model never goes beyond 0.40–0.60, say so plainly in the report.
- Report accuracy and AUC, but they are **not** pass criteria on their own.

Holdout 2025-01-02 onward is scored once, only for series that pass, and the result is reported as-is.

## 9. Daily live run (shadow mode from day one)

The live process runs every trading day for all four series, **whether or not they passed**. Series that did not pass run as "Experimental — not passed" so the forward record builds up.

1. 16:30 ET: compute and freeze the close snapshot for t+1.
2. 09:10 ET: compute and freeze the preopen snapshot.
3. After the close (16:30 ET) score the day: outcome, Brier, log loss, hit.
4. Retraining and changes follow section 10b. No change ever rewrites a past prediction or its score.

Scoring table `ml_index_outlook_score` (or the existing scoring path if one fits): date, series, snapshot, model_run_id, p_up, outcome, return, brier, logloss, baseline p values.

## 10. Track record (what we look at to decide if it works)

Per series and snapshot, from the go-live date, plus the same over 2022–2024 out-of-sample for comparison:

- Days scored; accuracy; Brier skill vs base rate; log loss vs each baseline.
- Rolling 20, 60 and 250 days.
- Calibration table: buckets <45, 45–50, 50–55, 55–60, 60–65, ≥65 with counts and actual up rate.
- Hit rate on "confident" days (p ≥ 0.60 or ≤ 0.40) and how many such days there were.
- A plain statement of statistical uncertainty. At 60 live days, the standard error of accuracy is about ±6.5 points, so a 55% month means very little. Show a "too early to judge" label until 250 live days, and also show the DM t-stat vs the base rate.

## 10a. Confidence tiers

Every prediction is shown with a tier, so the owner can focus on the days that matter:

- **Strong:** p ≥ 0.65 or ≤ 0.35, or an established setup fired.
- **Lean:** 0.55–0.65 or 0.35–0.45.
- **No edge:** 0.45–0.55.
  The track record is reported per tier, because the useful question is "how often is it right on Strong days?", not overall accuracy. The same tiers apply to the owner's own calls (75%+ = Strong).

## 10b. Feedback loop (daily record → periodic learning)

**The daily record (permanent, append-only).** One row per trading day, series and snapshot, never edited after scoring:
date · series · snapshot · model version · p_up · tier · setups fired · top drivers · full feature vector as of the snapshot (so the day can be replayed exactly) · owner's call, confidence and reason (if entered) · outcome · close-to-close and open-to-close return · intraday high/low · Brier · log loss · baseline p values. Plus a day-context row: events (FOMC/CPI/NFP/earnings weight), VIX, implied pre-market move and coverage. Back up the record with the ml_v1 store; it stays on the Mac like other raw data (ADR 0210), and only summaries go in mlSummary.

**Monthly refresh (first trading day of each month), automatic:**

1. Retrain the current model (the champion) on all data up to the prior month-end, same frozen settings, expanding window. New model version id. It goes live only if its last-24-month walk-forward log loss is not worse than the previous version's by more than 1%; otherwise the previous version stays live and the report says why.
2. Recompute every setup's history including the new month. A setup becomes established, or loses that status, by the section 6a rules. Once a quarter, rerun section 6c discovery.
3. **Error review**, written to a monthly note in the Drive specs folder:
   - forward record by tier, model vs owner vs baselines, calibration table;
   - the biggest misses (confident and wrong) with their features and setups;
   - a residual scan: which features, setups, events or owner-reason tags are linked to the model's errors over the full forward record plus 2022–2024 out-of-sample (e.g. "on CPI days with VIX ≥ 20 the model was 12 points too bullish"). Use a fixed list of candidate splits declared in advance plus a shallow tree on residuals; correct for multiple testing (Benjamini–Hochberg, q = 0.10) and only report what survives;
   - proposals: each surviving finding becomes a concrete candidate change (new feature, new setup, new interaction, recalibration).

**Challengers (how insight becomes an improvement):**

- Every proposal is built as a challenger model with its own version id. It is first tested walk-forward on history with the section 8 rules, and must not be judged on the same days that produced the finding. Use only days _before_ the finding's window, or the next forward days.
- Challengers that pass on history run in shadow every day next to the champion, frozen and scored the same way, but not shown as the main number.
- A challenger replaces the champion only after at least 120 forward trading days where it beats the champion on log loss (Diebold–Mariano t ≥ 1.65), and is not worse in the Strong tier. Keep at most 3 challengers live at once.
- The owner's call becomes a candidate feature itself once there are ≥ 250 scored owner calls.

**Guards against fooling ourselves:**

- The 2025-01-02+ holdout stays sealed until a series first passes (section 8). After that, the forward record is the test that matters.
- A change log lists every version, what changed, why (which monthly finding), and its forward record. Retired versions keep their records.
- If the champion's rolling 250-day Brier skill goes below 0 with DM t ≤ −2, flag it on the card ("model currently not beating the base rate") and in the monthly note.

## 11. UI (Pattern Lab, top of the page, above Discovery runs)

**Card: "Today's index outlook"** — as of the snapshot time

- Two tiles, SPX and NDX. In each:
  - big "Up 57%" or "Down 54%": show the larger side, colored only when ≥ 55%, grey otherwise;
  - smaller "open-to-close: up 52%";
  - expected range for the day: ± VIX/√252 for SPX; for NDX ± VXN/√252 if VXN is available, else VIX/√252 × NDX/SPX 20-day realized-vol ratio; plus the implied pre-market index move so far;
  - snapshot label ("pre-open 09:10" or "prior close — pre-open run missing"), model status badge ("Passed" or "Experimental — not passed").
- Tier badge (Strong / Lean / No edge) and the names of any established setups that fired, each with its history ("Washout bounce: 58 days, up 71%, 90% range 61–79%"). Setups that fired but are not established are shown greyed with "not yet proven".
- Top 3 drivers for today only if the series passed (same rule as the ML UI spec).
- Owner's call input (section 6b) next to the model's number until 09:30; after that, both side by side.
- Yesterday's result line: "Yesterday: said Up 56% → closed −0.42% ✗".

**Track record panel** (expand from the card): the section 10 numbers by tier, a calibration chart, a rolling Brier-skill line, and model vs owner's calls side by side, for each series.

**Info text:** the section 2 paragraph in plain words. This is information only, not a trading signal; nothing here places orders.

mlSummary push: add `indexOutlook` (today's 4×2 predictions, yesterday's outcome, track-record summary). Keep it within the existing < 200 KB budget. Raw prices stay on the Mac (ADR 0210).

## 12. Deliverables

1. Data check note (section 5 questions answered, including the member-rebuild validation) before training.
   1a. Setup library report (section 6a, including Healthy-market dip) and the Dec 17, 2026 reconstruction (section 6b), before or together with the model report.
   1c. Automated setup discovery (section 6c): first run with the Phase 2 model, then quarterly; one Drive note per run.
   1b. Daily record table and replay test (a scored day can be recomputed bit-for-bit from its stored feature vector and model version); monthly refresh job; monthly error-review note; challenger shadow runs; version change log (section 10b).
2. Feature build + training + walk-forward report in the Drive specs folder: per series and snapshot, all section 8 metrics, baseline comparison, feature-family ablation, calibration tables.
3. Live job (close, preopen, scoring), frozen per ADR 0086.
4. UI card + track record panel + mlSummary field.
5. Tests: no feature uses data after its snapshot time (randomized timestamp check); labels rebuild exactly from bars; a preopen prediction stamped after 09:30 is rejected.

## 13. Out of scope for v1

- Trading on the outlook (no orders, no strategy gate). If a series passes and keeps a positive forward record for 250 days, a separate spec can test it as a gate for S00181/S00429.
- Intraday updates after the open.
- Magnitude prediction beyond the volatility-based range.

## 14. Readings agreed with the owner (2026-12-18)

Data check notes: part 1 (Drive "Index outlook – §5 data check, part 1") and the Mac's data check ("Daily index outlook v1.3: data check and suggested changes").

1. **Labels.**
   - No intraday SPX/NDX bars exist in our sources, so open(t) is the member-rebuilt level.
   - The oc label comes entirely from the member rebuild: the 09:35 level (the close of each member's 09:30 5-minute bar) to the 16:00 level.
   - The cc label uses official closes.
   - The daily record's high and low come from the member rebuild. Cboe's chart file is not used.
2. **Rebuild acceptance.** The rebuild is accepted only if every year has a correlation ≥ 0.995 with the official daily return and up/down agreement ≥ 97%. Otherwise that oc series is flagged.
   - NDX 2024 measured 96.4% with SEC summary share counts.
   - Re-check it with share counts as filed, including the 2023 special rebalance and the 2024 quarterly caps.
3. **Weights.** Share counts as filed × price, without float adjustment.
   - NDX's modified-cap rules are applied approximately.
   - Multi-class names are counted per class.
4. **Pre-open training period.** Pre-open trains on years whose median share of index weight traded by 09:05 is ≥ 50%.
5. **FRED lag.** A FRED value dated d is used from d+2.
6. **Training history.** Models start in 2016. CV folds are 2017–2021.
   - Index and VIX history before 2016 (from 1990) feeds only the member-free parts of setups, reported separately.
7. **Holdout.**
   - The monthly job may train on 2025 onward, but until a series passes it scores only 2022–2024 and days after go-live.
   - When a series first passes, the one-time 2025+ holdout score comes from the frozen pass model trained through 2024. It never comes from a monthly refit that has seen 2025–2026.
8. **Setups.**
   - The index-only part of each setup is tested on 1990–2024, with the pre-market version shown beside it.
   - "Established" is corrected for the number of setup × series tests (Benjamini–Hochberg, q = 0.10).
9. **Tiers.** When an established setup and the model point in opposite directions, the tier is "Mixed", not Strong.
10. **Challengers.** Challengers are checked against the champion only at 120, 250 and 500 forward days.
11. **Evening snapshot.**
    - It is frozen when the official closes arrive, trying from 16:30 onward.
    - If an official close is still missing before 09:30 (FRED NASDAQ100 may post the next morning), the rebuilt close is used and the snapshot is marked "rebuilt close".
    - A close snapshot is valid if frozen before 09:30 on t using only data through the t−1 close.
12. **Pre-open timeliness.** The server decides whether a pre-open prediction arrived before 09:30, by its arrival time, not the Mac's clock.
13. **Owner's call of Dec 17, 2026.** It is recorded as "noted afterwards" and not scored.
14. **Monthly note.**
    - It reports the record, baselines and setups from month 1.
    - The residual/error review starts after about 120 live days.
15. **Phasing.**
    - Phase 1 starts with the data step: members' pre-market bars, share counts as filed, TLT/HYG/LQD/GLD/UUP/USO, and the FOMC/CPI/NFP table.
    - The 09:10 and 16:30 live jobs also run in Phase 1, recording baselines, setups and the owner's calls before the model exists.
    - The pass bar (§8) is unchanged.
16. **Member rebuild: filed share counts** (measured on the Mac 2026-12-18; proposed to the owner).
    - Each filing's count is the newest period it gives; later filings restating older quarters never replace a filed count.
    - A count more than 1.5 times off the diluted share count implied by the same filings (trailing net income over diluted EPS) is rejected (COP's cover count ~1,000 times, WFC's August 2023 count half). `lab-shares rejected` lists them.
    - Former holding companies' SEC numbers are read besides today's ticker's: XOM 34088, BLK 1364742, DIS 1001039, AVGO 1649338, CI 701221, FOX 1308161, APA 6769, DD 30554, DOW 29915.
    - Companies that report the cover count by share class only (GOOGL, V, BRK.B) need their classes added by hand; `lab-shares gaps` lists them.
17. **Member rebuild: NDX weight caps** (Nasdaq-100 methodology as quoted in an index supplement filed with the SEC on 2026-02-25, before the May 2026 change; change log read 2026-12-18).
    - Quarterly (March, June, September): each security's index shares move with its change in total shares outstanding (TSO and last sale prices as of the prior month-end), keeping the earlier adjustments. The resulting company weights (share classes together, GOOGL + GOOG) are tested: no company above 24%, and the companies above 4.5% together at most 48%. If neither is broken, "no further adjustments are made".
    - If a limit is broken, or in December, the company-level two-stage process runs: a company above 24% is cut to 20%; if the companies above 4.5% exceed 48% together, they are cut to 40% together (smaller companies may move to keep rank order); repeated until both hold.
    - December then applies the security-level step (share classes apart), starting from the quarterly final weights: a security above 15% is cut to 14%; if the five largest securities exceed 40% together, they are cut to 38.5%, and every other security is capped at the lesser of 4.4% and the fifth-largest weight. The supplement does not say whether December's company-level step starts from capped or uncapped weights; the rebuild uses uncapped market values, the reading that fits best (measured, 8 combinations tried).
    - ADRs and New York registry shares (e.g. ASML, AZN) are weighted on the depositary/US-listed shares only, not the company's global share count.
    - The 2023-07-24 special rebalance used the company-level process (companies above 4.5% together to 40%), on shares as of 2023-07-03.
    - From 2026-05-01 weights use Modified Market Cap (direct listings and ADRs: price times the lesser of reported shares and three times float shares); the live rebuild follows it from that date.
    - Measured with these rules (December company step from uncapped month-end values, smaller companies kept from overtaking capped ones): NDX 2024 agreement 99.2%, correlation 0.9991, mean miss 3.8 bp, largest 16 bp; every year 2016–2024 at 98.8% or better. December from capped weights gives 97.2% in 2024, and so does leaving out the rank-order clause.
18. **Healthy-market dip (§6a), agreed 2026-12-18 (v1.4).**
    - Each series uses its own index's days and members. "Down days" are close-to-close down days of that index; a flat day counts as down. The VIX 1-day change is a percentage change.
    - It is checked on the prior close, so it serves both snapshots. BAA10Y keeps the 2-day lag. Next-day close-to-close decides "established"; the 3-day return and open-to-close are shown for information.
    - Before 2016 it runs without the breadth filter, reported separately: SPX 1990–2015 and NDX 1990–2015 (FRED NASDAQ100 closes), both with VIX as frozen. An NDX 2001–2015 run with VXN in place of VIX (same thresholds) is shown for information only.
    - Dec 17, 2026 is checked on data through the Dec 16 close and marked "noted afterwards".
19. **Setup discovery (§6c), agreed 2026-12-18 (v1.4).**
    - Expected false finds come from rerunning the whole search on up/down labels shuffled in month blocks, 100 times. The report shows the distribution, not only the mean.
    - The model gets the stage-2 survivors (chosen on data through 2021) as features; the card shows only the stage-3 survivors.
    - The windows (discover 2016–2020, confirm 2021, validate 2022–2024) stay fixed until a series passes. Live days serve only as the live check (≥ 30 firing days). Once a series passes and the holdout is scored, a proposal for rolling the windows goes to the owner.
    - Quantile cut points are frozen from the discovery years (1990–2020 for member-free rules). The optional pre-market condition uses only years with ≥ 50% pre-market coverage.
    - One Benjamini–Hochberg correction covers every rule × the four series.
    - Retirement is checked at the quarterly run: a setup retires when its Wilson 90% interval over the validation years plus live days no longer clears 55% (45% for down setups).
20. **Setup bar and the 2021 check, agreed 2026-12-18 (v1.4).**
    - An up setup must beat both 55% and the index's base up rate over the same days: its Wilson 90% lower bound clears both. A down setup must be below both 45% and the base rate. This applies to the next-day and the 3-day outcome, for named and discovered setups.
    - A discovered rule with fewer than 15 days in 2021 skips the confirm stage and goes straight to validation. It still counts in the Benjamini–Hochberg correction. The shuffled-label test applies the same skip. Such setups carry a "not checked in 2021" tag in reports and on the card.
    - Reading 19 stands: the model gets stage-2 survivors only. Final survivors may join later as a challenger (§10b).
21. **Foreign filers' results (data check part 2, 2026-12-18).** The SEC acceptance time of a 6-K is not used alone: JD, PDD and Baidu often file days after the release, so their date comes from the date line inside the release; London filers (AZN, VOD) are filing day, before the open. The printed date always decides: the volume peak is a check only, and a release whose peak falls on another day keeps its printed date and is flagged (owner, 2026-12-18), so no high-volume day leaks into the earnings feature. The live daily fill uses the printed date alone. NetEase and Trip.com (to 2021) released in the New York evening before the 6-K was filed, so they are dated that evening, after the close (confirmed from company notices for some 2019 quarters, assumed for the rest; the trading day affected is the same either way). All 247 dates first taken from the SEC filing were re-checked against the printed date: nine were wrong in a way that matters (four Vodafone, three Thomson Reuters in 2025, one Trip.com, one Ferrovial) and are corrected, and one missing Vodafone release is added. Vodafone's other flagged releases, all 40 ASML releases and all 20 AstraZeneca releases were then checked by hand against the companies' own releases and results pages, with no further change; some Coca-Cola Europacific releases also mention another recent date and stay flagged. Each row carries a confidence (owner, 2026-12-18): confirmed (date and session from the release, the company or a filing made before the open), assumed (the date is printed, but before the open or after the close is assumed or taken from the SEC filing time), or flagged (a doubt is open: another recent date in the release, or assumed timing with the volume peak on another day). A 6-K the SEC accepted before the open on the printed date proves the release was out before the open, so it confirms the session; an acceptance after the close does not prove an after-close release. That is 164 / 123 / 49 rows; the earnings feature and the reports show how much weight rests on assumed and flagged timing. The Phase 2 model report runs the earnings-weight feature two ways, all rows and confirmed rows only, and reports the difference in log loss, to show whether the assumed timing matters. The comparison filters the foreign rows only, never the US releases, and has a third run that keeps every row but moves the unconfirmed ones by one trading day: 40 of the confirmed rows are ASML, so the confirmed-only run also drops most foreign companies, and the shifted run tests the timing itself. The live daily fill records the release time when a release is first seen; a new row is confirmed only when that first sighting itself proves before the open or after the close, and stays assumed when it was seen late. Volume check on the final table: 187 match, 84 flagged, 65 not tested (after 2024); results day must carry the highest volume of nine trading days, and 56 of the 84 flagged days still had at least 1.5 times normal volume. The checked table (336 releases, 16 companies, 2016–2026) is `packages/domain/src/lab/foreign-earnings.ts`; NXP 2016–2018 is not covered (≤ 0.5% of NDX weight). New releases are added the same way until a daily fill is built with the Phase 1 live jobs.
22. **Backup of the daily record (owner, 2026-12-18).** The nightly Mac backup (`~/TM backup`, local only, never a cloud-synced folder per ADR 0210) gains the index-outlook daily record once Phase 1 starts: frozen predictions, stored feature vectors, the owner's calls, scores and the version log. Unlike ml_v1 it cannot be recomputed, so it keeps more history: a daily copy for the last 30 days plus a month-end copy for every month (never pruned). ml_v1 keeps latest + 1 previous. The record gets its own dated copy on every day it changes (after the 09:10 and 16:30 jobs too), a dated copy is never overwritten, any part held in the database is exported to a file first, and a warning shows when the newest copy is more than one trading day old. The folder shares the Mac's disk with the original, so an external drive is recommended before Phase 1 goes live.
23. **Pre-market rows of another company (Phase 1 setup report, 2026-12-18).** The feed files a company's history under its ticker of today, so a ticker a member once held can answer with another company's bars: "IR" from 2017-05-15 to 2020-02-28 returned Gardner Denver while the S&P 500 member was Ingersoll-Rand plc (today TT), about 0.1% of SPX weight. The loader reads that member as TT before 2020-03-03, and every row is held against the member's own open that day (the daily bar, as traded): a 09:30 open more than 30% away is another company's, and the row is stored empty and logged. The check uses the same day's open, never the prior close, so real overnight moves stay (ABMD 2022-11-01, ADT 2016-02-16, FRC March 2023). A scan of all 801 ticker and company pairs found one more: "BBT" from 2016-01-04 to 2019-12-06 is another company, about 26% below BB&T (today Truist, TFC) and so inside the one-day tolerance; BBT is read as TFC before 2019-12-09, and a member whose 09:30 open is more than 3% from its own open on most of its days under one ticker (20 days at least) has all of those rows emptied. `lab-premarket repair` applies all of this to stored days. The old Dow (2016-01 to 2017-08) and CCE (2016-01 to 2016-05) have no 09:30 bars and count as missing weight. Halt days: the open-to-close label needs a 09:35 price for at least 95% of the index's weight. 2020-03-09 and 2020-03-12 are kept (98% of SPX weight priced; the 09:35 level is the halt level, about 7% down, and the session includes the halt); 2020-03-16 is left out (78% of SPX weight, 90% of NDX).
24. **Overnight series (owner, 2026-12-18).** The Phase 1 setup report's evening view puts what edge there is overnight, not in the session, so each index gets a third series: `index-v1-spx-co` and `index-v1-ndx-co`, "does the index open higher?".
    - **Label.** The rebuilt 09:35 level of day t against the close of day t−1, built from the members like the oc label (reading 1): each member's prior close to the close of its 09:30 five-minute bar, at prior-close weights. Up when the return is above zero; a tie counts as down; the return is stored. It ends where the oc label starts, so the two chain to the rebuilt close-to-close return. The day needs a 09:35 price for at least 95% of the index's weight (reading 23): 2020-03-16 is left out, and on 2020-03-09 and 2020-03-12 the level is the halt level. History starts in 2016, like oc.
    - **Snapshot.** Predicted in the close snapshot only (16:30 on t−1), frozen like the others. There is no pre-open prediction: by 09:05 the pre-market move is most of the answer. An evening prediction for this series counts only if it was frozen before 04:00 New York on day t, when pre-market trading starts; a later one is marked missed and never scored.
    - **Baselines.** Its own two: the base rate of higher opens in the training window, and yesterday's sign (base rate ± 0.02 toward the sign of day t−1's close-to-close return, known at the snapshot). The implied pre-market baseline does not apply. Measured on the Mac: the index opened higher on 56.9% (SPX) and 58.7% (NDX) of days in 2016–2021 and on 53.7% and 53.8% in 2022–2024, moving a lot by year (SPX 45% in 2022, 63% in 2024); yesterday's sign adds nothing, so the base rate is the one to beat.
    - **Pass bar.** Section 8 unchanged, on 2022–2024, with log loss better than both baselines; the holdout stays sealed.
    - **Scoring and record.** Scored every day in the 16:30 run with the other series, from the same 09:30 bars the oc label needs; one daily-record row per index (close snapshot), and the overnight return is kept in every day's context row. Tiers, track record and the monthly note treat it like any series.
    - **Card.** The evening card shows "opens higher: X%" under the close-to-close number, and next day's result line includes it. Until a model exists the figure is the base rate, and the card says so.
    - **Setups and discovery.** The setup library and section 6c discovery report this outcome too, with prior-close conditions only. It counts in every multiple-testing total: Benjamini–Hochberg and the shuffled-month null run over the rules × six series (was four).
    - **Status from the setup report v2.** The five evening-view passes (SPX overnight: Washout bounce, Capitulation follow-through, Healthy-market dip Loose; NDX: Capitulation overnight, Washout close to close) are candidates with a live check, not established: 5 passes in 42 tests. Nothing is established for the session. The one open-to-close pass (SPX, strong pre-market up) is also "candidate — live check".
    - **Live jobs.** No new job: the 16:30 run freezes two more predictions and scores two more outcomes; the 09:10 run is unchanged. `indexOutlook` in mlSummary carries 4×2 + 2 predictions.
25. **The member rebuild in the repo (2026-12-18).** `apps/ml-trainer/lab/outlook.py` is the one definition of the rebuild behind the labels, the implied pre-market move and the setups. It was ported from the measurement scripts of the data check and the Phase 1 setup report (kept for reference in the Drive specs folder, "index outlook – Mac scripts"); the live jobs and every later report use this module, never a copy.
    - **Official series.** `tm-companion lab-index fetch` stores the SPX and VIX-family closes from Cboe's daily history files and NASDAQ100, VXNCLS, BAA10Y and T10Y2Y from FRED in `lab.index_series`, each day with the time this computer first held it. A value the publisher later changes replaces the stored one, is logged, and the first value is kept.
    - **Share counts.** Counts as filed from `lab.share_count` (reading 16), used from the day after the filing. Before a company's first filing its first count is carried back and marked "backfilled" (not point in time). A count far from its neighbours that one of the stock's own splits explains is converted; one still 1.8 times off is rejected. The newest count is held against the earlier ones only, so a wild newest count cannot vouch for itself; a real jump that large comes back with the next filing.
    - **Splits.** A split is a jump in the adjusted-to-raw price ratio (above 1.2 or below 0.84) within 2% of a common split ratio. Each count is put in the share units of its as-of day and carried through the later splits.
    - **Prices.** A member's value on day t is its shares times its raw close of t−1. Returns use raw closes, so an ordinary dividend is a price fall, as in a price index; when the raw and adjusted returns differ by more than 3 points (split, spin-off, large special dividend) the adjusted return is used, and the prior close is put in the day's units for the pre-market move and the 09:35 level. A member price more than 50% from the prior close is left out as a bad price.
    - **Share classes.** Instruments named in the same filings are one company (GOOGL and GOOG are tied by hand). When two classes are members on a day, each gets half of the company's value; the NDX company step treats them together and the December security step apart.
    - **Estimates.** Where no usable count is filed (cover pages that give each class apart: Alphabet, Visa, Berkshire; some foreign filers) a dated estimate stands in: fixed dates joined by straight lines and flat outside them, never stretched over the loaded period. `check` reports the index weight that rests on estimates and on backfilled counts. Foreign filers' ordinary shares are turned into depositary shares; for NDX, ASML counts at 22% and AstraZeneca at 18.7% of full value (US-listed shares).
    - **09:35 level and implied move.** The implied 09:05 move counts a member without a pre-market trade as 0%. The 09:35 level reweights over the members that have a 09:35 price, and the day carries the co and oc labels only with 95% of weight priced (reading 23). `close_0935` is the close of the 09:30 five-minute bar, not an official level.
    - **Setups.** Section 6a as tested in the setup report: the close snapshot uses the prior-close conditions only (Washout, Capitulation, Overbought, Event day with VIX 20+, the three Healthy-market dips); the pre-open snapshot adds the implied move (≥ +0.3% for Washout bounce and Capitulation follow-through, the latter with 60% of weight traded; ±0.8% with the ten largest weights the same way for Strong pre-market; ≤ 0 for Overbought exhaustion). RSI(2) is Wilder's on official closes; BAA10Y's 20-observation change skips the newest observation (reading 5); breadth is the share of members above their 200-day average close and needs 200 bars for more than 80% of members.
    - **Not in the code yet.** Nasdaq's Modified Market Cap rule of 2026-05-01 (reading 17) needs float shares we do not hold: NDX weights after that date still follow the earlier rules. The day's high and low need all-day intraday bars and are not rebuilt.
    - **Acceptance on the Mac.** `tm-companion ml-outlook check` prints, by year, the rebuilt close-to-close return against the official one; every year 2016–2024 must pass reading 2 (correlation ≥ 0.995, agreement ≥ 97%), and 2025–2026 are shown as a data check of the weights only (no model reads them). `tm-companion ml-outlook setups` prints the setup report's tables; day counts and up rates should match setup report v2 to within the share-count differences above, and any setup whose pass or fail differs is reported before the live jobs start.
26. **Live record on the server, a replaceable call, and the Mac's hours (owner, 2026-12-18).** The owner agreed reading 24 with its additions (the member-built overnight label, the base rate as the baseline to beat, six series in every count, the 04:00 cutoff, the base rate shown until Phase 2) and the call tiers as built (75% and up Strong, 60–70% Lean, 55% No edge), and changed two things.
    - **The call can be replaced until 09:30.** Each entry is kept with the server's time and never changed or removed. The last entry before the 09:30 open is the call that is scored; the record and the card say "revised N times". Nothing is accepted at or after 09:30. The ML host's record holds every entry.
    - **The Mac's hours.** The companion holds the Mac awake around both runs on trading days (about 09:00–09:30 and 16:25–16:45 New York) and the Mac is set to wake before them. If it wakes late, the pre-open run still runs and counts as long as its numbers reach the server before 09:30; it uses the data up to its actual run time, and that run time is in the record. Every snapshot that is missed (not run, run too late, or refused) is logged with its reason. Built with the live jobs.
    - **Where the frozen numbers live.** Section 4's "frozen into `ml_prediction`" and section 9's scoring table become two tables of their own on the server, `index_outlook_snapshot` and `index_outlook_outcome` (`ml_prediction` holds a score per instrument and model run; the outlook has neither before Phase 2). A snapshot is stored once per session and kind, as it arrived, with the server's arrival time, which alone decides whether it counts (reading 12): before 09:30 for the day's series, before 04:00 for the overnight one. A second snapshot for the same session and kind is refused; a late one is kept and shown as "arrived too late: not scored".
    - **Outcomes.** After the close the ML host sends each index's close-to-close, overnight and session returns (derived numbers only; prices stay on the Mac). An outcome is written once. One made from the rebuilt close, because the official close had not arrived, is replaced once by the official one and is marked "rebuilt close" until then.
    - **Scoring.** The app scores what it holds: each frozen number and the owner's call against the outcome (up when the return is above zero, a tie is down; Brier and log loss as in section 9). The ML host keeps the same numbers in its own daily record with the feature vectors, which never leave the Mac.
    - **Card.** For the session shown: per index the number for each series with where it comes from ("Base rate", "VIX only", "Pre-market move"; "Model" with its tier once one passes), "Opens higher: X%" from the evening, the expected one-day range from the prior VIX close, the implied pre-market move with the weight that had traded, the setups that fired marked "not yet proven", when each snapshot arrived, the owner's call beside them, and how the last finished session went.
27. **Share counts the company feed does not carry (2026-12-18).** The first check of the repo's rebuild on the Mac failed three of 18 index-years (SPX 2024 at 96.8%, NDX 2016 at 96.4%, NDX 2017 at 94.4% and correlation 0.9942; NDX 2024 came out at 98.4% against reading 17's 99.2%). The setup tables held (no setup changed between pass and fail). The cause was share counts, in two parts, and reading 25's rules change as follows.
    - **Why counts were missing.** The SEC's company-facts data gives only figures reported for the whole company. A cover page that lists each share class apart (Meta, Mastercard, Comcast, Nike, UPS and about 50 more) therefore gives no count, or one that is years old from before the company filed that way. And the cloud found a company by today's ticker, which 136 former members no longer have. In all, 190 of 779 members had no count in the store.
    - **Each member's SEC number.** `apps/companion/src/lab-member-ciks.ts` names the SEC number of every member since 2016 (794 rows; measured on the Mac from dated copies of the S&P 500 list, SEC company names and 32 by hand). A holding-company change has two numbers and the hand-over day: filings count from the old number up to that day and from the new one after it. Old and new DuPont, and old and new Dow, are told apart by the day the member left. This replaces the nine old numbers of reading 16.
    - **Weighted-average counts.** The company feed also gives each filing's weighted-average diluted share count (basic where diluted is not tagged) for the newest period the filing reports, the quarter before the year to date. It is an average over the period, not a count on a date, and it includes dilution; the store keeps it in a table of its own (`lab.share_weighted`), never mixed with the filed counts.
    - **Which count is used.** A filed count is used for at most 400 days after its filing. When the newest filed count is older, the newest weighted-average count stands in (source "weighted"). When that is over 400 days old as well, the more recent of the two is kept and marked "stale". Dated estimates (Alphabet, Visa, Berkshire, the banks that file with the FDIC, some foreign filers) and the carried-back first count are as in reading 25.
    - **Placeholders and jumps.** A filed count under one million shares is a shell company's placeholder around a merger or spin-off (Linde, Dow, Corteva, Baker Hughes and others) and is not read. A count 1.8 times off its neighbours is still rejected, except when a weighted-average count for a period ending from 100 days before it to 400 days after shows the same level within 1.5 times: that is a merger's new count (Charter, August 2016), not an error.
    - **What `check` reports.** For each year and index, the average index weight resting on weighted, stale, estimated and backfilled counts, beside the correlation and agreement; and the same split for the last day. The acceptance is unchanged: every year 2016–2024 must pass reading 2 with these rules, measured on the Mac before the live jobs start.
    - **Corrections to the measurement scripts.** The scripts behind the data check used a wrong SEC number for Endo, Envision and L3, Tyco's number for Johnson Controls before 2016-09-06, and the successors' numbers for old DuPont and old Dow; for 13 other holding-company changes they read only the later number, so part of their weights rested on carried-back counts. The table above has the corrected numbers. Reading 17's fit (99.2%) is to be measured again with them.
28. **The live run on the ML host (2026-12-18).** `tm-companion ml-outlook evening`, `preopen` and `outcome` do by hand what the companion's clock will do at 16:30 and 09:10 (the clock, holding the Mac awake and the record's backup follow in their own changes). `--trial` computes and prints without recording or sending; `ml-outlook status` lists the last sessions' snapshots: frozen, arrived, in time, or missed and why.
    - **Baselines per series.** Close to close and open to close: base rate, yesterday's sign and VIX only (a logistic on the prior close's VIX and its one-day change); pre-open close to close also the implied pre-market move alone. Overnight: base rate and yesterday's sign (reading 24). "Yesterday" is the session before the one predicted. Probabilities are kept between 1% and 99%.
    - **Versions.** The baselines are fitted on every day from 2016 through the last day of the month before the session's, the first time that month needs them, and then read back unchanged: `baselines-2026-12-c3` is December 2026 under code version 3. A new month or a new code version makes a new version; an old one is never refitted. The fitted values are kept in the record's version log.
    - **Closes not posted yet.** An index whose official close for the prior session has not been posted uses the close rebuilt from the members, and the snapshot says so (reading 11). The VIX has no stand-in: without its close the snapshot waits. When the publishers post is being measured on the Mac; the clock's change settles which close the 16:30 run reads.
    - **A late pre-open run.** On time (09:10 to 09:15) the pre-market summaries end at 09:05, as on every day of the history. A run that starts later reads the five-minute bars finished by its own start, and the record keeps the cut it used and how late it ran. A run at or after the 09:30 open is not made: it is noted as missed with the reason. The server's arrival time still decides whether a sent snapshot counts (reading 12).
    - **Splits on a day still to close.** For past days the adjusted close shows a split. Before the close it does not exist yet, so a member whose pre-market price is more than 16% below or 20% above its prior close and within 2% of a common split ratio is read as splitting today, and its prior close is put in today's units. The record lists every member read this way, so a wrong guess (a takeover near +25%, say) can be seen.
    - **The daily record.** Tables on the ML host, append-only (the database refuses a change or removal): the version log; one row per session and snapshot with exactly what was sent, the full feature vector per index (prior-close conditions, the setups checked, member counts, the ten largest weights, the weight by share-count source, the implied move and its coverage), the day's context and when the run was made; the server's arrival time of each snapshot and which series it is in time for; what each session did, with a second row when the official close replaces the rebuilt one; every score; every entry of the owner's call; every missed snapshot. A snapshot is written to the record first and sent second: one that could not be sent goes out on the next run, with its original numbers.
    - **Scoring on the host.** Every frozen number is scored against the outcome (hit, Brier, log loss), once on the rebuilt close and once more on the official one when it arrives. The owner's last entry is scored close to close and on the session. The app's own scoring (reading 26) is unchanged.
    - **Not in the record yet.** The session's high and low are not rebuilt, and "top drivers" start with the first model.
29. **Where the 16:30 snapshot gets its closes (2026-12-18; told to the owner the same day, who may still object).** The publishers' daily files carry a session's row hours after its close: on 2026-12-17 Cboe's SPX file changed at 21:11 New York and its VIX file at 21:20, and FRED's Nasdaq-100 close at 23:37. A snapshot at 16:30 cannot wait for them, and the VIX cannot be rebuilt from members. So:
    - **Closing quotes.** From 31 minutes after the close the ML host asks the app for its Cboe index quotes (the ones the indices strip shows; 15 minutes late, so by then they show the closing values of SPX, NDX and the VIX, which trades to 16:15). The app reads them itself, as it does for the strip, under the same switch; the Mac sends nothing to Cboe's quote files (ADR 0216). `tm-companion lab-index quotes` does the same by hand.
    - **When a quote counts as the close.** Read between 31 minutes and four hours after the close, with its value struck between five minutes before and 75 minutes after the close. A value struck at another time (a feed that stopped mid-session, the VIX's evening session) is not taken, and the reason is logged.
    - **Order.** The publishers' files first; a quote for what they do not carry yet; the member rebuild for an index that has neither (reading 11), marked "rebuilt close" as before. Without a VIX close the snapshot waits. The record says for each index where its close came from (official, quote or rebuilt) and where the VIX came from.
    - **The publisher's row still rules.** When the file carries the day, its value replaces the quote's; the record keeps the quote as the first value seen and logs a difference. Outcomes, scores, baseline fits after that day and every research stage read the publishers' rows alone: a session is scored on the rebuilt close first and on the official close when it arrives (reading 28), never on a quote.
    - Code version 4 (`baselines-2026-12-c4`).
30. **The clock on the ML host (2026-12-18; owner's instruction of the same day on Mac availability).** While the companion runs, a clock of its own makes the snapshots and records the outcomes; the commands of reading 28 stay for runs by hand. It runs beside the companion's other jobs, so a long job cannot hold a snapshot past its hour.
    - **Pre-open.** From 09:10 New York on a trading day, tried every two minutes until it is frozen. A run after 09:15 reads the pre-market bars finished by its own start and the record keeps how late it ran (reading 28). At the 09:30 open an unfrozen snapshot is noted as missed.
    - **Evening.** From 16:31 (31 minutes after the close, when the closing quotes are final; reading 29), tried every two minutes. Until 16:44 it waits for both indexes' own closes (the file or a quote); from 16:44 the member rebuild stands in for an index still missing. Without the VIX close it goes on waiting, every 15 minutes after 16:47, until the next session's open; one frozen after 04:00 no longer counts for "opens higher" (reading 24), and one not frozen by the open is noted as missed. On an early close the times move with the close.
    - **Outcomes.** With the evening run the finished session is recorded on the rebuilt close and scored; when the publishers' closes for the session and the one before are held it is recorded again on the official close (usually the next morning for NDX). Only sessions with a frozen snapshot are recorded.
    - **Every missed snapshot is noted once, with the reason**: what it was still waiting for at the open, or that the companion was not running, with the time it last ran and the time it ran again (the Mac asleep, switched off, or the companion stopped). Nothing before the clock's first run on the computer is a miss. `ml-outlook status` lists them and says when the clock last looked.
    - **Holding the Mac awake.** macOS keeps one repeating wake time, the 08:55 the owner set, so nothing could wake the Mac again for the evening run. The companion therefore keeps it from idling to sleep from 08:58 until 47 minutes after the close on trading days (one `caffeinate` for the stretch, not two short ones around the runs). It cannot keep a Mac with a closed lid awake, and it does nothing on days without a session.
    - **Sent later if it must be.** A snapshot is frozen on the Mac whether or not the server can be reached and is sent on the next look; the server's arrival time still decides whether it counts (reading 12).
    - **Only on the owner's ML host.** The clock starts working once the server has answered the computer's request for the owner's calls, which it does for a platform admin's companion only.
31. **What the trial runs on the ML host changed (2026-12-18; told to the owner the same day, who may still object).** The live run of reading 28 was tried on 2026-12-17 and 12-18 before its first real snapshot. With the gate below loosened its numbers matched the reference scripts (12-18 implied pre-market move SPX −0.27% against −0.27%, NDX −0.66% against −0.68%). Three faults and two gaps in the Nasdaq-100 weights were found:
    - **Two gates instead of one.** A run needs a close for at least 95% of an index's members, as before, and a share count for at least 90%. One gate on "members with a weight" stopped every NDX run: six foreign members had no count (95 of 101). The record keeps both shares and names the members without a count.
    - **A split before the close.** A pre-market price is read as a split taking effect that day only when it has at least halved or doubled against the prior close and sits within tolerance of a common ratio. Since 2016 the first rule (any common ratio) fired 128 times: 53 were splits and 75 were news (near 5:4, 43 of 44 were news; near 4:3 all 19; near 3:2 all five). At a ratio of one half or less all 46 were splits, and so was the one price at eight times the prior close. Near two thirds of the prior close it is a 3-for-2 split five times and bad news eight times: that price is left out of the day's pre-market figures and the record names it. The day's adjusted close still settles every case afterwards (reading 28).
    - **History is built only when a version is fitted**, once a month (reading 28), not on every run: a snapshot took about 145 seconds and now needs the day's own figures alone.
    - **Share counts for six foreign members** (ARM, ASML, CCEP, FER, NBIS, TRI), which the company feed has no count for: shares outstanding from their annual reports and 6-K covers, dated as of each count and marked "estimate" in the check as before. ASML keeps the US-listed share of reading 17. The former members JD, NTES and CHKP keep what they had.
    - **Nasdaq's low-float rule (in force from 2026-05-01).** Nasdaq's FAQ of May 2026: a security is weighted on "the lesser of its eligible listed market value or three times its eligible float market value", "up to and including when a company has a float of 33.3%"; above that the full listed value counts. It reaches a fast-entry member on its entry and the members already in the index "at the June 22nd quarterly review"; floats are reviewed at each quarterly review. Unlisted share classes count for eligibility and ranking, not for the weight. The rebuild applies it before the caps of reading 17, from a hand-kept table: SPCX (entered 2026-07-07) on a float of 638.9m shares, and from the September rebalance on 1,400m; ARM from 2026-06-22 on 141m. Measured on the reference scripts, the data-only year 2026 goes from 96.7% agreement (0.9978) to 97.9% (0.9990, 5.5 bp) with the rule and the six counts; 2016 to 2024 are not touched by the rule.
    - **Companies with an unlisted class** (SPCX, ANT, MDLN) are counted on their listed Class A shares, from the 10-Q covers and prospectuses, never on a count that covers every class.
    - **The Nasdaq-100's reconstitution of 2026-12-21** (Nasdaq's release of 2026-12-11) is added by hand after the imported history, as S&P 500 changes are: ANT, GM, HLT, KMB and MDLN in; ALNY, CRWV, DXCM, MCHP and ODFL out. From that day: ANT enters under the low-float rule on a float of 1,127m shares (the shares sold in its offering; 7,730m Class A are listed), so 3,381m count; MDLN counts in full (898m Class A; its float is about 60%); SPCX counts on its full Class A (8,246m), free of the rule, because the lock-up releases through November put its float above a third.
    - **Provisional.** Nasdaq does not publish the floats it uses, and the companies' filings could not be read directly (figures were taken from pages that quote them, with each filing's accession number, in the note beside the reference scripts). SPCX's September float is the one that fits its published weight after that rebalance (2.82%), not a filed number. SPCX being free of the rule from December is an inference from lock-up release totals; with the rule still on it would weigh about 3.1% instead of about 5.9%. ANT's float may also include up to 316m employee shares (4,329m counted instead of 3,381m). Whether the rule comes before or after the caps is not stated. The index funds' holdings published from 2026-12-21 settle the SPCX and ANT weights; the table is corrected from them.
    - **Baselines and the sealed years.** The live baselines are refitted each month on every session through the prior month-end, 2025 and 2026 included (reading 28). They are base rates and yesterday's sign, with nothing chosen on those years; the model's selection and the pass bar still never see 2025-01-02 onwards (§8).
    - Code version 5 (`baselines-2026-12-c5`).
32. **The companion starts by itself at login (2026-12-18; the owner's "ok" of the same day to the offer made with reading 30's power settings).** The clock of reading 30 only runs while the companion does, and until now the companion was started by hand. `tm-companion agent install` on the Mac writes a launchd agent for the logged-in user (`~/Library/LaunchAgents/com.tradingmagician.companion.plist`) that runs `tm-companion run` at login and again a minute after it stops with an error; `agent remove` takes it away and stops that companion; `agent status` says whether it is on.
    - It starts the same Node and the same repository copy as the install command itself, and writes its log to `logs/companion.log` in the companion's data folder. After an update that moves those, `agent status` says so and `agent install` is run again (which also restarts the companion on the new code).
    - Two companions never run on one data folder: when one started by hand is running, install writes the file, starts nothing and says to stop that one first.
    - The file holds no secret: the pairing token stays in the companion's settings file, and only PATH, HOME, LANG, TZ and the companion's own folder settings (data, Python, backup) are copied.
    - An agent starts at login, not at power-on. With FileVault on, a Mac that restarted (a macOS update overnight) runs nothing until the owner has logged in; the clock then notes what was missed with that reason (reading 30).
33. **How the daily record's backup is made (2026-12-18; builds reading 22).** The record lives in the companion's local database (frozen snapshots with their feature vectors, arrivals, outcomes, scores, the owner's calls, missed snapshots, the version log) and in the fitted versions' files.
    - **A copy of its own, as files.** Every five minutes the clock compares the record with the newest copy; when it has grown, each table is written out as one line of JSON per row, the version files are put beside them with a manifest (row counts and a SHA-256 per file), and the whole lands in the backup folder under `index-outlook-record/<New York day>_<time>`. So a copy follows each snapshot and each outcome within minutes. A copy is written beside the others and only then given its name: one cut short is never taken for a copy, and none is written over.
    - **What is kept.** Of each day the newest copy; of those, every one from the last 30 days, and the newest of each month for good. A day's earlier copy goes only once a later one is whole (the record only grows, so the later copy holds everything the earlier one did).
    - **Same place and same refusal as the feature store's copy**: the folder set with `tm-companion ml-backup <folder>`, never a cloud-synced one (ADR 0210), also on an external drive. A folder that is not there (the drive unplugged) skips the copy and the companion's log says so once.
    - **Warning.** `tm-companion ml-outlook status` and `tm-companion ml-backup` say when the record has no copy, or when the newest copy is more than one trading day old while the record has grown since. The warning on the Pattern Lab page comes with the track record panel.
    - **Putting a copy back.** `tm-companion ml-backup restore-outlook <folder of one copy>` checks the copy against its manifest, adds the rows the record lacks and the version files that are missing, and changes nothing that is there; `ml-backup now` copies at once.
34. **The members' closes reach the ML host within minutes of the close (2026-12-18).** Measured on the Mac on 2026-12-18 (rebuilt from the bar store's update times): the companion's lab pass fetched at most four batches of 25 instruments every pass, about every ten minutes, so at 16:30 it held the day's bar for 185 of 503 S&P 500 members and 38 of 101 Nasdaq-100 members, and all of them only at 17:19. The evening snapshot of reading 30 would have waited for the gate of reading 31 until about 17:20. The limit now holds back only first downloads of a whole history; batches that add the newest days are not limited, and every member's new day comes in one pass of a minute or two after the close. Whether a bar fetched in the first minutes after the close carries the official closing price is checked on the Mac (the next day's pass reads the last days again and corrects it either way). The publishers' files had no row for the day at 17:42 New York, as reading 29 expects.
35. **Owner's follow-ups of 2026-12-18 (17:50 New York).**
    - **The Mac stays awake until the evening's work is done.** The hold of reading 30 no longer ends at a fixed 16:47: it lasts from 08:58 until the evening snapshot is frozen and sent and the finished session is scored (when it had a snapshot), at the latest four hours after the close (20:00; 17:00 after an early close). Until then both are tried every two minutes. The companion's log says when the snapshot froze (New York time) and when the Mac was let go, or, at 20:00, what was still owed; the work goes on whenever the Mac is awake after that.
    - **"Weights estimated".** A snapshot in which a member whose weight rests on an unconfirmed float or class count carries weight (for now SPCX and ANT) says so: the record keeps the members and their weight together, the push carries them (`weightsEstimated`), and the card shows "Weights estimated: …, until index fund holdings confirm them". A member leaves the list once an index fund's published holdings confirm its weight. Fund holdings may be used to confirm index weights only; a fund's prices never stand in for the index.
    - **Brand-new members.** Breadth (§6a) counts a member only once it has 200 daily bars: until then it is left out of both the count above the 200-day average and the members counted, and breadth is reported only while at least 80% of the index's members have 200 bars (otherwise it is unknown and the setups that need it do not fire). No other Phase 1 measure uses a member's own 200-day history: the index-level conditions come from the index's own closes. A new member enters the weights, the rebuilt close and the pre-market move from its first day in the index, as long as it has the prior close and a share count; without them it is named in the record and counts against the gates of reading 31.
36. **Owner's card fixes of 2026-12-18 (18:54 New York).**
    - **Each index's own expected range, with its source named.** The snapshot carries `expectedRange` per index: SPX ± VIX/√252; NDX ± VXN/√252 when the prior session's VXN is held (Cboe's file, else FRED's), else VIX/√252 × the NDX/SPX 20-day realized-volatility ratio (standard deviation of the last 20 daily log returns of each index's close, rebuilt where the official close is missing). Cboe posts VXN about 17:30, after the evening snapshot, so the evening NDX range is normally the scaled VIX one and the pre-open one reads VXN; an earlier day's VXN is never used for the prior session. Measured on the Mac (2016 on, 2,737 days): the scaled VIX runs a median 9.8% above VXN (5th to 95th percentile −9.5% to +40.4%), so the label always names the source: "(VXN 23.53 ÷ √252)", "(VIX 17.39 ÷ √252)" or "(VIX 17.39 × 1.45 NDX/SPX 20-day realized volatility ÷ √252; VXN not yet published)". A snapshot frozen before this field existed shows SPX's VIX range and no NDX range.
    - **Whole percents for probabilities and confidence choices.** The card's probabilities ("Closes higher than the prior close: 57%") and the owner's confidence choices and calls ("Up 70%") are whole percents, an exception to the two-decimal rule for percentages; returns, the pre-market move, the expected range and weights keep two decimals.
    - The record also names the members without a close at the freeze (`members_unpriced`).
37. **Phase 2 step 1: the feature table (owner's go, 2026-12-18 19:12 New York).** `apps/ml-trainer/lab/outlook_features.py` builds section 5 for every session from 2016-01-05, one row per index and session t (the session predicted), version "outlook-features 1".
    - **What a row may read.** Evening columns are known at the close of t−1: index levels and member prices through t−1, member weights for t from the t−1 close (`weights(..., prior_only=True)`, so a day's weights never read that day's own prices), FRED series lagged as reading 5, the calendar of t (from NYSE rules in the code, not from which sessions the data holds). Pre-open columns add the members' 09:05 pre-market summaries of t (split read as at 09:05, as the live run does) and the earnings releases out between the t−1 close and 09:05 on t (an 8-K accepted after 09:05 does not count). Labels (cc, oc, co of t) sit in their own `label_` columns and no feature reads them.
    - **Families** (tagged per column, with the snapshot it is available in): own index and the other one; volatility (VIX, VIX9D/VIX, VIX/VIX3M, VVIX, VXN); members (breadth 50/200, advance−decline, 52-week highs−lows, cap- minus equal-weighted 1/5/20-day member return, top-10 return and RSI(2), oversold/overbought weight, eleven sectors' weight × 1d and 5d return); cross-asset (six ETFs 1d/5d, HYG−LQD, BAA10Y and 10y−2y with their 20-day change); calendar (day of week, turn of month, OPEX, FOMC and the day after, CPI, NFP, half days, after a holiday); the section 6a setups as flags; pre-market (implied move, top-10 move, coverage, dispersion, activity against its 20-day average); earnings (weight reporting and its pre-market move). Evening snapshots have no earnings columns: what is released between 16:00 and an evening freeze depends on the freeze time, so it is left out rather than guessed.
    - **Earnings source.** US members: every 8-K with item 2.02 in the SEC's own submission files, read on the Mac for each member's SEC number (reading 27's table, former members and holding-company changes included) from 2016 (`tm-companion lab-earnings fetch`, table `lab.earnings_release`; the SEC asks for a contact in the User-Agent, saved once with `lab-earnings contact`). EDGAR's acceptance time is read as the instant it is (UTC): before 09:30 New York = before the open, from 16:00 = after the close, a release accepted during the session is "assumed". The app's own releases are not used: they start in February 2024 and read the acceptance time as New York wall time, 4 or 5 hours late (Mac, 2026-12-18), which is a separate fix in the app. The fetch reports acceptance times outside EDGAR's 06:00–22:00 filing hours, which would show at once if the time were read wrongly. Measured on the Mac with this source and the foreign table: 97.9–99.9% of index weight has a release in the prior 110 days in every year 2016–2026 (largest gap BRK.B, about 1%), so no coverage column is added. Foreign filers: the checked table of reading 21, run three ways (every row; foreign rows only when confirmed; unconfirmed foreign rows a session later); they are the only rows without a release time (239 before the open).
    - **Checks.** Unit tests (`tests/test_lab_outlook_features.py`): every feature of four sessions is identical when rebuilt from data cut at that session's prior close (and 09:05 pre-market); changing a session's own prices, official close and 09:35 prices moves its labels and none of its features; the earnings window and its three runs; the data hash. On the Mac, `tm-companion ml-outlook features --check N` rebuilds N random sessions of 2016-11..2024 from the store cut at their prior close and compares every column with the full build (`lookahead_check.json`). The manifest holds the column list with families, rows per year, the missing share per column and year, and a sha256 of the data, which the step 3 pre-commit cites.
    - **Index history and the member-free file.** The index-level columns (own index and the other one, volatility, credit, cross-asset) read the official series on their own session grid (every day with an official S&P 500 close since 1990, plus the members' days), so their 60- and 200-day windows are full from the first session of 2016; member columns still start with the members' bars (breadth 200 needs 200 bars). The same function writes `history.parquet` beside the table: the member-free columns and the official close-to-close label for every session from 1990-01-02 to 2016-01-04 (reading 6), with its own sha256 in the manifest. FOMC/CPI/NFP flags are empty before 2016 (the table starts then); the other calendar columns come from NYSE rules, which do not know pre-1998 differences such as Martin Luther King Day trading. Section 6c discovery reads it only for member-free rules of the close-to-close series. A unit test checks that a history row is unchanged when the series are cut at its prior close.
    - **Owner's review of the feature table (2026-12-18).** Rolling means are empty only where their own window has a missing value (one missing VIX day no longer empties every later 20-day ratio). The index's own closes are read as published, not carried forward: a session without an official close leaves every column that would span it empty (returns, RSI, realized volatility, the streak, and the section 6a setups, whose 5-day look-back and RSI now read the session grid), and the manifest counts the sessions without an official SPX, NDX, VIX or VXN value per year; from 2016 the NYSE calendar adds every session to the grid so such a gap shows. History is built from the publishers' rows only; the live run reads its newest close as Phase 1 does (publisher, else the app's quote, else the rebuilt close, marked on the record). A store without `lab.earnings_release` stops the build (`--no-earnings` builds with empty, not zero, earnings columns), and the manifest gives release rows by source, confidence and session, rows without a release time, and the index weight of members with a release in each year. The FOMC column holds scheduled statements only: the 2020-03-03 and 2020-03-15 cuts are left out of the features and the event-day setup; a release on a day the market is closed counts on the next session. The manifest also lists the inputs the `--check` rebuild does not cut (share counts, earnings table, sectors, membership), the index weight resting on counts that are not as filed per year, and the label check with the prior-close weights: per year, the rebuilt close-to-close return and overnight × session against the official return (reading 2's bar).
    - **Owner's re-review and the first real-data check (2026-12-18 20:20 New York).** Fixes accepted. A trial of the no-lookahead check on real data then failed on 4 of 4 sessions by small amounts: Phase 1 carries a company's first share count back before it was filed (BKR 2019–2020, TEAM 2021, AVGO early 2016; largest weight about 1.1%), and a build cut at the prior close cannot see that count. In the feature table and its labels a member now has no weight before its first filed count (`filed_counts_only`); with it the four sessions rebuild identically and every year 2016–2026 still passes the label check (NDX 2016 98.8%, 2017 99.2%). The Phase 1 live jobs and baselines are unchanged. The manifest lists the members left out per index and year (`members_before_first_count`) and notes that the CPI and NFP days are the days the releases came out, not checked against the schedules published in advance. The Mac's step 1 run reports the acceptance hour of every release in New York time (with the count outside 06:00–22:00) and the rows by session, a 60-session no-lookahead check with at least 5 sessions per year (including 2020-03-16, a Nasdaq-100 rebalance effective day, a half day and the session after one), and every column with more than 5% missing in any year, with the reason.
