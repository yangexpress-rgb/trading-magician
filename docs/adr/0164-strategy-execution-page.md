# ADR 0164: A strategy's execution data on its own page

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N615, N616, N617 (amended the same day). Yong's request 2026-12-05. Amends ADR 0062 (strategy page in three
  sections); builds on the cycle records (N578–N587) and Positions section (N409).

## Context

The Strategy Lab page had grown a Positions section, an options process's units, Sales and the
Trades list above the rules. Yong wants the Lab page to be about the strategy, and its execution
data (what it holds, every cycle, win rate) on a page of its own, opened from the strategy's
number in Execution › Strategies.

## Decision

1. `/execution/strategy/{id}` (an S number redirects to it) shows: where the strategy runs now,
   a Results card (`strategyRunStats` over `listCycleTrades`, the same records as the Cycles
   list; state machine cycles left out, as in every cycle count), Current position (the Positions
   section, always open), an options process's units and Sales, and every cycle across its runs
   (the shared CycleRecords list, still under list id `strategy.trades` so saved layouts keep
   working), with the options review strip for options strategies.
2. The Execution tab routes move into a `(tabs)` route group so the new page does not draw the
   tabs' shared layout; URLs are unchanged. The sidebar's Execution tab-home lists the tabs only,
   so the strategy page opens in its own app tab (as Strategy Lab detail pages do, N313).
3. Positions, Process, Sales and Trades leave the Strategy Lab page. Its section 3 Execution
   keeps the run controls (Start/Stop, the run cards with holdings and equity, pause/resume) and
   the IV gate card stays above the rules. An Execution button in the Lab page header opens the
   new page once the strategy has been started.
4. Execution tabs are ordered Strategies, Cycles, Orders, Positions, Incidents.

5. **State machines (N616).** A state machine is measured by its stays, so its page shows the
   Current state (as Strategy Lab's State card: state, since, day N in it, last close decided,
   what the state holds, and the last transition's readings under "Why this state?"), then Time
   in each state since Start in place of the cycle Results, the Cycles list, and the
   Transitions table. Both pages read `machineRunsOf`. The day count (from when the state was
   chosen, the pre-Start replay included) and the since-Start table stay separate and labelled.
   Execution's See States links open this page; Performance's still open Performance.
6. **Stopped strategies (N617).** Execution › Strategies with any status adds, for each strategy
   with no active run, its latest stopped run, so every strategy that has run is listed and its
   number opens its page. Strategy Lab is unchanged.

## Consequences

No migration and no engine change. The desktop baselines for the strategy page and the Execution
tabs are retaken in CI.
