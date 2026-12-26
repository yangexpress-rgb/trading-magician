# ADR 0222: Each index outlook row is released once, before the period it describes

- **Status:** accepted
- **Date:** 2026-12-23
- **Design refs:** N811; design doc §16.9; reading 62 of `docs/ml/ml_index_outlook_spec_v1.md`.
  Builds on ADR 0215 (snapshots stamped by the server) and changes where the card's numbers come
  from. Migration 0193.

## Context

The card showed every row twice: an evening number from the 21:30 run, replaced at 09:10 for the
session and the whole day. The overnight row only ever had the evening number, which came out five
and a half hours after the overnight move had begun. The owner decided on 2026-12-23 that each row
is released once, before the period it describes.

The overnight move starts at the prior close, so its number has to be made before that close,
when neither the close nor the day's VIX close exists.

## Decision

1. **One run releases each row.** Overnight comes from a new `preclose` run, due in the app by
   15:55 New York in the session before (12:55 on a half day). The session and the whole day come
   from the 09:10 pre-open run. The map is `OUTLOOK_RELEASED_BY`; no other run stands in.
2. **The pre-close number is a simple benchmark with a fit of its own.** Per index, the long-run
   average or a regression on the VIX close of the session before, chosen once on 2018 to 2021 and
   fitted once on 2016 to 2024. The run reads that one file by its hash and fetches nothing.
3. **The period's start is the deadline.** The number counts when the server has it before the prior
   close, marked late after 15:55. After the close the row says "missed".
4. **A missed row stays missed.** The card never fills it from the evening run or an older number.
5. **The evening run goes on for the record**, with its schedule and its reads unchanged. Stopping
   it is a separate decision of the owner's, after the 09:10 run has been compared with and without
   one evening's reads.
6. **How it went tells the two regimes apart.** Sessions before the first pre-close number keep what
   they showed, with "evening run" on it. No stored snapshot, outcome or score changes.

## Consequences

- The overnight number knows less than the evening one did: no close, no after-hours trading, no
  evening company news. The card says so.
- The app must be deployed before the ML host is updated: an older server refuses the new kind.
  Between the two, the overnight cell says that there is no 3:55 PM run yet.
- A new fit is a new decision: the fit command refuses to write beside an existing file.
- The ML host has a fourth time a day to be awake and online for, and is watched around it (N810).

## Amendment 2026-12-24 (N832)

The owner stopped the evening run (decision 5) from 2026-12-28, after the 09:10 run came out the same
with and without one evening's reads. The ML host still fetches the publishers' SPX, NDX, VIX and SKEW
files at night and early in the morning, without a snapshot. The 09:10 run waits until 09:20 for a late
official close and then goes out without it, naming what it left out (reading 64). Three runs a day
remain, and stored evening snapshots stay.

## Amendment 2026-12-26 (N891)

The owner adopted the outlook's fit on corrected members. It is a version beside the stored one, with
its own names for the table, the models, the fit before the close and the month's baselines, and one
small file says which of the two the live runs read (reading 68). We chose this over replacing the
stored files because past rows name the files they came from, and because going back is then one
command. A version that is not whole gives no number instead of falling back, so no row can be made
from other inputs than its record says.
