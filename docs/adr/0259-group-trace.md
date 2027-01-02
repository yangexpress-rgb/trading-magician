# ADR 0259: Strategy Tune slice 1b, a group run's session trace and the features join

- **Status:** accepted (2027-01-02). Design "Strategy Tune" v3 (Drive 1-Chp_fVV8zLAh6PXvwhDUnfo2vhpV4sb); slice 1b, started on the owner's word on 2027-01-02. Every later slice waits for the owner's word.
- **Date:** 2027-01-02
- **Design refs:** N998 (builds on N997, ADR 0258).

## Context

Slice 1a traced a single asset. S00402, the first group to tune, picks S&P 500 members whose own Enter when holds, and the questions v3 asks of it are about names: did the ones it entered beat the ones it met but could not fund, the near misses and the rest it checked; and what did Pattern Lab's features say about each of them that day. The engine already checks every selected member each session (N728) and records the picks it could not fund (N764), but keeps only the true member checks and no returns after the decision.

## Decision

1. **Which runs.** A run with `trace: true` is traced as a group when `groupTraceable`: a Selection group whose Enter when reads "this stock", one entry group, no options, daily bars. The engine writes `groupTrace` (not `trace`), and the stored result says `traceKind: 'group'`.
2. **What a session keeps** (`GroupTracer`): equity, the day's P/L, the holdings with shares and value, the fills with their names; how many members Enter when checked and passed; the names entered, the names met but not funded, how many passed but were already held or past the pick count; the near misses; and, for each listed name, its return over the next 1, 3, 5 and 10 sessions it had a close, from the decision's close. Each group's mean next returns (all checked, passed, entered, not funded, near) are kept per session, so the view pools them over any years without every member's row. The next session is also split at its open: each listed name keeps `first` = [overnight, daytime] (the decision's close to the next open, then that open to its close, in %), and each group keeps its mean of both per session (`firstMeans`), so the part of the first session a next-open buy cannot take is read from the trace. (Owner's choice, 2027-01-02, for the overnight and daytime cut.)
3. **Near miss.** A member Enter when false on exactly one comparison, at any distance from its threshold. Each session keeps, for each comparison, how many members it alone made false and their mean next 1, 3, 5 and 10 session returns (slice 1c's table reads these); the view pools them by comparison over the years picked. The 2% band (`NEAR_MISS_SHARE`) only chooses which names a session lists (the 10 closest within it): a fixed share of the threshold would leave a comparison such as RSI(2) < 10 with almost none (10.0 to 10.2). In an Enter when with "any of" groups this is a reading of the comparisons, not of the tree. (Owner's review of PR 970, 2027-01-02.)
4. **Features, on the Studio.** After a Studio run ends, the companion joins Pattern Lab's stored daily features (library version 1: each name's own columns, then its ranks among members; market-wide columns left out) to every listed name, by the name's lab instrument id on that day (a member's own id first, so former members keep theirs; then the ticker's series; then a context ETF) and the day: the decision's close, or the session before it when the check runs before the close (`traceFeatureDay`). A name with no lab id or no stored row says so (`lab: null` or `f: null`). The result gets `traceFeatures` (columns, day, joined and missing counts, or why no join ran). It reads the companion's own database and adds only to the result sent to Railway. A run on Railway has no features and the view says so.
5. **Stored and shown as in 1a.** The rows go to the same `backtest_trace_page` pages, owner only, never read by AI tools (N964). "Session by session" for a group shows the tries note; each group's mean next returns over the years picked; the features line; the equity line with the sessions that entered or could not fund names; a session's counts and names (click a name for its features); and every session in a table.

## Consequences

- Untraced runs and single-asset traces are unchanged.
- Machine learning features (`ml_v1`) are not joined: they are another store; the lab library is the one v3 names.
- Studio runs get the features only once the Studio's companion runs this code (a restart, which needs the owner's yes).
- A 5-year S&P 500 trace is about 1,260 rows; with features on about a dozen names a session, some megabytes in the Research Store.
- Not built here: the diagnoses (1c), "What if" (2a) and the search (2b).
