# ADR 0205: Pattern Lab P0 — data lake, feature library and artifacts on the ML host

- **Status:** accepted (P0; O314–O318 and the §11 items decided by Yong 2026-12-17, see design doc §16.9)
- **Date:** 2026-12-17
- **Design refs:** N739–N741, O314–O318. Yong's Pattern Lab requirements v0.1 (Drive, 2026-12-17),
  P0 items D1–D2, F1–F4 and A1–A4. Builds on ADR 0115 (Core and Research Stores), ADR 0116–0121
  (Local Companion, pushes, fetches), ADR 0112 (point-in-time S&P 500 membership) and ADR 0170
  (environment boundary).

## Context

Pattern Lab is discovery learning: the engine searches bar-level feature and parameter
combinations itself and the only human input is the objective. ML and its data live on the local
host (the MacBook now, a Mac Studio later); trading stays on Railway and never depends on the host
being awake. P0 lays the ground: a point-in-time data lake on the host with checks, a first
feature library, and the outbound artifact path with offline behaviour, shown truthfully in a new
Pattern Lab section.

The Local Companion (ADR 0116) already runs on the Mac, pairs with a `research_sync` token, says
hello every 15 minutes, mirrors instruments and the point-in-time membership, asks the cloud for
bars through the admin's feeds and pushes results outbound only. Building Pattern Lab's host on it
reuses all of that instead of a second agent.

## Decision

1. **The ML host is the research producer's Local Companion** (O314). A new `lab` job (every 10
   minutes, producer only) runs the P0 pass: bars, features, ranks, checks, status. Moving the host
   to another computer is one setting: the Core singleton `lab_host` names the pairing whose
   pushes count. The first pairing to push claims it; an admin moves it in Pattern Lab › Advanced
   (`lab_choose_host`, which accepts only the producer's live `research_sync` pairing). Pushes
   from any other computer are refused with a plain reason (A3).
2. **Data lake (N741, D1–D2).** Schema `lab` in the companion's own Postgres: `lab.bar` (daily
   bars, split-and-dividend adjusted plus raw close and volume, from 2016-01-04, the first SIP
   day), `lab.bar_state`, `lab.feature`, `lab.feature_rank`, `lab.market`, `lab.column_manifest`,
   `lab.check_run`. The universe is every point-in-time S&P 500 member since 2016-01-04 whose
   listing the app can match, plus SPY, QQQ and the VIX (O315). Bars come through the cloud's
   `bars` fetch in batches of 25; updates re-read the last 10 days and compare the stored adjusted
   closes: if the provider re-based the history (a dividend or split), that instrument is
   downloaded again in full. Bars stop at the last session whose close has passed. Before
   the old history is replaced, `lab.bar_rebase` keeps every overlap day's stored and fetched
   closes, adjusted and as traded, with their ratio, so a trigger can be explained later (owner,
   2026-12-21). It is only added to and stays on the host (vendor prices); the log line gives the
   symbol, the days and the ratios.
   _Amended 2026-12-25 (N839):_ a history downloaded again after a dividend has its library
   features worked out again, and every day is ranked again. The first design kept them because a
   dividend scales every earlier price by one factor, but the feed rounds the scaled prices to the
   cent, so ratios between days moved by about 1e-4 and the no look-ahead check, whose tolerance is
   1e-5 and stays so, found stored rows that no longer matched (172 of 3,000 sampled on the ML
   host, 2026-12-24; none held future data). The old rows stay readable, marked in
   `lab.bar_state.features_stale`, until one transaction replaces them; ranks and market context are
   replaced in one transaction too. The `ml_v1` store (ADR 0210) keeps its rows on a dividend.
   Rows made stale before this version are not repaired by it: each is replaced at that stock's
   next dividend, and a stock that pays none any more would stay stale.
   _Amended 2026-12-25 (N840):_ so the version is installed together with a one-time repair.
   `tm-companion lab-features repair` compares every stored row with its bars at the check's 1e-5 and
   marks the stocks that differ; the next lab passes replace their features and rank every day again.
   It runs only when someone types it. `lab-features check` does the same comparison and only reads.
   _Amended 2026-12-25 (N854):_ an ordinary evening's read also corrects the last days' bars. A bar
   read soon after the close can hold part of the day's volume, and VIX can post after its day was
   ranked, so that day's market row held the close before. On the ML host 619 of the 666 stocks the
   check named differed only on such days, from 2026-12-16. The first corrected day is now kept in
   `lab.bar_state.features_from`; that day and every later one are worked out again, and ranks and
   market context from the same day (`lab.rank_state.redo_from`). The newest day stays provisional
   until the next evening. `ml_v1` rows are replaced for such days too, and the rows before kept,
   since N856 (ADR 0210, item 11).
   _Amended 2026-12-25 (N857):_ the newest day no longer stays provisional overnight (owner,
   2026-12-25). After-hours trades count in a daily bar's volume and Alpaca's extended session ends
   at 20:00 New York, so the first read soon after the close, which the outlook's 16:31 outcome
   needs, holds part of the day. From 20:15 the first pass asks for every instrument's last ten days
   again (`lab.bar_state.settled_for` keeps that it was done), and what it corrects is worked out
   again as above, the Parquet files and the daily summary with it. It never starts inside the
   outlook's windows, whose runs read these bars. A computer that was off at 20:15 does it on its
   first pass after, before the next close; otherwise the next evening's read brings the day in.
   Alpaca publishes no time at which a daily bar is final, and its staff write of corrections around
   3:00 for some days, so later reads can still change a bar. Each held bar a read changes is kept
   in `lab.bar_correction`, before and after, with whether it had been read as final: that measures
   whether 20:15 is late enough. `tm-companion lab-corrections` prints it, per day (N860). `ml_v1` label rows never change, so a row that would end on the
   newest day waits for its second read.
