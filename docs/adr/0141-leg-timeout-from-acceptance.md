# ADR 0141: Leg timeout from the broker's acceptance

- **Status:** accepted
- **Date:** 2026-12-01
- **Design refs:** N475 to N477. Yong's Package A of the Dec 1 diagnosis
  ("Option spread rejects and leg timeouts: diagnosis (2026-12-01)", fixes 6 to 8), plus the
  minimum fix for the restart question (Start dialog).

## Context

At the Dec 1 open, three of four state-machine rebalance orders queued overnight on account
••••4BD4 were canceled by the leg timeout at about 9:31, and the fourth was also timed out but had
already filled. The clock was `activeFromFor(eligibleAt)`: for an order decided while the market
was closed, the open itself. So the 60 s covered the wait for the runtime's turn, the collar
release, the send, Alpaca's acceptance (4 to 17 s) and Alpaca paper's fill (up to 108 s that
morning). One order (S00099) was never released and left no log saying why. Ordinary multi-leg
strategies used the same clock (`LegRecord.activeFrom`), very likely the cause of O-025 (S00027,
Nov 30).

## Decision

1. **The clock starts at the broker's acceptance (N475).** `legTimeoutStart` returns the order's
   `acknowledgedAt` (the broker's own time on its first update, as `broker_order` keeps it), else
   `submittedAt` while no acceptance has been heard, else nothing. It is never the open or the
   decision time. It applies to state machines (`machineLegTimeouts` in `machine-runtime.ts`) and to
   ordinary multi-leg phases (`LegRecord.timeoutFrom`, filled by `loadRuntimeWork`). Back tests
   are unchanged: they have no broker acceptance and fill on bars.
2. **180 s for market orders (N475).** `legTimeoutMs`: a market order may work
   `max(legTimeoutSec, 180)` seconds from acceptance. Limit and other orders keep the strategy's
   `legTimeoutSec` (60 s by default), also from acceptance. Options orders keep their own 120 s
   clock and re-price (ADR 0123). A stuck market order is still canceled, so it frees the
   transition.
3. **An order never sent ends at the close (N475).** With no clock before the send, a held order
   that is never released is canceled before submit once the regular session it waited for has
   closed ("Not sent before the close"), the day order it is. Before, it was canceled 60 s after the
   open.
4. **Held orders say why they wait, and the pass's time is taken after the price fetch (N476).**
   `runRuntimePass` re-reads its clock after the per-user paper lock and after the pass's price
   prefetch. `releaseHeldOrder` judges both of its prices against the clock after it read them, so
   a fresh quote can no longer be stamped after the pass's time and read as from the future.
   `collarWaitReason` names the reason (`no_price`, `price_before_session`,
   `price_after_pass_time`), and the worker logs `order.held_wait` with the reason, the price it
   waited on, the time since the open and the gap since that runtime's previous pass with the order
   held (`runtime_got_no_pass` over 15 s). It logs when the reason changes, and at most once a
   minute while it stays the same. Releases log the time since the open too.
5. **A new run never adopts an earlier run's positions; Start says so (N477).** A run's book is its
   own fills (N308), and nothing in the design asks a restarted strategy to take over a stopped
   run's holdings. So S00042's QQQ ×38 staying with its stopped run on Dec 1 was by design. What
   was wrong was the silence. The Start dialog now names each holding with its run and account and,
   for a stopped run's holdings, says plainly that the new run will not manage them and that they
   are closed by hand from Orders › Positions.

## Consequences

- An order accepted at 9:30:04.8 is not canceled at 9:31. A market order still unfilled 180 s after
  acceptance is canceled. A held order that never releases leaves a logged wait reason and is
  canceled at the close instead of at 9:31.
- The time the app takes to hear an acceptance no longer counts against the order. While none is
  heard, the send time stands in.
- Adoption of an earlier run's open cycle stays unbuilt. If it is ever wanted, it is a design
  change with its own ADR.

## Amendment (2026-12-07, N647): state-machine market orders work the whole session

At the Dec 7 open, S00127's Buy 64 SQQQ and S00144's Buy 86 SQQQ (Start adoption orders) were
canceled by the 180 s market leg timeout at 09:33:35 and 09:33:37: Alpaca paper stamped acceptance
17 s after the send and left the orders unfilled (S00144 got a 32-share partial fill) past 180 s.
The cancel threw away orders that would very likely have filled minutes later, and the runs sat on
the wrong allocation with no signal until the next attempt, or a "stuck" notice 5 trading days
later. Diagnosis: Google Doc 1gVuHaxmZEZzrqbT7rtLC95LDiAA3hNLBkvLE7DklA3A. Yong chose F1 + F3 + F4.

1. **No in-session timeout for a state machine's market orders (F1).** `machineLegTimeouts` skips
   the leg timeout for market orders. A market order works the session it was sent into; it fills,
   or the broker expires it at the close (a day order). One still shown as working 15 minutes after
   that close (`MARKET_CLOSE_GRACE_SEC`) is canceled "Not filled by the close", so the transition can
   go on. Limit and other orders keep `legTimeoutSec` from acceptance; ordinary strategies are
   unchanged (they time out multi-leg phases only).
2. **An unfinished attempt is said the same day (F3).** The first time a round ends with its orders
   done and holdings still off target, the run rule "State-machine rebalance unfinished" (reading
   `rebalance_unfinished`, source `run_machine`, notify only, auto-close) opens an incident and a
   notice: each holding vs its target and when the next attempt runs (placed once the next close is
   decided, sent at the next open, through the 5-trading-day limit). Each later unfinished attempt
   sends its own notice; the incident closes when the move ends (done, stuck or superseded). Runs
   whose attempt ended before this change report it on their first pass after it. `evaluateRules`
   gained `onlySupplied` so a source can report one reading without judging the other rules.
3. **Broker statuses in the log (F4).** The Alpaca adapter reports every order it reads
   (`onOrderSeen`); the worker logs `order.broker_status` when an order's status or filled quantity
   changes (with Alpaca's timestamps), and `machine.order_cancel` with how long the order worked.
4. **Not built (F2).** No same-session retry: with the order working the whole session, a retry
   matters only for an order that expires unfilled at the close, and the next attempt already
   covers that; an intraday re-send while broker statuses lag risks duplicate exposure. Revisit with
   F1 + F4 evidence of orders expiring unfilled.
