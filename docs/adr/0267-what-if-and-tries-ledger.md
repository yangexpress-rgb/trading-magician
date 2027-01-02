# ADR 0267: Strategy Tune 2a, "What if" and the tries ledger

- **Status:** Accepted (owner's word, 2 January 2027: "let's move forward to slice 2a")
- **Numbers:** N1006; Core migration 0220 (`strategy_try`)
- **Design:** Strategy Tune design v3 (Drive `1-Chp_fVV8zLAh6PXvwhDUnfo2vhpV4sb`) §2 slice 2a, with v2 (Drive `1uVi2Tju3u0wAs7MEvTsuBs9e47OizGG-`) §5 checks 1, 5 and 6 and review round 2 (Drive `1QsPN4jgGSNVmNzpgYkwQOY-uyKiY6YpPDVG1omBj6Kc`) §6 and §9 ideas 1 and 2.

## Context

The owner reads a strategy's trace and diagnosis (slices 1a to 1c) and forms ideas. Each idea tried is a try, and an idea read off a chart and tested by editing the rules and running again is a try nobody counts. Design v3 puts "What if" before the search: the owner states one change, the tool scores it walk-forward against the current version on whole runs, counts it in the tries ledger, and can create a copy. The search (2b) is built on this scorer.

## Decision

1. **A change is a copy.** The owner duplicates the strategy, changes the copy in the builder and presses **Score this change** on the copy, with the change in words. The copy is tried against the strategy it was copied from (from the copy's audit trail), or another one named. Both must be the same kind of strategy. Nothing changes in place: the copy is the "create a copy" of the design, and a running strategy keeps its rules.
2. **Whole runs, one window.** Both versions run once as ordinary back tests over 2016-01-04 to 2024-12-31 at the same capital (default $100,000): the first day of the store's daily bars to the last day before the sealed years (2025-01-02 on). Group strategies are path dependent, so trades are never replayed one by one (review r2 §9). The runs go wherever back tests run (the Mac Studio for S&P 500 daily runs).
3. **Walk-forward, with one declared change.** There is nothing to pick on the first years, so 2016-2018 (the first fold's pick years, v2 §5.1) are shown but not scored; 2019-2024 are scored. Every figure is given again without 2020 (v3 §1).
4. **The score** (`scoreWhatIf`, `packages/backtest/src/what-if.ts`), from each run's trades beside SPY over the same days and its equity:
   - for each version over the scored years: trades, average return, trades less SPY (% a trade) with its t grouped by entry month, net return and worst drawdown;
   - the copy less the current version, month by month over the months where both entered a trade (so shared trades cancel), with its t;
   - the floor (v3 §1): the smallest improvement the comparison can show, 2.8 × the spread of the monthly differences ÷ √months, printed beside the current version's own edge;
   - the verdict: **better** only if the copy is ahead with t ≥ 2, its worst drawdown is no deeper, and it is ahead without 2020 too (v2 §5 check 5); **worse** if it is behind with t ≤ −2; **too small to tell** where the floor is more than half the current edge; **too few** under 20 scored trades a side or 6 paired months; otherwise **not better**, with the reasons. The plateau rule, deflation and overfitting probability need several versions and come with the search (2b).
5. **The tries ledger** (`strategy_try`): a row when a "What if" starts, counted whatever it scores, kept when its copy is deleted. Tries made outside the app (studies) are added by hand as `study` rows. The ledger also gives the years any completed back test of the strategy or its tried copies read, called out of fold, never unseen (v2 §5 check 6).
   5a. **Declared tries and diagnosis looks** (amended Jan 2 2027, owner's ask; Core migration 0221). Every row says what it is: a **declared try** (`purpose = try`: one stated change scored to be kept or dropped) or a **diagnosis look** (`purpose = diagnosis`: it read the rules as they are, or many variants without picking one, and changed nothing). Every What if is a declared try. Looks made outside the app are entered by hand (`POST /api/v1/strategies/{id}/tries`) with the years they read and their outcome in words. `count` is the declared tries only, less any What if that failed before either of its runs gave a result (it saw nothing, so it is not a try; owner, 2 Jan 2027: it stays in the ledger marked not counted); `looks` the diagnosis looks, which count toward seen years and never toward tries. The What if verdict (item 4) uses no count: its bar is t ≥ 2 whatever came before. The search (2b) deflates by the declared-try count; a try picked out of a set of looks says so in its change, so the look set can be counted with it.
6. **Scoring place.** The worker scores a try when the second of its two runs has been set against the market (ADR 0224), on Railway, with SPY's bars from the member's own feed, the same path as the comparison itself. A failed or canceled run, or a scoring error, marks the try failed; it stays counted.
7. **Who reads it.** The strategy page's Back test section shows "What if" (the form on a copy; the ledger on both). The agents' `get_tries` returns the change, the verdict and its sentence, and percentages and counts over the scored years; year by year only trades and the difference against SPY (N964: no prices, trades or curve).

## Consequences

- S00402's what-ifs are scored on years already seen (every year 2016-2026 has been read). The paper run stays its only unseen test.
- Two whole runs per try. An S&P 500 daily run over 2016-2024 is about 1.73M estimated bars (684 point-in-time members), inside the Studio's daily limit (2.3M, ADR 0265).
- The search (2b) reads the same scorer over many versions and adds the plateau rule, deflation, the overfitting probability and the once-per-kind controls.
