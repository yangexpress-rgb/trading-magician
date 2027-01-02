# ADR 0266: Bracket execution for the hourly pullback research

- **Status:** accepted (2027-01-02). Phase 3 execution specification v0.3 (Drive
  1WOcPWtMq4Rdjn8Vu_6gsLHvv9ZBRy80L30BSYG_msgc), approved by Yong as the implementation baseline
  on 2027-01-02, with S4 decided the same day. Built in five PRs (3a-1 to 3a-5); each merges only
  on Yong's explicit approval.
- **Date:** 2027-01-02
- **Design refs:** N1005. Builds on N1000 (sealed research years), N458 (sizing at the fill price),
  N764 (funding picks in rank order) and N925 (before the close).

## Context

The T01–T05 hourly pullback research needs an entry at a maximum price U, a frozen stop S placed at
once, risk-based sizing with reservations, a one-time profit-take, a trailing stop and a scheduled
exit. Today's engine has none of these. Its stops are close-based and Check Exit gates them (F1).
Existing strategies must run exactly as before.

## Decision

1. **One optional rules field, `bracket`** (`bracketExecutionSchema`). It holds `entry`, `sizing`,
   `protection` and `costs`; spec v0.3 section 9 named the first three. They sit in one field so
   that every bracket setting is present together or not at all, and the guards test one field.
   Absent, a strategy parses, hashes and runs as before.
2. **Back tests only.** `validateStrategy` gives the error `bracket_backtest_only`. Start needs a
   clean validation, so paper and live can't run it. Back tests don't need a clean validation.
