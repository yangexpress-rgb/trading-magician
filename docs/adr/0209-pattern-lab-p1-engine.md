# ADR 0209: Pattern Lab P1b–P1d: labels, the discovery engine, validation and the lockbox

- **Status:** accepted
- **Date:** 2026-12-17
- **Design refs:** N746, N747, N748, N749. Yong's go on the P1 plan (2026-12-17): O320 lockbox, O321
  search size (≤3 conditions, ~50,000 tries), O322 "holds up" bar, O323 long only, §11 null-model
  control on every objective, rules only (no model-scored screens), O315 bias bound. Builds on
  ADR 0205 (P0) and ADR 0208 (P1a).

## Context

P1a lets an admin commit an objective and its lockbox and hand a run to the ML host. The host now
has to label every stock and session, search feature combinations itself, and say honestly
whether anything it found is real, with every try counted.

## Decision

1. **Labels trade the way the app trades (N746).** `labLabelAt` (@tm/domain): a long entry
   decided on a close fills at the next open plus slippage; each close from the fill session on is
   checked against "Gain % ≥ target", "Gain % ≤ −stop" and "Trading days held ≥ limit" (the fill
   session counts as day 1); the exit fills at the next open less slippage. Forward return exits
   on the close where days held reaches the holding period. A barrier is a close beyond it, not an
   intraday touch: the plan's wording described high/low barriers; the label follows the app
   instead so a pattern found here back tests the same. A reconciliation test runs the back-test
   engine with the same exits as Exit when conditions and matches every cycle's exit session and
   fill prices (to the engine's 4 printed places; unrounded to 1e-9). The companion stores labels
   in `lab.label`, reading bars only up to the end of the search period, so no label reads a
   lockbox price.
2. **The engine (N747)** runs on the host as `python -m lab` (apps/ml-trainer, the trainer's
   pinned numpy / scikit-learn, no new packages). Rows are member stock-days with a known label;
   the outcome is the label return above that day's universe average (excess). Per test year 2017
   to 2024, trained only on earlier years with a 10-session purge (labels deciding within 10
   sessions of the test year or exiting in it are left out; with expanding windows an embargo
   after the test year never applies):
   - **Screen:** HistGradientBoosting and a regularised logistic baseline on the training years;
     features ranked by permutation importance (ROC AUC) on the last training year; the top 16
     go to the search. A feature in the top 16 in most years is "stable"; in one year only, it is
     reported as such. Pair interactions are not attributed separately: the search tests pairs
     and triples directly.
   - **Search:** atoms are "feature ≤ its 10th/20th/30th or ≥ its 70th/80th/90th training
     percentile"; beam search to 3 conditions (O321), never two conditions on one feature, at
     least 200 training events. Every combination scored is one trial in the ledger
     (`lab.trial`, stays on the host). The cap is split evenly over the 8 yearly searches and the
     control (25,000 for the search, 25,000 for the control at the default 50,000).
   - **Out of sample:** each yearly search's top 5 rules are scored on its test year.
   - **Control (§11):** the same pipeline, budget and seed on outcomes moved to other dates in
     blocks of 20 sessions, each stock keeping its own outcomes.
   - Seed and a data fingerprint (sha256 over spec, rows and features) make a run reproducible:
     same data, same seed, same ledger.
3. **Validation and verdicts (N748).** A candidate is a rule (features, sides, percentiles) the
   yearly searches chose; its record is the test years whose search chose it. Shown with:
   deflated Sharpe on its out-of-sample daily series, with the raw trial count and the effective
   count (participation ratio of a 400-trial sample's event overlap, scaled to the raw count);
   the control's 95th percentile of candidate t; positive test years; events; and the O315 bound
   (missing events from unpriced member-days at the candidate's rate, at the 1st-percentile excess
   for the worst case and at departed members' mean for the average case). "Holds up" needs all of
   O322: deflated Sharpe ≥ 95% on the effective count, above the control's 95th percentile,
   positive in ≥ 6 of 8 test years, ≥ 200 events, and the worst case still ≥ 95% with a positive
   mean. Otherwise the first bar missed is named in plain words. Frozen thresholds for a candidate
   are its percentiles over the whole search period.
4. **Result and lockbox.** The host pushes `lab_run_result` (derived figures only, ≤ 20
   candidates); the worker keeps it in the Research Store's `lab_artifact` (kind `run_result`,
   Research migration 0008, Core migration 0177 for the Core fallback) and marks the run done. An
   admin opens the lockbox once per candidate (`lab_lockbox_opening`, Core migration 0177,
   `lab_open_lockbox`: finished runs only, second opening refused, record never changed or
   removed). The host gets openings with `lab_runs`, labels the lockbox, applies the frozen rule
   (nothing refitted) and answers once with `lab_lockbox_result`; the card shows it apart from the
   search figures.

5. **Former members by ticker (N749).** The Alpaca probe of 2026-12-17 found daily bars for 108
   of the 116 former members the app has no listing for. The lake now reads them by ticker
   (`lab_symbol_bars`, adjusted and raw) and keeps them in `lab.bar` like any other stock, so
   Alpaca is asked only for new days. A ticker is used only where the bars are the member's: they
   must cover its whole time in the index (from the lake's start) with no hole longer than ten
   sessions, and they are cut 100 days after it left, because tickers are often reused later
   (`lab.former_member` records each verdict and its reason). Each gets a stable local id; the
   view `lab.membership` gives vetted members that id, and the lake, the checks and the engine
   read membership through it. Unvetted names stay unpriced and stay in the O315 bound.

   Amended 2026-12-17 after the first Mac pass (83 of 116 verified, 25 rejected only because
   trading stopped 2 to 10 days before the index dropped them, SIVB and FRC among them): the bars
   may also stop up to ten sessions before leaving (vetting rule 2; rejections under rule 1 are
   checked again). Ranks are over each day's members, so when the set of vetted members changes
   (`lab.rank_state` keeps its fingerprint) every stored day is ranked again, once vetting, bar
   fetches and features have all caught up.

   Amended again 2026-12-17: International Paper's dividend-adjusted daily history from the feed
   was negative for 2,747 of 2,755 sessions. A stock whose dividend-adjusted bars have any price
   at or below zero is downloaded again split-adjusted only (`lab.bar_state.adjustment =
'split_only'`, with a note); its features are worked out again and every day re-ranked. The
   bar check now looks at every stock for prices at or below zero, not only the 12-stock sample.
   Stored ranks are dropped only in the pass that can rank every day again.

   Amended again 2026-12-17 (listings): the app links membership periods to listings by ticker,
   and tickers are reused. CBS/ViacomCBS/Paramount (2016–2025) was priced with today's PARA
   (zero volume on 2,210 member-days, a 49-fold jump in Feb 2021 that moved the daily universe
   average by ~9.8 points), and Dow Inc. carried Dow Chemical's prices and a frozen stretch. Now
   a stock's zero-volume bar is no bar; bars before a gap of more than 60 days that ends by 30 days
   after the stock joined are another company's and are dropped; a membership period whose
   listing has bars on under half of its sessions is unpriced (`lab.listing_check`, read by
   `lab.membership`) and counts in the O315 bound. A first download that came back empty is
   asked again after an hour. Check `listings_match` names such periods and any member that moved
   more than fourfold in ten sessions. Runs 1–4 predate this and are to be repeated.

   Amended again 2026-12-17 (spin-offs): the feed adjusts some spin-offs as if they were splits,
   multiplying every earlier split-adjusted (and so fully adjusted) price by a whole number:
   TGNA 2017-06-01 ×3, WRK 2016-05-16 ×6, APTV 2017-12-05 ×3, CNX 2017-11-29 ×8. A day where
   the adjusted close moves below 0.4× or above 2.5× while the raw close moves between 0.6× and
   1.6× is such a break (`lab-spinoff.ts`); every earlier bar's prices are scaled so that day
   reads flat (a holder keeps both companies' shares) and its volume is scaled back by the feed's
   multiple. Stored histories holding a break are downloaded again and repaired, and their
   features and every day's ranks are worked out again. The app's own back tests read the same
   adjusted prices and are not changed here.

   Amended again 2026-12-17 (after the Nasdaq-100 pass): a break counts only when the feed's
   multiple is within 3% of a whole number of 2 or more (POM 2026-10-20 moved ×3.3, a merger, not
   a split-style adjustment). `listings_match` fails only on fourfold moves nobody has reviewed;
   reviewed real moves (`LAB_REVIEWED_MOVES`: FRC 2023, OKE, NCLH, APA and NBL in March 2020) are
   named but pass, and the check looks at both lake groups. Vetting rule 3: a former member's
   trading may end up to 60 sessions before its recorded exit (the listing was delisted and the
   index file's exit is late: WBD stopped 2026-10-05, the Nasdaq-100 file drops it 2026-12-16);
   the sessions after its last bar stay unpriced and count in the O315 bound. `survivorship`
   reports each lake group (S&P 500 and Nasdaq-100).

6. **Engine corrections after the first trial on real data (2026-12-17).** A dry run of run 1's
   labels on the Mac (41,086 trials, 8 min 47 s, 4 GB) showed the bar could not be passed: the
   Sharpe spread across tries was 1,583, inflated by rules that fired on a handful of days, and
   rules of market columns alone (SPY, QQQ context: every stock on a day, excess zero by
   construction) topped the ranking. Now:
   - a rule is ranked, kept in the beam and counted in the Sharpe spread only with at least one
     stock-level condition, 200 training events and 60 training days with events;
   - every candidate is scored in every test year, each year with thresholds from that fold's
     own training rows. Years from the first fold that chose it on are out of sample and carry
     the events, t, deflated Sharpe, control comparison and bias bound; all years count for
     "positive in 6 of 8" (O322), shown with the years before it was chosen marked. The lockbox
     stays the only untouched test.
   - The model screen leaves out a feature with no value in the fit rows (the 2017 fold is fitted
     on 2016 alone, before 200/252-session look-backs exist).

7. **Significance on every session, allowing for overlap (Yong's choice, 2026-12-17).** Dry
   run 2 showed 10-session holds counted as independent (control p95 t 5.03 where about 1.6
   was expected) and few-day rules almost passing. Now a rule is measured as one equal-weight
   basket a day over every session of the period, 0 on days without a signal; t-scores use
   Newey-West with a lag of one holding period less a day, and the deflated Sharpe uses the
   series' effective length. Out of sample a candidate also needs 60 days with events in 10
   separate holding periods (blocks of one holding period with a signal), and "positive in 6
   of 8" counts out-of-sample years only, so a rule must be chosen by the 2019 fold at the
   latest to pass. The holding period comes from the objective (`win.sessions`).

8. **Principles for the bar (Yong, 2026-12-17, after the P1e acceptance run).** Settled on
   principle, not to let a rule through; none changed run 3's verdict (nothing held up).
   - _Correction count._ The deflated Sharpe of a candidate's out-of-sample record is corrected
     for the candidates actually tested out of sample: their number (raw) and the participation
     ratio of their out-of-sample daily series on a common grid of sessions (effective), with the
     spread of their out-of-sample Sharpes (candidates with ≥ 60 signal days). The full training
     trial count still governs the in-sample ranking and is reported; the control prices the
     selection effect of the big search.
   - _Steadiness._ "Positive in 6 of 8" is replaced by positive in at least 75% of a candidate's
     out-of-sample years (rounded up), with at least 3 out-of-sample years; fewer years is "too
     few". The events, days and holding-period minimums stay separate gates.
   - _Control bar._ Four block-shuffled control runs (different shuffles, each with the search's
     own per-fold budget so its best rules are as selected as the search's) are pooled, and the
     bar is the 95th percentile of all their candidates' t. Each run's own 95th percentile is
     reported. The search's budget is unchanged (O321: half of 50,000); total combinations scored
     rise to about 2.5 times the cap and run time to about 25 minutes on the MacBook.

9. **Stability check, provisional (N876, 2026-12-26).** Run 8 repeated with every input changed by
   at most one part in a million gave other lists of rules each time, so holding up once is not
   enough. When the normal run has rules that hold up, the whole run is repeated five times, each
   on inputs multiplied by their own random factor within one part in a million. A rule stays
   "Holds up" when in at least 4 of the 5 reruns a rule that shares at least half of its trades
   holds up too: the share is counted against the larger of the two rules, over every candidate
   tested (about 40), not only the 20 shown. Otherwise its verdict is "Not stable". A run in which
   nothing holds up is not repeated. The same rule word for word is not asked for, because no
   planted rule, however strong, would have passed that.
   - The numbers are **provisional** and the run's page says so: they were chosen on two planted
     rules, on the same runs they were judged on (accepted as provisional 2026-12-26). 25 copies
     with shuffled outcomes had no rule that held up in the normal run, so the check itself has
     not met a false alarm yet.
   - The reruns work side by side on the ML host, each in its own process on a copy of the normal
     run's dataset. `python -m lab.stability --run-id <id> --change 0` repeats a stored run and its
     reruns with no change and says whether all are equal, down to each trial.

## Consequences

A run is CPU-heavy on the host but off the trading path. P1 results stay untrusted under O315
until former-member prices are in the lake or the bound passes; the O315 bound now covers only the
former members whose tickers fail the check.