3. **Checks (D2).** Each pass records seven checks the page shows: no rows after the last closed
   session, bar sanity (NYSE sessions only, in order, low > 0, low ≤ open and close ≤ high,
   volume ≥ 0), no look-ahead (features recomputed from bars cut at sampled days equal the stored
   ones), app parity (sampled feature
   values equal the app's registry measure through `MarketView`/`computeMetric`), members as of
   each day (ranks only over that day's members), survivorship (former members are in the
   lake; unpriced symbols are listed, not hidden), and ranks reach the last session in the bars
   (added 2026-12-17: a current member whose feed has nothing for the last session, such as a
   halted listing the membership file still names, is left out of the days it has no bar instead
   of holding back the universe, and the check names it).
4. **Feature library v1 (N739, F1–F4).** `packages/domain/src/lab/library.ts`: per-stock
   families (returns, distance from and slope of moving averages, volatility, Parkinson range
   volatility, ATR %, day range, relative and dollar volume, RSI, gap, close location, range
   position, drawdown, price), cross-sectional ranks over each day's members, and market context
   (SPY, QQQ, VIX). Every column that the app's registry can express is defined as that measure,
   held equal to it by a parity test at 1e-9 (`packages/backtest/src/lab-parity.test.ts`), so a
   pattern found on it can become a strategy condition without translation (F4). Stored as
   `real[]` per symbol and day with a column manifest; history is computed once, then appended
   (and computed again when the bars are downloaded again, N839).
5. **Artifacts (N740, A1–A4).** The host pushes a `lab_status` artifact (zod `LabStatusPush`)
   through the companion inbox when its content changes and at least every 6 hours (O316). The
   worker applies it into the Research Store table `lab_artifact`: immutable (update trigger),
   cloud-only (never part of a data move back to the Mac). The Pattern Lab page reads only the
   latest artifact and the host's last hello, so it works with the host asleep: online, offline
   after 35 minutes without a hello ("showing the last results it sent"), or no host yet.
6. **The page (N740).** `/pattern-lab`, its own item in the navigation (and the phone's More):
   host line, data and feature lines in plain language, Discovery runs (empty in P0; the button is
   disabled with its reason), and a collapsed Advanced layer with the paired computers, the data
   lake's figures, each check's detail and the feature families with how many columns equal an
   app measure. Everyone signed in can view it; only admins move the host (O318).

## Consequences

- Trading code reads nothing new; the lab job is research work on the host only.
- Pattern Lab's artifacts sit in the Research Store, which ADR 0170 keeps out of production
  (O317, deferred past P1 by Yong: staging only until he decides explicitly).
- The universe inherits O208: former members whose listing the app can't match have no bars;
  the page names them instead of hiding the gap.
- Migrations: Core 0173 (`lab_host`, `lab_status` push kind, functions), Research 0007
  (`lab_artifact`). Companion 0.4.0.
