# ADR 0210: ML feature store v1 inside Pattern Lab

- **Status:** accepted (built in steps)
- **Date:** 2026-12-17
- **Design refs:** N756 (Nasdaq-100 history), N757 (sectors), N759 (features and Parquet), N760 (labels). Spec: [docs/ml/ml_features_spec_v1.md](../ml/ml_features_spec_v1.md)
  (Yong, 2026-12-17). Builds on ADR 0205 (Pattern Lab P0) and ADR 0209 (its data checks).

## Context

The spec asks for a daily point-in-time feature table (families 1–6, cross-sectional ranks, four
interactions), a labels table, Parquet storage with a feature_version manifest, a daily job and
CI tests, for the S&P 500 and the Nasdaq-100 from 2010. It proposed a separate Railway service.
Pattern Lab already keeps a vetted bar store, point-in-time S&P 500 membership with former
members, factor and rank tables and live data checks on the ML host (Yong's Mac).

## Decision

1. **Location.** The store lives in Pattern Lab on the ML host, not in a Railway service (Yong,
   2026-12-17). Railway receives only status rows and, later, model scores. Raw vendor prices
   never leave the host.
2. **Choices Yong accepted (2026-12-17):** one shared holdout from 2025-01-02, the same as the
   Pattern Lab lockbox; the §8 interactions are kept and every model result is also reported
   without them; sectors are today's GICS sector with a hand-made remap of the 2018 and 2023 GICS
   changes, marked approximate; the store starts 2016-01-04 (the first day of the SIP history);
   2010–2015 only if a vendor is bought.
3. **Nasdaq-100 history (N756).** Imported from jmccarrell/n100tickers (MIT licence; yearly files
   2003-01-01 to 2026-11-17, tickers as traded at the time) by
   `pnpm --filter @tm/domain groups:ndx-history --dir <folder> --through <day>` into
   `packages/domain/src/market/groups/ndx-history.ts`. Its members on its last day equal the
   app's published list (101 names). The worker stores it in `group_membership_period` as group
   `ndx` beside `sp500` (migration 0178 widens the group check). The app's own Nasdaq-100 back
   tests read it as of each day too since 2026-12-18 (N765, ADR 0112 amended).

4. **Lake universe (step 1b).** Pattern Lab's lake covers both groups (`LAB_LAKE_GROUPS` =
   `sp500`, `ndx`): former Nasdaq-100 members go through the same former-member and listing
   checks, and the eleven Select Sector SPDR ETFs are priced by ticker as context symbols
   (`lab.context_symbol`, no index membership). Pattern Lab discovery runs still read the S&P 500.
5. **Sectors (N757, step 1c).** `packages/domain/src/lab/ml-sectors.ts`: today's members take
   the sector of the app's S&P 500 list (following ticker renames); 277 names that left either
   index since 2016, or sit in the Nasdaq-100 only, take a hand-made list (`ML_SECTOR_HAND`,
   Yong chose a hand-made, reviewable list, 2026-12-17), with judgement calls marked for review.
   `mlSectorOn(symbol, day)` undoes two GICS changes before their dates: before 2018-09-24 the
   internet and gaming names that formed Communication Services read Information Technology and
   the media names Consumer Discretionary (telecom reads Communication Services throughout);
   before 2023-03-17 payments and payroll names read Information Technology and Dollar General,
   Dollar Tree and Target read Consumer Discretionary. Approximate: smaller single-company
   reclassifications are not undone.

