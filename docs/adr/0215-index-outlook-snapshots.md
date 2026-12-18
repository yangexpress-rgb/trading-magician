# ADR 0215: Daily index outlook: snapshots and outcomes stamped by the server; a replaceable call

- **Status:** accepted
- **Date:** 2026-12-18
- **Design refs:** N794. Spec `docs/ml/ml_index_outlook_spec_v1.md` §4, §6b, §9, §11 and readings
  11, 12, 24 and 26. Builds on ADR 0214 (the owner's call), ADR 0208 (commitments stamped by the
  server), ADR 0210 (raw data stays on the Mac) and ADR 0086 (`ml_prediction`).

## Context

Phase 1 of the index outlook runs every trading day before any model exists: the ML host freezes its
numbers for SPX and NDX at 16:30 the session before and at 09:10, and scores them after the close.
A number counts only if it was frozen in time, and reading 12 makes the server's clock the judge,
not the Mac's. Yong also changed the call (2026-12-18): he may replace it until 09:30, every entry
is kept, and the last one is scored.

The spec's first wording froze predictions "into `ml_prediction`". That table holds one score per
instrument for a model run of a registered model. Before Phase 2 the outlook has no model run, its
subject is an index level the app does not trade, and one snapshot carries several numbers per
series (the baselines side by side) with the setups that fired.

## Decision

1. **Two Core tables of their own** (migration 0186).
   - `index_outlook_snapshot`: one row per session and snapshot (`close`, `preopen`) with the
     numbers as sent (per index: probability by label and source, setups fired, VIX, implied
     pre-market move, whether the prior close was rebuilt), the ML host's own freeze time, and
     `received_at`.
   - `index_outlook_outcome`: one row per session and index with the close-to-close, overnight and
     session returns. Derived numbers only; no price leaves the Mac (ADR 0210).
2. **The server's arrival time decides.** `received_at` is the companion push row's own
   `received_at`, set by the server when the push came in; the worker copies it when it applies the
   push. `outlookSnapshotCounts` reads it: before the session's 09:30 New York open for the
   close-to-close and open-to-close series, before 04:00 for the overnight series, and the overnight
   series never from the pre-open snapshot.
3. **Kept as they arrived.** The first snapshot for a session and kind stands: a second is refused,
   and a trigger refuses every change and delete. A snapshot that arrives too late is still stored
   and shown, marked as not scored. An outcome is written once; a trigger lets one made from the
   rebuilt close be replaced once by the official close and nothing else.
4. **Two push kinds**, `index_outlook_snapshot` and `index_outlook_outcome`, from the research
   producer's companion like every other push. The `index_outlook_calls` answer now also lists
   every entry of each call, when each snapshot arrived and which outcomes the server holds, so the
   ML host's record can carry the server's times.
5. **The app scores what it holds** (`outlookScore`, `outlookResultLines`): each frozen number that
   arrived in time and the owner's call, against the outcome. This replaces ADR 0214's "the app
   never scores"; the ML host still keeps the full daily record with the feature vectors.
6. **The call is append-only, the last entry is scored.** `index_outlook_call` loses its
   one-per-session index. Each entry is a row with the server's time; the stamp trigger still
   refuses one at or after 09:30 and the guard still refuses changes and deletes. The call that
   stands is the last entry for a session and index, shown with "revised N times".
7. **The card** shows, for the session under way or the next one once the prior session has closed:
   the lead number per series with its source, "Opens higher" from the evening, the expected range
   from the prior VIX close, the implied pre-market move, setups fired as "not yet proven", arrival
   times, the owner's call, and the last finished session's result. A tier is shown for a model's
   number only; baselines are named as baselines.

## Consequences

- A snapshot sent twice (a retry after a fix) cannot replace the first. A wrong first snapshot stays
  wrong on the record; the fix shows from the next session.
- Until the official close arrives an outcome may rest on the rebuilt close and is marked so.
- A call can now be revised right up to the open, so its score is a score of the last read, not the
  first. Every earlier entry stays for anyone who wants to score those.
- `ml_prediction` is not used by the outlook. If a Phase 2 model is registered as an ML series, its
  numbers still travel in the snapshot; a registry row would only name it.

## Alternatives considered

- **`ml_prediction` with index instruments.** Needs a model run per day for baselines that are not
  models, cannot hold several sources per series, and would let strategy conditions read a number
  that is information only.
- **Trust the Mac's freeze time.** Reading 12 rules it out: a clock that is wrong, or a run that
  finishes at 09:31 and says 09:29, must not count.
- **Overwrite the call in place.** Loses the earlier entries and the proof of when each was made.
