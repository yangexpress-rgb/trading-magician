# ADR 0228: One design for every type of discovery run

- **Status:** accepted (2026-12-27; spec of 2026-12-26 by the owner's direction, fit notes accepted by
  the owner 2026-12-26 21:28 New York)
- **Date:** 2026-12-27
- **Design refs:** N898 (period and source), with N899–N901 to follow (named rules, the spike win, rules
  from what came before the winners); design doc §16.9. Builds on ADR 0208 (discovery runs) and ADR
  0209 (verdicts, stability check).

## Context

A Pattern Lab discovery run was one objective (universe, side, win, costs, search period) and one way
of making rules: the feature screen and the beam search. The owner asked for runs that look at what
came before the winners, and for rules he names, specified the same way as every other type, with
`day` as one choice of bar so hourly and 5-minute runs need no redesign later.

## Decision

1. **The objective gains `period` and `source`.** `period` is `day`, `1h` or `5m`; only `day` can be
   asked for. `source` is where a fold's rules come from: `search` now, `named` and `precursor` as they
   are built. A rule is always up to three (feature, side, training quantile) conditions, so test-year
   scoring, the shuffled control, the verdict, the stability check, the candidates table and the
   lockbox have one version for every source.
2. **Stored objectives read as before.** Neither field has a Zod default. An objective without them
   reads as `day` and a search, and `lab_objective` rows and stored runs are never rewritten.
3. **A daily search keeps its fingerprint.** `lab/db.py` `fingerprint` hashes the spec with
   `period: 'day'` and `source: {kind: 'search'}` left out, so Run 8 and every new daily search hash
   the bytes they hashed before. That stays exact (`docs/tolerances.md` §4).
4. **The period is on the run record only.** Labels belong to their run, and the feature tables on the
   Studio include frozen ones, so no table gets a column. Hourly or 5-minute features would go in new
   tables of their own, with timestamps instead of a day. Win lengths keep their stored name `sessions`;
   new wins count `bars`; `labWinBars` / `win_bars` read either as bars of the period.
5. **A host is handed only runs it knows.** An older companion's Zod drops fields it doesn't know and
   would run any new type as a daily search. The companion now names the periods, sources and wins its
   engine knows when it asks for runs (`LAB_ENGINE_KNOWS`), and the cloud keeps other runs waiting. A
   host that names nothing gets daily searches with the first two win kinds, as before.

## Consequences

- A new source plugs into `engine.SOURCES`: it returns the fold's trials, adds each to the ledger, and
  everything after is shared. The search path is the code as it was; a test holds its digest equal.
- The run form asks for the type and the bar first; the runs list and the run page show both.
- **Named rules (N899).** Conditions use tenths (0.1 to 0.9) because the engine's rule keys and the
  ledger write `q` with one decimal and Run 8's digest depends on that text. Every fold keeps every
  named rule (a search keeps its top 5), so each is scored in every test year.
- **The spike (N900)** is the triple barrier without a stop, in the label code; it counts `bars`.
- **What came before the winners (N901)** ranks a sign against the average stock on the same days,
  not against all rows (owner's call of 2026-12-26), so signs are chosen the way rules are judged
  (excess over the day). A sign on SPY, QQQ or VIX alone scores exactly 1 on that figure and is never
  kept alone; it may be half of a pair. Only the kept rules (at most 2 × keep a fold) are trials:
  choosing them reads training rows only, and the out-of-sample correction counts the candidates
  tested, as for every source.