3. **Costs pinned in the rules (O1).** `bracket.costs` replaces the back test's own commission and
   slippage settings, so a change to the app's defaults can't move the research baseline. The
   app's defaults are unchanged. Research scenarios, as pinned values:
   - S0: $0 commission, 0 bps slippage.
   - S1: $0 commission, 5 bps slippage (the baseline, and `bracketProfile`'s default).
   - S2: $0 commission, 10 bps slippage.
   - S3: $0 commission, 20 bps slippage.
   - S4: $0.0035 a share, no minimum, 5 bps slippage. It is charged on every executed share, entry
     and exit, partial fills included, and never on canceled or unfilled shares.
   - They are `BRACKET_COST_SCENARIOS`; a profile takes one by name (S1 by default).
   - No minimum commission per fill: the schema refuses any `commissionMin` other than 0. A
     minimum can't be reserved ahead: each partial fill owes it again, so after a first fill the
     reservation for the open rest can need more than the cash left (cash $101, 10 at $10, $1
     minimum: 5 fill, $50 left, the 5 still open need $51). Reproduced in `ledger.test.ts`.
     Supporting it later would reserve one minimum for every fill the entry can still make.
4. **Two exit profiles, built by `bracketProfile`.** Only the settings reach the engine: it never
   reads a profile or strategy name.
   - `frozen_stop`, for T01, T02 and T03: the frozen protective stop and the scheduled session-20
     exit; no profit-take and no trail.
   - `scale_out_trail`, for T04 and T05: the same, plus a third sold at +2R, and the
     EMA20 − 0.25 ATR14 trail once that third has filled.
   - Each call builds new objects, so the T04 exits can't be inherited by a T01–T03 copy.
   - A trail needs a profit-take: its only activation is `after_profit_take`, and the schema
     refuses a trail without one.
   - The bracket settings parse strictly: an unknown or missing key is refused, not dropped.
5. **Capability guard.** Until every part a strategy's bracket settings need is built and tested,
   its back test is refused before anything loads (`bracketCapabilityProblem`,
   `BRACKET_PARTS_BUILT`). Otherwise it would run the old sizing, entry and exit rules and report
   them as the bracket's.
   - Checked in `startBacktest` (Start, Mass Test, the agent tools), in `buildWorkPackage`
     (Railway and the Studio's claims), and in `runWorkPackage` (wherever a package runs).
   - The engine's own `simulate` is not guarded, so synthetic fixtures and component tests run.
   - Each later PR turns its parts on with its acceptance tests. The `frozen_stop` profile can run
     before the profit-take and trail are built.
6. **Start refuses it on every path.** `startStrategy` refuses a bracket strategy for paper and
   live (`bracket_backtest_only`), in addition to the validation error. A back test doesn't count
   that error (`BACKTEST_RUNS_DESPITE`).
7. **The profit-take is a divisor, not a fraction.** floor(filled ÷ 3) is exact, and
   floor(filled × 0.3333) is not: it gives 99 for 300 shares.

8. **One volume pool per stock, for the bar it is on** (Yong's review of PR 980). The book holds
   only the current bar's pool for each stock and drops it at the bar's end, after every fill.
   Storage stays one entry per stock over any length of run. A finished bar's pool is never
   opened again: asking for it throws, so its shares can't be handed out twice.
9. **No entry on an incomplete bar.** An entry's one eligible bar is the first bar of the stock at
   or after the confirmation close.
   - Missing: `no_bar` (H1).
   - `partsMissing` (either half hour absent, including a duplicate that hides a missing one):
     `incomplete_bar`, no fill.
   - Neither rolls forward. Held positions keep their stops on such bars (M2).
   - The 9:30-10:00 half hour and the last bar of an early close are whole bars of their slot.
   - A duplicate that hides nothing can't be seen by the book; its volume may count twice
     (follow-up L4, a prerequisite before volume-dependent research).
   - This extends spec v0.3 section 8, which named only missing bars; it conflicts with nothing
     approved.

10. **Wired into every back-test path (3a-5, Yong's review of 2 Jan).** `simulate` hands a
    definition with `bracket` to `simulateBracket`, so Start, Mass Test, Railway and the Studio
    run it the same way. The strategy's rules still decide what to buy and when (Check Entry,
    What to trade, Enter when); the bracket decides how.
    - Features from the execution bars only, no look-ahead: Wilder ATR14 (`atr`), the frozen stop
      (lowest low of `lowBars` bars − `atrMultiple` × ATR at the confirmation close) and the trail
      (EMA(`emaBars`) − `atrMultiple` × ATR after each bar, applied from the next).
    - Warm-up: 10 × the longest period of execution bars before the first day.
    - The result carries a `bracket` report: R statistics, signal and entry outcomes, every trade,
      and a reconciliation (gross − commissions − slippage = net; net + held value = final equity −
      initial) that fails the run when it is off by 1e-8 dollars or more.
    - Validation accepts an empty Exit when for a bracket strategy; its exits are the bracket's.
11. **The guard keeps only tested shapes.** Every part is built, so `bracketCapabilityProblem`
    now refuses what is untested: a protection other than the two profiles, more or fewer than
    one buy leg, options, a process, entry groups, a Check Entry other than every hour, Exit when
    conditions or rules, Flatten at session end, a strategy trailing stop.
12. **The clock is the exchange calendar (Yong's review of PR 982, 2 Jan).** `runBracket` steps
    through `expectedSlots(day, '1h')` of every session of the run (9:30–10:00, then clock hours
    to the close; 13:00 on an early close; none on a holiday; New York hours across daylight
    saving), not through the union of the bars that exist. Before this, a slot that every traded
    stock was missing vanished, and an entry worked on the bar after it, against next bar only
    (H1); a lone stock's lifecycle also differed from the same stock's beside a stock that had the
    bar. Now:
    - a working entry whose slot has no bar expires as `no_bar` and releases its reservation,
      whatever other stocks have;
    - a due liquidation (scheduled or triggered) waits through missing slots and sells at the next
      bar that exists, counted as delayed; no price, volume or fill is made for a missing slot,
      and no equity point either;
    - the scheduled exit is decided at the calendar's close of the bar ending one hour before the
      close even when that bar is missing, so it still sells at the open of the bar starting one
      hour before the close;
    - a bar on no calendar slot is not traded and is counted (`offCalendarBars`).
13. **Incomplete bars never start an entry or raise a trail (same review).** A confirmation bar
    with `partsMissing` gives no signal (`signals.incompleteConfirmation`, with a warning); a
    trailing level is asked only after a complete bar of the stock (`trailIncompleteSkipped`).
    Protective stops and due liquidations work on every bar, incomplete ones too. How incomplete
    and missing bars enter ATR14, EMA20 and the lowest low is unchanged here: the policy for
    indicator windows waits for Yong's decision.
14. **Phase 1 diagnostics hold for bracket runs.** `runWorkPackage` adds the intraday data-quality
    section (missing and incomplete bars, affected trades) to bracket results as to any other run.

## Consequences

- Phase 3a builds the execution as tested components in `packages/backtest/src/bracket`:
  - the ledger and sizing (3a-2);
  - the entry book with its shared volume pool (3a-3);
  - the exits and the bar sequence (3a-4);
  - the session-20 exit, realized R and the whole-run driver `runBracket` (3a-5).
- No existing strategy's fills change.
- Bracket strategies of the two profiles can be back tested on synthetic and 2016–2024 data.
  Running the T01–T05 research back tests is Phase 4 and needs separate approval. The ranking among
  qualifying stocks that beat SPY (F2) is the strategy's own What to trade; Phase 3b builds it.
