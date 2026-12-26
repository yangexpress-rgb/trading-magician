# Volume-profile levels on single stocks: stage 0

A separate validation study, never a Discover run; nothing enters the library (spec v1.3 = spec v1 +
amendments v1.1 + second amendments v1.2, Drive `1ev4qECmM1cwd-RVf9QY-Umtb_mtOo2Vm`,
`1Ut0uGlPl-XRbYw_EfRq0ibuJoThpw63J` and `1epZSzG-pEhg_KzUBnNpY3sAwfMy031Kp`), and v1.3's third
amendments (`1QuQByTAn12xS-yFkn7ZUiAQ5gKdlDVvd`): VWAP's only control is the running TWAP of
typical price from 09:30 (K1, G applies, K2); the TWAP control is accepted on counts (K3) or VWAP
leaves the family and BH runs over 32 (K4), recorded before the freeze; step 1 samples 2,000
name-days (L1); the report shows each arm's approach rate and behaviour shares (M1). K2 revised (`1ujTPJD6EsrtR9JCbBZkaIgYbMYs9wBkn`): rule G for TWAP looks at the eight fixed levels
only (K2a); a name-day is a VWAP test day only when TWAP and VWAP are at least 0.5u apart at 09:45,
otherwise both rows are kept as `real_paired_out` / `twap_paired_out`, counted by year and left out
of every test (K2b); K3 reads test days only, and the report gives VWAP-eligible name-days, test
days, and name-days with fewer than 12 bars from 09:30 to 09:45 (K2c). K2a final (owner, 2026-12-22): rule G is not
applied to the TWAP control at all; K3 gains a fifth condition, the shares of real VWAP and TWAP rows
(on test days) within 0.5u of any fixed level at 09:45 within 5 points; if K3 fails, K4 applies with
no further redesign. The definitions are closed after this refreeze: anything found before the first
test goes into the report's Limitations section (first: short openings, by symbol, price and dollar
volume), not into the rules.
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
refuses to run. Any change is a new version and a new trial (B3). Bands are v1.2's (F): approach
from 2.0u, band 0.25u, beyond 0.25u, rejection back 1.0u, acceptance 5 consecutive closes beyond
0.25u, eligible 0.5u outside the opening range, VWAP eligible at 2.0u, every placebo at least 0.5u
from every real level (a mirror or random placebo that can't be placed is skipped and counted, G),
VWAP random placebo at least 2.0u from the 09:45 price. The report also gives a sha256 of lab/vp's
code and its git commit; at the first test the freeze records both (J).

Readings accepted at review (v1.2 replaces their numbers):

1. An approach needs a 1-minute close at least 2.0u from the level at or after 09:45, then a later
   bar (starting before 11:30) whose range reaches the level ± 0.25u. The side is the side of that
   last far close.
2. u: 5-minute buckets run from the first to the last bucket with a bar; a gap inside carries the
   last close.
3. The test statistic is in units of u (outcome / u); the economic bar is the mean real-level
   outcome as a fraction minus 2 × 5 bps (2 bps shown beside), above zero with the lower end of its
   date-clustered 95% interval above zero (H1). Pass = BH at q 0.05 over 36 tests, difference above
   zero, economic bar, and difference and net mean both above zero in 3 of 4 years.
4. Rejections are traded with the bounce (sign = side), acceptances with the break (sign = -side).
5. Guards (with the local store): the 09:30 open more than 30% from the day's raw daily open is
   another company; a change of more than 2% in the close_raw / close factor between the prior and
   current session (split, special dividend) skips the name-day. Skipped and unpriced member-days
   are counted by reason and year (C5).
6. Step 4 (I1) plants a step of +k·u × prior close in the rejection's direction on every bar after
   the entry bar of each real VAL rejection, over all name-days. Recovery: with k = 0.3 the
   VAL-rejection difference on the planted copy minus the same on unplanted data must be 0.3u ±
   0.02u at both horizons; only that increment is printed. Flags: with k = 2.0 both VAL-rejection
   cells must pass every bar.
7. Step 5 (I2) counts seeds with any BH-significant test with a positive difference; at most 3 of 20. Step 2 (I3) uses the owner's names if given, else the 30 largest members at 2019-12-31 by
   filed shares × raw close plus AMD, ORCL, ACN.
8. Step 5's control takes each name-day's levels (and VWAP path) from a different session of the
   same name drawn at random, scaled by the ratio of the prior closes; u stays the day's own.

## Verification on the Mac (after the fetch)

    cd apps/ml-trainer
    DATABASE_URL=<companion store> python -m lab.vp verify --dir <minute folder> --out <report folder>
    DATABASE_URL=<companion store> python -m lab.vp precheck --dir <minute folder> [--names <owner's list>] --out <report folder>

`verify` writes `verification.json` and `verification.md`: member-days by reason and year, step 1
(200 sampled name-days, two profile builds within one bin), step 3 (noise after each judging minute;
noise in the current session's bars), step 4 (recovery increment and large-plant flags), step 5 (20
seeds; pass = at most 3 with any BH-significant positive difference) with seed 1's 36 tests at
shuffled levels. Estimated run time: about 15 minutes for
pass 1 and 30 to 40 minutes for pass 2 on 7 workers.

There is no command that reports outcomes at real levels. The first test is built after this
stage's review.

## First test

`python -m lab.vp first-test --dir <minute folder> --out <report folder>` is the only command that
computes outcomes at real levels on unmodified data (2016–2019). It refuses to run unless the
definitions hash, the lab/vp code sha256 (no uncommitted changes), the family and the years match
`apps/ml-trainer/lab/vp/first_test_freeze.json`, committed before any real-level outcome is read.
The family is K4 (the stage 0 verification at `296b85f3` failed K3's fifth condition): BH over the
32 tests of the eight fixed level types; VWAP's four tests are reported descriptively.

## First test: result (2026-12-22)

**Outcome 1: no level type beats its placebos on 2016–2019.** Of the family's 32 tests, 0 are
BH-significant at q 0.05 and 0 pass. The reviewer recomputed all 36 tests and accepted the result; the
owner was informed on 2026-12-22. The volume-profile family is dropped at vp-levels 1.3: it is not redefined on this data, and 2020–2024 is not fetched
for it.

- **Run.** Once, 17:00:47 to 17:04:22 New York on 2026-12-22, from a clean checkout of `1fd32ab4`:
  1,006 sessions, 1,132,309 event rows with an outcome (real and placebo).
- **Nearest to a result.** The smallest p is 0.0636 (pm_high acceptance, 30 minutes, −0.102u, the
  wrong sign). The largest positive difference in standard errors is VAL rejection at 30 minutes,
  +0.0503u with a standard error of 0.0326 (z 1.54).
- **Costs.** In all 36 tests, VWAP's four descriptive ones included, the real mean after 5 bps a side
  is below zero, in each of the four years.
- **Shuffled levels (seed 1).** 0 of 32 pass, and the smallest p is 0.061: the real run looks like the
  shuffled one.
- **Check.** The reviewer recomputed all 36 tests from the event rows. Counts are exact; differences,
  standard errors and p agree to 1e-10, net means and lower bounds to 1e-4 basis points, and no flag
  differs.

| file                                                                                                | sha256                                                             |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `first_test.md` ([Drive](https://drive.google.com/file/d/1VoN75oV6FQ1zhQ3geisp4Wp2YaZDYGTM/view))   | `1c5bb9b1210a9a8c2cbafa853685b4bb293e685f96515cd338b969964b6bc70d` |
| `first_test.json` ([Drive](https://drive.google.com/file/d/1YFL0CONkmC6R7ULb1Vr2L4h2JrzafRGK/view)) | `bd7fb372fe14571c295359edd35b610fe5f1b5e4c9c9ba8b99381d08cd9af0b6` |
| `events.parquet` (Mac only)                                                                         | `9e8f03a470ac693e33295f0cbc9b6b29e1feb364270d9007b35bcc85e8b93749` |
| `sums.npy` (Mac only)                                                                               | `4cb17b5187fb8bbadfdb3f3339b3a12d153b789fc795b5c6fec96104c8394f0c` |
| `sums_days.json` (Mac only)                                                                         | `6e28e4c1a715142f29039cfbdd635e2fea33502f5af5b921e96312931d0082e6` |

Definitions `296b85f3356000e7baf439c988e97c537b66a2aefbf1e7ca6171d41aa7791416`; lab/vp code
`2f58115388ce393d2ce30af3deacc86bbb9c2b8db2e82dab13f57042d4575211`. The minute bars
(`~/TM-minute-bars`) and the event rows (`~/Downloads/ml_store/vp-first-test/`) stay on the Mac as
they are.

Limitations:

1. **Short openings.** About 8% of judged name-days have fewer than 12 bars from 09:30 to 09:45; TWAP
   and VWAP use the bars that exist (accepted as a limitation at review, 2026-12-22).
2. **Stage 0 used 36 tests.** Its steps 4 and 5 ran with the 36-test family, because K4 was decided in
   the same verification run. BH over 36 is slightly stricter than over 32, and no seed came near the
   allowed 3.
3. **DD before 2017-09-01 is Dow Chemical (found 2026-12-26).** The feed gave Dow Chemical's bars for
   the ticker DD, so the minute files hold them under DD from 2016-01-04 to 2017-08-31, and old
   DuPont is not in the study for that stretch. Every DD row before 2017-09-01 is Dow's. The effect on
   the 32 tests is not measured, and is not to be unless the study is reopened (reviewer, 2026-12-26).
   The result and its files stay as published.