6. **Features and Parquet (N759, step 2).** The companion works out `ml_v1`
   (`packages/domain/src/lab/ml-v1.ts`: the 35 per-stock columns of spec §1–§4 plus four
   helpers) for every instrument in the lake, stocks, sector ETFs, SPY, QQQ and VIX alike, and
   keeps them at full precision in `lab.ml_feature` (order in `lab.ml_column`; symbols, roles and
   sector eras in `lab.ml_instrument`). Columns marked "= engine" reuse the library's code or the
   app's formula and are held to the app's metrics at 1e-9 (`packages/backtest`
   `lab-ml-parity.test.ts`); `mom_days_since_high_252` reads the lake's dividend-adjusted highs,
   where the app reads split-adjusted ones, so on real data it can differ by a day or two around a
   dividend. Once every instrument has caught up, the lab job runs `python -m lab.features`
   (apps/ml-trainer/lab/features.py, pyarrow): one row per (day, stock, universe) for members with
   a bar that day, relative strength against SPY and the sector's ETF on that day's sector,
   market regime (breadth over the row's universe), the four interactions, `__rank` over the
   universe and `__srank` within the sector where it has 10 or more members that day (percentile,
   ties averaged, NaN kept). Files go to the companion's data folder, `lab/ml/ml_v1/year=YYYY/
data.parquet`, with `manifest.json` (columns, rows, first and last day and SHA-256 per year).
   A finished year is never written again; the current year is written again with each new day.
   Each build's status line (rows per day, NaN share per column on the last day, seconds) is kept
   in `lab.ml_export`. The companion's Python environment installs the trainer's requirements
   again whenever they change.

7. **Labels (N760, step 3).** `computeMlLabels` (`packages/domain/src/lab/ml-labels.ts`) per stock
   and day t, entry at the open of t+1 on the stock's own next bars: `y_fwd_ret_5`,
   `y_fwd_ret_10`, `y_hit_up3_dn3_10` (+3% high before −3% low over t+1..t+10; a day touching
   both counts as −3% first; neither is unknown), each with its end day (`label_end_5`,
   `label_end_10`). The companion stores a row in `lab.ml_label` once bar t+10 exists, so rows
   never change and the labels end ten sessions before the features. The Parquet job writes them
   to their own files, `lab/ml/ml_v1/labels/year=YYYY/data.parquet`, one row per (day, stock,
   universe), adding `y_fwd_ret_5_xs` against that universe's median that day; the manifest's
   `labels` section lists them. Labels are never joined into the feature files.
   **Long gaps (owner, 2026-12-21).** Labels look forward by bar position. For 18 companies that left
   an index and whose ticker was later reused, that labelled the last 10 days in the index with
   another company's prices. A label is now empty (null) when its window crosses more than 20
   sessions without a bar (`packages/domain/src/lab/gaps.ts`); the row and its end days stay. Study
   runs' labels (`lab.label`, ADR 0205) follow the same rule for runs made from then on: a trade that
   would exit after such a gap has no label. Stored labels change only when
   `python -m lab.label_gaps --out <lab/ml> --apply --record <folder>` is run: it empties exactly those labels in
   `lab.ml_label` and the Parquet label files, works out `y_fwd_ret_5_xs` again on the days
   concerned, and notes it per year in the manifest (`long_gaps_emptied`). `--apply` needs
   `--record <new folder>`, where it first writes every label it will empty with its old value, the
   old relative returns it will change, and each file's sha256; cloud-synced folders are refused, and
   nothing changes when the list and the count differ. Without `--apply` it only counts. Stored study runs are counted, never changed. No model is fitted again for this; the
   monthly refits read the corrected labels from the next one on, so a refit from before cannot be
   reproduced to the last digit from the corrected files.

8. **Tests and late feeds (N761, step 4).** The §12 tests run in CI: no look-ahead on 50 random
   (stock, day) pairs and engine parity (`packages/backtest/src/lab-ml-parity.test.ts`);
   survivorship on the real history (CELG present to 2019-11-20, gone after) and on a removed
   member in the Parquet job (`membership.test.ts`, `test_lab_features.py`); rank sanity
   (`rank_sanity`: every `__rank`/`__srank` in [0, 1] and its daily median within 0.05 of 0.5,
   tie-heavy columns bounds only), which the job also runs on its newest day and reports as
   `rank_failures`; label timing (`ml-labels.test.ts`). The VIX feed lands a day after the stocks,
   so a context symbol (SPY, QQQ, VIX, sector ETFs) missing on a day takes its value from the
   session before, never older (spec §0.4's one-day fill); such days are listed as `provisional`
   in the manifest, and a finished year holding one is written again while it is 10 sessions or
   fewer behind the newest day, so the real value replaces the carried one. S&P 500 changes after
   the imported file's last day (2026-08-18) are kept by hand in `SP500_CHANGES_AFTER_IMPORT`
   (`packages/domain/src/market/membership.ts`) from S&P Dow Jones Indices' announcements, through
   the 2026-12-21 rebalance, with PSKY renamed SKYD on 2026-10-06; the stored periods follow on the
   worker's next sync. Before this, WBD, KVUE, AES, TECH and five others stayed members after they
   left. The app's S&P 500 back tests read the same periods.

9. **Daily job, status row and alert (N762, step 5).** The daily job is the lab job on the ML host
   (every 10 minutes; the Parquet build runs once a new day's features are complete, after the
   close), not a Railway service: Railway gets the status only. The host's status push carries
   `mlStore` (`LabMlStore`): the build's time, last day, rows on that day and the session before,
   the drop in percent, run time, NaN share per column on the last day, labels' last day, carried
   days and rank failures, or the failed build's error. A check `ml_store` fails when the build
   failed, the rows dropped more than 5% (`ML_ROW_DROP_ALERT_PCT`) or a rank column is off. The
   worker judges the admin's system rule "ML feature store rows dropped" (`ml_rows_drop`, reading
   `ml_rows_drop_pct`, source `lab_status`, more than 5%) on each status push, so the drop opens an
   incident and sends a `lab_alert` notification once (Core migration 0179 adds the kind); the rule
   can be edited in Settings like any other. Pattern Lab's Data section shows the store's line, and
   Advanced the build's numbers and the columns most often missing. The backfill from 2016-01-04
   (step 5's first half) ran on the Mac with steps 2–3: 1,662,428 feature rows and 1,655,446 label
   rows through 2026-12-17. A membership change (a new import, a hand-kept change, a re-judged
   listing) ranks every Pattern Lab day again (its fingerprint joins `lab.rank_state`) and builds
   the files again (`lab.ml_export.members`). Amended 2026-12-18: each year's manifest entry keeps
   a fingerprint of the membership periods touching that year (`members`), and a finished year
   (features and labels) is written again when it changes, with `rewritten` recording the day and
   the rows before; the columns and formulas are unchanged, so `feature_version` stays `ml_v1`
   (a formula change still needs a new version). Manifests from before carry no fingerprint, so
   every year is written once more to record it (unchanged years come out identical).
10. **Early-2016 S&P 500 gap (2026-12-18).** On 2016-01-04 the file has 504 S&P 500 periods; 495
    were linked to a listing and 490 priced. Found and fixed:
    - Members the file names by a later ticker whose earlier years the feed keeps under another
      ticker, or whose ticker the app links to another company, are read by ticker stretch by
      stretch (`LAB_PRICE_SOURCES` in `lab-former.ts`, mirrored to `lab.price_source`, vetted like
      former members): AABA (YHOO to 2017-06-16), ANDV (TSO to 2017-07-31), BHGE (BHI to
      2017-07-03, then BKR; the $17.50 special dividend adjusts the earlier prices), UAA (UA to
      2016-04-07; the class C share dividend reads flat that day), WYND (TNL), CBS and LB (own
      tickers; the app links CBS to another company, and BBWI's bars start in 2021). Adjusted
      prices are joined so the later ticker's adjustments carry back.
    - IR: the file's one IR period from 2010-11-17 is two companies. Ingersoll-Rand plc became
      Trane Technologies (TT) on 2020-03-02 and Gardner Denver took the IR ticker and joined the
      index on 2020-03-03 (S&P DJI, 2020-02-27). `SP500_HISTORY_SPLITS` cuts the period on
      2020-03-03 and the rename IR→TT links the part before to TT. Until now Gardner Denver stood
      in for Trane 2017-05-12..2020-03-02 and Trane was missing 2016–2020. This also corrects the
      app's own S&P 500 back tests, which read the same periods.
    - Known gap, not fixable from the feed: APTV/DLPH before 2017-11-17, FTI before 2017-01-17,
      ARNC (the old Alcoa) before 2016-11-01, STI, SNDK (left 2016-05-12) and TE (left 2016-07-01).
      They count in the O315 bound. With the fixes 2016-01-04 should have 498 priced members.
    - Check `sp500_changes_current` fails once the next quarterly rebalance (the Monday after the
      third Friday of March, June, September and December) after `SP500_CHANGES_CHECKED` and the
      last listed change has taken effect, so the hand-kept list is not forgotten.

11. **Corrected bars make a new revision of a row (N856, 2026-12-25).** Since 2026-12-17 the daily
    job makes each day's rows from the read soon after the close, which can hold part of the day's
    volume, and nothing went back to them. On the ML host the volume columns of Dec 17 to 23
    differed from their bars for most stocks (found by the PR 808 comparison). Now a read that
    changes a held bar marks the first changed day in `lab.bar_state.ml_from`, for every instrument
    when SPY's close changed; that day and later ones are worked out again, and where a value
    changed the row becomes `revision` + 1 and the row before goes to `lab.ml_feature_prior`, with
    the reason and the time. `lab.ml_feature` holds the newest revision only, so every reader gets
    the corrected values without a change. The columns and formulas are the same, so
    `feature_version` stays `ml_v1`. A replaced row builds the Parquet files again, a finished
    year's too (`revised` and `rewritten` in the manifest). A dividend's re-basing still changes no
    row, apart from the last days whose volume as traded the fresh download changes; a split still
    drops and rebuilds the history. Labels are not touched.
    Days made before this version are corrected once by hand: `tm-companion ml-features check`
    compares the four volume columns (`liq_rel_vol_20`, `liq_dollar_vol_20`, `liq_updown_vol_20`,
    `liq_amihud_20`) from 2026-12-17 with the bars held now and only reads; `ml-features correct`
    replaces those four values the same way, every other value staying as it was.

Backup (2026-12-18, Yong): after each build that wrote something, the companion copies
`lab/ml/ml_v1` to a folder Yong chooses (`tm-companion ml-backup <folder>` or `TM_ML_BACKUP_DIR`),
as `ml_v1` with the copy before kept as `ml_v1.prev` (copied to `ml_v1.new` first, then swapped).
A missing folder (a drive not plugged in) skips with a note; cloud-synced folders (iCloud,
Google Drive, Dropbox, OneDrive, Box) are refused, and the Research Store is not used: the files
stay on Yong's own disks.

## Consequences

- Removed Nasdaq-100 names without an app listing go through Pattern Lab's former-member and
  listing checks like S&P 500 names.
- The hand-kept S&P 500 changes need a look at each quarterly rebalance until a newer import
  replaces them; a change that does not fit the periods fails the domain tests.
