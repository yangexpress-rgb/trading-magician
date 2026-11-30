# ADR 0132: Back tests for options processes

- **Status:** accepted. PB1 built (single blocks, bought sets, the Wheel, Asset blocks); PB2 (sold
  sets) after Yong's review of PB1.
- **Date:** 2026-11-30
- **Design refs:** N447 to N449; O307 to O309; no migration. "Back tests for options processes:
  design v0.2" (Drive, 2026-11-30), accepted by Yong the same day: "go" on D1 to D4, with three
  fixes (amendment decisions named "amendment D1/D4/D5"; the waiting order's state; the roll's
  contract chosen on the decision day's chain). Follows N446 (PR #288), which refused process
  back tests because the rules engine never reads `definition.process`.

## Context

An options process's blocks, outcomes, targets, closes before expiry, repeats, assignments and
Asset blocks only ran on paper (ADR 0127 to 0129). The rules engine simulated a process as an
empty Entry condition and never traded.

## Decision

- **A process engine (N447).** `packages/backtest/src/process-engine.ts` (`simulateProcess`,
  engine `process@1`) sits beside the rules and state-machine engines. It reuses the paper
  runtime's domain rules (`startTracks`, `resolveTracks`, `completeEmptySells`, `sizeProcess`,
  `sizeAssets`, `blockExitDue`, `setPosition`, `wheelRollDue`, `wheelCash`, `wheelStrikeFloor`,
  `moveWords`) on a simulated book of cash, shares and contracts. The worker sends a process to it
  (`simulateProcessWithOptions`), fetching each contract's daily bars when the engine picks it, so
  a long run of sequential picks needs no passes. The underlying is read split-adjusted only
  (`planProcessSeries`), so it compares with strikes.
- **O307 (D1).** Each scheduled day (Check Entry's days; its bar and time don't apply on daily
  bars) is decided after its close, on that day's closes and contract list; orders fill at the next
  open: contracts at the daily open ± the options slippage of premium (as ADR 0123), shares ± the
  run's bps. A day later than paper's 10:00 check; the run says so.
- **O308 (D2).** On expiry day a sold contract in the money by any amount on the underlying's
  close is assigned (a put delivers 100 shares at the strike, a call takes them); out of the money
  it expires worthless. A bought contract closes at that day's close, or settles at its intrinsic
  value when it didn't trade, and counts as Expired. Yong took "any amount" knowingly as the
  conservative side of the OCC's $0.01 rule.
- **O309 (D3).** No early assignment. Wheel puts are assigned only at expiry; sold sets would
  never be assigned (PB2).
- **The waiting order (N447, v0.2 fix 2).** A contract with no bar on its fill day leaves the
  order waiting, tried at each open, up to 5 trading days (`ORDER_WAIT_DAYS`), then it lapses
  (a warning and the report count it). While any order waits nothing new is decided, as on paper
  where no decision runs while an order works; exits and expiries of held positions still run.
  Once it lapses the unit decides again at that day's close.
- **Exits and rolls.** Profit targets and closes before expiry read each day's contract close
  (a set's combined value for a bought set) and close at the next open. A roll queues the buy-back
  and frees the unit, so the block opens its new contract, picked on the decision day's chain, at
  the same open (v0.2 fix 3). A bought set rolls whole on its days.
- **Results (N448).** `result.process` (`ProcessRunReport`): every contract opened (block,
  contract, side, open and close, how it ended, its net result), the share trades (assignments,
  call-aways, Asset fills with their result against average cost), every move in the run view's
  words, decisions that left something undone with their Why lines, where each unit finished, and
  lapsed orders. The back test page shows a Process section in place of Cycles; the cycle tiles
  read "Not applicable · Options process".
- **Fetching contract bars.** The engine asks for a contract's bars as it picks it. Each fetch
  also brings that expiry's other contracts within 5% of the price, and when the pick reaches past
  them (its strikes hadn't traded yet) the rest of that expiry, so a year on SPY's chain takes tens
  of fetches, not hundreds. Contracts already known not to have traded by the decision day leave
  the list before the resolver runs (it used to drop them one at a time, which on a year of SPY
  took minutes). The worker renews the run's lease before each fetch at most once a minute, and
  stops the run if the lease is gone or a cancel was asked (amended 2026-11-30 after the first
  staging run outlived its 10-minute lease).
- **Sold sets (PB2, N450; amended 2026-11-30 after Yong's go).** N449's refusal is lifted. A sold
  leg set (ADR 0129) back tests as on paper, on daily bars:
  - It opens and closes as one order (O292): every leg fills at the same open, or, if any leg has
    no trade that day, every leg waits (and lapses together after 5 trading days).
  - Closes before expiry (O293): at the close of the session before expiry, a short leg within 2%
    of the underlying's close closes the set at the next open, expiry day's; otherwise every leg
    closes at the expiry day's close (or at its value on the underlying's close with no trade).
    Both read "Closed before expiry" and count as Expired.
  - It is never assigned (D3): early assignment isn't simulated and the closes above run first.
    The run says so in a warning (`process_sold_set_never_assigned`).
  - Its profit target reads the credit captured on all its legs (`setPosition` with signs, O296);
    it rolls whole only while every short leg is out of the money.
  - Cash (N435): the decision reserves each set's width (`soldSetReserve`, now in the domain and
    shared with the paper runtime; on Hold, at least each short put's strike), and an open set keeps
    its reserve until it closes. Its short legs are left out of the calls, puts and put cash a
    single Sell block counts.

## Consequences

- Risk limits checked per order on paper (order notional, exposure) aren't applied in the back
  test; the Wheel's own sizing (cash at the strike, lots for calls) bounds every order.
- A roll's buy-back that can't fill before expiry gives way to the expiry; its outcome isn't read
  for the unit, which already moved on to its new contract.
- Fixtures: `packages/backtest/src/process-engine.test.ts` (the PB1 acceptance checks and PB2's
  sold sets: a put credit spread and an iron butterfly) and
  `apps/worker/src/options-trading/process-backtest.test.ts`.
