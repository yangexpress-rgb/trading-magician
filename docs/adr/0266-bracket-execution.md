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
   - S1: $0 commission, 5 bps slippage (the baseline, `HOURLY_PULLBACK_BRACKET`).
   - S2: $0 commission, 10 bps slippage.
   - S3: $0 commission, 20 bps slippage.
   - S4: $0.0035 a share, no minimum, 5 bps slippage. It is charged on every executed share, entry
     and exit, partial fills included, and never on canceled or unfilled shares.
4. **The profit-take is a divisor, not a fraction.** floor(filled ÷ 3) is exact, and
   floor(filled × 0.3333) is not: it gives 99 for 300 shares.

## Consequences

- Nothing in this ADR changes a fill yet. The execution rules arrive in 3a-2 to 3a-5, each with
  the acceptance tests of spec v0.3 section 12.
