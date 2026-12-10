# ADR 0188: Orders the broker refuses at send — wash-trade wait and "Decided, not taken"

- **Status:** accepted
- **Date:** 2026-12-10
- **Design refs:** Yong's note "O-049: entry blocked at send by the wash-trade guard" (2026-12-10)
  and "O-049: net same-window orders at the account level (decision made)" (2026-12-10),
  requirements 6 and 7; mechanism report (Drive, 2026-12-10); N685. The account-level netting of
  requirements 2–5 is a separate decision (market-on-open batch at 9:28 AM ET, Yong's card
  2026-12-10) and builds on this.

## Context

On Dec 10 S00039-SD's Entry "Buy 4 COIN" was released at 9:30:21 ET and sent to Alpaca. Alpaca
answered HTTP 403 "potential wash trade detected. use complex orders": S00112-SD's market sell of
5 COIN on the same account was still working (it filled 9:31:18–9:32:08). That protection is
Alpaca's: it compares a new order with every open order on the account in the same symbol and
refuses it when either is a market or stop order, or a buy limit is at or above a sell limit. The
app has no wash check of its own.

The app marked the order Failed with Alpaca's text, the cycle ended `aborted` (shown only as
"Rejected"), one bell notice said "could not be sent", and no incident opened. The order page said
"Broker order: Not sent yet". Nothing said the strategy had decided to hold COIN and did not.

## Decision

1. **Wait on a wash refusal (N685).** When the broker refuses an order (or an options combo) at send
   with a wash-trade refusal, the order stays `ready` and gets a `send_waiting` event with the
   broker's text and the time it may wait until: 15 minutes after the first refusal
   (`WASH_WAIT_MS`). Each later pass sends it again with the same client order id (`submitReady`),
   so it goes as soon as the opposite order has filled or ended. A collar-held Entry is checked
   against its collar again before each send. After the wait the order fails with the reason
   "The broker kept refusing it for 15 minutes while an opposite order in this symbol was working on
   the account (…)".
2. **Who refused it.** `submit_failed` events carry `by: broker` (the broker answered the send with a
   refusal) or `by: app` (cross-account check, entry hold, no combo support). The order page says
   "Broker order: None: the broker refused it when it was sent" (or "…the app refused it before
   sending"), never "Not sent yet", for an order that was refused.
3. **Entry decided, not taken (N685).** A strategy Entry that ends refused at send:
   - notes its cycle (`strategy_cycle.note`) "Decided, not taken: the buy 4 COIN was refused when
     sent. <reason>. The run decides again at its next Entry check." The note shows on the cycle in
     the run's Rejected lists;
   - opens one `entry_not_taken` incident for the run (subject = the order, so each refusal is its
     own incident), naming what the run meant to do and the broker's reason, linked to the
     strategy's execution page. Its notice replaces the order's own "could not be sent" notice, so
     the person gets one notice, not two. It pauses nothing;
   - is listed among the built-in rules in Settings › Rules.
     Exits and safety closes refused at send keep their own handling (they are judged again).

## Consequences

- A staggered collision (another run's order from an earlier decision still working) costs a few
  minutes, not a day. On Dec 10 the buy would have gone at the pass after 9:32:08.
- A refusal that never clears (an opposite resting limit that does not fill) still ends the Entry,
  but loudly: an incident and a cycle note.
- Migration 0168 adds `entry_not_taken` to `execution_incident_kind`.
- The fake Alpaca has a `washTrades` option that refuses as Alpaca does; tests use it
  (`apps/worker/test/wash-trades.test.ts`).
