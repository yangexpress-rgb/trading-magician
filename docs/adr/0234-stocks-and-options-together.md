# ADR 0234: Stocks and options together on one account

- **Status:** accepted (2026-12-28; the owner chose "Build it now" on the thread "Allow stocks and options on one account", 12:24 New York); amended the same day (N933, below) at the owner's "let's do it" for same-stock sharing, 12:53 New York
- **Date:** 2026-12-28
- **Design refs:** N932, N933; design doc v1.4, options trading, "Switches and accounts". Amends ADR 0123's account split (N357); keeps ADR 0169's options-process rule.

## Context

ADR 0123 keeps options runs and stock/ETF runs on separate accounts, both ways, counting every run that isn't stopped. The owner added a $1,000,000 paper account (••••IFOF, platform "Mixed") to run both kinds together, as he means to in real trading. S00387 (a SPY Wheel) was refused there because S00503, a one-share SPY stock test, was running.

The split guards against four things:

1. Alpaca keeps one position per symbol per account. Shares an assignment delivers land in the same position as any stock run's shares of that stock.
2. Assignment is inferred from what the broker holds: the run's short contract gone, and the shares the broker holds of the underlying beyond the run's own book (`settleAssignedOptions`). Another run's shares of that stock make the count fail, and the assignment is then left to reconciliation, which pauses what trades the stock.
3. Buying power: a cash-secured put ties up strike × 100.
4. Reconciliation pauses runs over a mismatch.

Item 3 is already met by the allocation budget (N781): each run's initial capital counts against the account, and a sold put's reserve counts against its own run's capital. Item 4 already pauses only the runs that trade the mismatched instrument (A11). Items 1 and 2 hold whenever no stock run trades the options run's stock.

## Decision

1. A per-account setting, **Stocks and options together** (`trading_account.mixed_trading`, migration 0207), off by default. It's in Settings › Accounts › Limits and is audited (`trading_account.mixed_trading_on` / `_off`).
2. With it on, `optionsStartProblem` skips the split both ways. Every other options gate stays: the switch, paper only, not the simulator, the options level.
3. The split is replaced by a same-stock rule there (`mixedAccountProblem`, checked at Start): an options run and a stock/ETF run (state machines included) may not trade the same stock on the account. A stock run that trades a built-in group (S&P 500 and the like) may buy any member on any day, so it can't share a mixed account with options runs. Two options runs, or two stock runs, share it as before. ADR 0169's options-process rule is unchanged and is checked first.
4. The setting can't be turned off while both kinds run on the account.

## Consequences

- The assignment, expiry and reconciliation code is unchanged, because shares of an options run's stock come only from options runs.
- To run a SPY Wheel beside SPY stock strategies, they still need separate accounts. Lifting that would need assignment and share ownership counted across the account's runs.

## Amendment (N933, 2026-12-28): the same stock may be shared

The owner asked for a stock/ETF run and an options run (a Wheel included) to trade the same stock on one mixed account, so that S00387 (SPY Wheel) and S00503 (SPY stock test) can run together on ••••IFOF.

1. **Assignments and call-aways count every run's shares.** `settleAssignedOptions` now compares the broker's holding of the contract and of its stock with what _all_ runs on the account hold by the app's fills (`accountPositions`), not only the options run's own book. Shares beyond every run's book that match the contracts gone (100 a contract, bought for a put, sold for a call) are the options run's. A stock run's shares stay its own.
2. **Reconciliation waits for a settlement the options run hasn't made yet** (`pendingSettlements` in `packages/db/src/reconcile.ts`). Any run's pass may reconcile the account, sometimes before the options run's own pass. Short contracts gone from the broker, with the stock's gap exactly what they deliver, are no mismatch. Neither is a contract gone on or after its expiry date when there are no shares to account for. A gap these explain only in part is still a mismatch. This applies to every account.
3. **One options run per stock on a mixed account.** Two options runs on the same stock could both be assigned on one night, and the shares couldn't be told apart, so `mixedAccountProblem` refuses the second. On a mixed account, `wheelAccountProblem` (ADR 0169) now counts only other options runs, so stock runs and state machines may share a Wheel's stock.
4. Decision 3 above (stock runs never share an options run's stock, and built-in group runs never share a mixed account with options runs) is withdrawn.

Unchanged: each run sells only shares it holds by its own book. Alpaca holds the shares behind a covered call, so a stock run's sell that would dig into them is refused by the broker. Buying power is still bounded per run by the allocation budget (N781).
