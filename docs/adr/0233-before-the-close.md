# ADR 0233: A "Before the close" check time

- **Status:** accepted (2026-12-27; the owner accepted the review "back test fills at the decision bar" and picked option A at 22:43 New York)
- **Date:** 2026-12-27
- **Design refs:** N925; design doc §8.4. Builds on ADR 0078 (the three schedule boxes).

## Context

S00502-ED checks on the "Last 5-minute bar" and all of its back-test fills were at the next open. The owner's brief proposed filling such orders at the trigger bar's close. The review found:

- "Last" bar ends at the close, so `scheduledPeriod` checks it after the close, in back tests and in paper. Paper then holds the order for the open (N459, N686). The back test matched paper.
- Filling at the trigger bar's close reads a price and trades at that same price: same-bar look-ahead that no live order can do.
- The app had no way to act before the close.

## Decision

1. A sixth "which": **Before the close** (`beforeClose`). On each scheduled day it checks once, at the first check whose newest bar ends at least one bar before the close, while the session is open. 5-minute: 15:55; 30-minute: 15:30; hourly: 15:00; early closes one bar before 13:00. Never at or after the close.
2. The fill model doesn't change. Back tests fill at the next bar's open in the same session with the run's slippage. Paper sends the order when the check fires. Both fill before the close.
3. "Last" is unchanged, but it is named for what it does: "Last 5-minute bar (after the close)", and the builder says its orders fill at the next open.
4. Refused, with plain messages: on 1-day bars; with options legs or options rules (options back test on daily bars, so a set would fill its legs at different times); in an options process. State machines and options processes keep their engines.
5. Days held counts the day the position opened. After a Before-the-close entry, the next day's check reads 2 since N926 (it read 1 before), so an overnight hold is "days held = 2". The builder says so under Check Exit.

## Not yet

- A market-on-close order (Alpaca `time_in_force: cls`), filled at the official close in back tests. Before that is built, the Alpaca cutoff for `cls` orders has to be confirmed from Alpaca's docs.
