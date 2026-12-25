# ADR 0208: Pattern Lab P1a: discovery runs, a committed lockbox and the run relay

- **Status:** accepted
- **Date:** 2026-12-17
- **Design refs:** N744, N745. Yong's go on the P1 plan (2026-12-17 04:43Z: O320 lockbox, O321
  search size, O322 "holds up" bar, O323 long only) and his §11 condition that the lockbox is
  committed on Railway with a time stamp before the first run. Builds on ADR 0205 (P0).

## Context

P1 lets an admin ask the ML host for a discovery run. The objective is the only human input, and
the lockbox (the sessions the search never sees) must be fixed on Railway, with a time the host
can't influence, before any run starts. The host dials out only (ADR 0205), so runs reach it
through the fetch queue and its progress comes back as pushes. Separately, about 113 former S&P
500 members have no listing the app can match (O315), and the cloud only fetches bars for
instruments it knows, so we couldn't tell whether Alpaca still holds their bars.

## Decision

1. **Objectives are committed once.** Core `lab_objective` (migration 0176) keeps the objective's
   definition, its search period and its lockbox. `committed_at` is stamped by the database at
   insert, and a trigger refuses any later change or delete (only the requester link may be
   cleared when a user is deleted). Lockboxes may not overlap the search period. Search
   2016-01-04..2024-12-31; lockbox 2025-01-02 to the last closed session at commit (O320).
2. **Runs.** Core `lab_run` numbers runs 1, 2, … and holds status (requested, received, running,
   done, failed, cancelled), stage, progress, message and error. `lab_request_run` and
   `lab_cancel_run` are admin-only `SECURITY DEFINER` functions (O318: first runs admin-only).
   A run is requested only while the ML host is online; each gets a random seed, a 50,000-trial
   cap and at most 3 conditions (O321).
3. **Relay.** A new fetch kind `lab_runs` hands up to 5 requested runs, plus runs cancelled in the
   last 7 days, to the `lab_host` connection only. A new push kind `lab_run_state` reports
   received / running (with stage and progress, at most once a minute) / failed; only the host may
   push, a run never moves backwards, and pushes for a finished or cancelled run are ignored. The
   result itself (done) comes with the engine and its artifact (P1c, P1d).
4. **Companion.** A `lab-runs` job every 5 minutes on the research producer keeps runs in its
   `lab.run` table and runs the executor in the background so the hello and other jobs keep going;
   a cancel aborts it. Until the engine ships the executor fails runs with a plain reason.
   _Amended 2026-12-25 (N842):_ no run and no lockbox opening starts while a stock is marked
   `features_stale` or `lab.rank_state` does not match the members, because the store then holds old
   and new rows side by side. The run stays where it was, its page says why, a cancel still reaches
   it, and it starts on the first pass after. The engine reads the store in one repeatable-read
   transaction and checks again inside it; if the store changed between the companion's check and the
   read it ends with code 75, and the run waits instead of failing.
5. **Pages.** Pattern Lab lists runs; `/pattern-lab/new` (admins) holds the objective form, shows
   the lockbox it will commit and is refused while the host is offline; `/pattern-lab/runs/{n}`
   shows status, the objective, the lockbox commit time and the plumbing under Advanced.
6. **Bars by ticker (N745).** A new admin-only fetch kind `lab_symbol_bars` reads Alpaca daily
   bars (SIP, raw or adjusted) for up to 10 tickers the app may not list. The companion command
   `lab-delisted-probe` uses it to check the unmatched former members against their membership
   spans (covered / partial / none) without storing anything; bars that prove usable are later
   kept in the host's `lab.bar` like any other, so Alpaca is asked only for new days.

## Consequences

The lockbox time on Railway is the reference for every later lockbox opening (P1d). Runs exist in
Core, not in the Research Store, so the relay works with Research absent (production stays
untouched per O317). Raw prices never leave the host; only run state and, later, derived results
are pushed.
