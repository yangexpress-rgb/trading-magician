# Volume-profile levels on single stocks: stage 0

A separate validation study, never a Discover run; nothing enters the library (spec v1.1 = spec v1 +
amendments, Drive `1ev4qECmM1cwd-RVf9QY-Umtb_mtOo2Vm` and `1Ut0uGlPl-XRbYw_EfRq0ibuJoThpw63J`).
This stage builds the data and checks the machinery (§9 steps 1 to 5). It reads 2016-2019 only and
prints no outcome statistic at real levels on unmodified data (E1). 2020 on is refused by every
reader and by the fetch.

## Data

`tm-companion lab-minute fetch --dir <folder>` stores SIP 1-minute bars, raw prices, 04:00-09:30
and the regular session, for every S&P 500 member of the day plus those joining within 21
sessions (for u), 2016-01-04 to 2019-12-31. One gzip CSV per session with a JSON manifest (sha256);
resumable; refuses cloud-synced folders (iCloud, CloudStorage, Google Drive, Dropbox, OneDrive,
Box) and any day from 2020-01-01. Reused tickers go through the pre-market store's `tickerOn`.

## Definitions

`apps/ml-trainer/lab/vp/definitions.py` holds every band and window; `frozen.json` holds its
sha256, committed before any outcome is read (B4). A test fails when the two differ, and the CLI
refuses to run. Any change is a new version and a new trial (B3).

Readings beyond the amendments' list (D), for review:

1. An approach needs a 1-minute close at least 0.5u from the level at or after 09:45, then a later
   bar (starting before 11:30) whose range reaches the level ± 0.1u. The side is the side of that
   last far close.
2. u: 5-minute buckets run from the first to the last bucket with a bar; a gap inside carries the
   last close.
3. The test statistic is in units of u (outcome / u); the economic bar is the mean real-level
   outcome as a fraction minus 2 × 5 bps (2 bps shown beside). Pass = BH at q 0.05 over 36 tests,
   difference above zero, economic bar, and difference and net mean both above zero in 3 of 4 years.
4. Rejections are traded with the bounce (sign = side), acceptances with the break (sign = -side).
5. Guards (with the local store): the 09:30 open more than 30% from the day's raw daily open is
   another company; a change of more than 2% in the close_raw / close factor between the prior and
   current session (split, special dividend) skips the name-day. Skipped and unpriced member-days
   are counted by reason and year (C5).
6. Step 4 plants a step of +0.3u × prior close in the rejection's direction on every bar after the
   entry bar of each real VAL rejection; only name-days with such a rejection are read, and only
   the VAL-rejection cells' pass flags are reported (the other cells hold real-level outcomes).
7. Step 5's control takes each name-day's levels (and VWAP path) from a different session of the
   same name drawn at random, scaled by the ratio of the prior closes; u stays the day's own.

## Verification on the Mac (after the fetch)

    cd apps/ml-trainer
    DATABASE_URL=<companion store> python -m lab.vp verify --dir <minute folder> --out <report folder>
    python -m lab.vp precheck --dir <minute folder> --names <the note's 30 names> --out <report folder>

`verify` writes `verification.json` and `verification.md`: member-days by reason and year, step 1
(200 sampled name-days, two profile builds within one bin), step 3 (noise after each judging minute;
noise in the current session's bars), step 4 flags, step 5 (20 seeds; pass = at most 3 with any
test passing) with seed 1's 36 tests at shuffled levels. Estimated run time: about 15 minutes for
pass 1 and 30 to 40 minutes for pass 2 on 7 workers.

There is no command that reports outcomes at real levels. The first test is built after this
stage's review.
