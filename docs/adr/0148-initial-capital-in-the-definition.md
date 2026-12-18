# ADR 0148: Initial capital in the strategy definition

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N533 to N537; migration 0143. Muse's brief "Initial capital in the strategy
  definition" v0.2 (FOR BUILD, 2026-12-03), which folds in Claude's review of v0.1 and Yong's
  decisions D-a to D-f. Builds on ADR 0125 (a starting capital per run) and ADR 0138 (dollar legs
  sized at the fill price).

## Context

The money a strategy works with was chosen in three places: the Start dialog chose each run's
starting capital (N400), the back test form had its own Initial capital (default $100,000), and
the agent tool `run_backtest` had a third. Legs could only be sized in shares, dollars, % of
equity or by risk, so a strategy built for $10,000 kept its dollar figures when run at $25,000.
Rules strategies' Maximum order size and Maximum strategy exposure are fixed dollars in the
definition (defaults $10,000 and $25,000), unrelated to any capital.

## Decision

1. **The amount is part of the definition (N533).** `initialCapital` on both forms (rules and
   state machine): dollars and cents, $100 to $100,000,000. Absent reads as $10,000, so every
   definition saved before this build parses and hashes unchanged. It is set in What to trade (the
   Signals card of a state machine, the process card of an options process).
2. **"% of initial capital" legs (N534).** A new quantity type `pct_capital`: a fixed dollar
   amount, pct × initial capital, that never compounds with equity. Runs and back tests bind it to
   that dollar amount at the boundary (`bindCapital`: a run with the capital it captured at Start,
   a back test with the capital it runs at), so it is sized exactly like a dollar leg from there on:
   at the fill price (ADR 0138), decided again at the open (N459), checked against the limits at the
   fill. New Entry legs of rules strategies start at 10% (a new group's per-pick leg at 30%, the old
   $3,000 on $10,000), rounded down so they never buy more than their share; existing legs are
   never converted. Stock and ETF legs only: options legs stay units or dollars, an options
   process can't use it, and a state machine has no legs (its states keep their own % of equity).
   The label is "% of initial capital" and its help line says it is worked out from the initial
   capital, not current equity.
3. **Start shows the amount and can change it (N535).** The dialog opens on the version's
   capital. A changed amount is written back: the draft takes it (with the limits of rule 4), and
   the version the run binds is a new one marked `capital_change` in version history. Beside live
   runs (D-e) this is the one change allowed: the live runs keep their version and their captured
   capital. The editor allows the same capital-only change while the strategy runs, saved at once
   as a new version; `updateStrategy` accepts a definition on a running strategy only when it is
   the saved one with nothing but the amount changed (`isCapitalOnlyChange`). The run's
   `starting_capital` stays fixed once started (migration 0123).
4. **Limits follow the amount at their defaults only (N536, D-f).** A rules strategy's Maximum
   order size and Maximum strategy exposure default to 100% and 250% of the initial capital (the
   long-standing $10,000 and $25,000 at $10,000). A limit still exactly at its default for the old
   amount, and not marked as set by the person (`maxOrderNotionalSet`, `maxStrategyExposureSet`,
   written by the Risk limits fields), is rescaled when the amount changes; any other figure is
   pinned. The Start dialog lists the limits in force, saying when one is pinned. An options
   process keeps its limits (U × strike × 100 plus 10%, O281); a state machine's limits are % of
   equity and are not touched.
5. **Back tests run at the definition's amount (N537).** The back test form and the agent tool
   lose their capital field; `startBacktest` sets `initialCapital` from the pinned version and
   ignores whatever the request sent. Results keep the inputs they ran with, so the old $100,000
   runs still show $100,000.
6. **The migration (D-c).** Migration 0143 adds `strategy_version.capital_change`. A one-time step
   after the migrations (`adoptRunningCapital`) gives each strategy with a run going (running or
   paused) that run's starting capital, the latest started run deciding, and nothing else: no leg
   and no limit changes. When the draft was the current version, the amount is also saved as a
   capital-change version and the strategy points at it; the runs keep theirs. Every other
   strategy keeps the field absent: $10,000. A draft that names an amount is left alone, so the
   step runs once.
7. **Promotion (D-d)** has no feature in the code: a capital-only version needs its own promotion
   when one exists.

## Consequences

- One amount answers "how much does this strategy trade with": the editor, the back test, the run.
- A run started at another amount changes the strategy's amount too, by design.
- Paper runs size from the session quote (N459), so a paper fill can land a little over a % leg's
  target when the price moves between decision and fill; back tests size at the fill price.
- New legs round down, unlike the round-up default of N273, so a % leg never exceeds its target.

## Amendment: per-run capital and its source (N783, 2026-12-18)

Spec Dec 18 P1-4 asked that a back test can be run at another amount without changing the
strategy, and that a strategy with no amount of its own stops silently testing at $10,000. So a
back test request may now carry a capital: it is that run's own, stored on the run's inputs with
`capitalSource: 'override'`, and never written to the definition or a version. Without one the
server picks, in order: the definition's initial capital (`strategy`); the starting capital of the
strategy's run that isn't stopped, its allocation on the account (`allocation`); the current equity
of the account it last ran on (`account`); else $10,000 (`default`). Runs record the source; runs
made before carry none and used the definition's amount or the default. Start is unchanged: a run
still starts at the definition's amount, and starting at another amount still writes it back.
