# ADR 0189: The account's open batch — net opposite orders at the open, book each run internally

- **Status:** accepted
- **Date:** 2026-12-10
- **Design refs:** Yong's note "O-049: net same-window orders at the account level (decision
  made)" (2026-12-10), requirements 1–5 and acceptance; Yong's card the same day: the netted batch
  goes to Alpaca at 9:28 AM ET as market-on-open orders, entry collars checked on a 9:28 pre-open
  quote. Mechanism report v2 (Drive, 2026-12-10). N686. Builds on ADR 0188 (requirements 6–7).

## Context

Several runs trade one Alpaca paper account. Alpaca keeps one net position per symbol and refuses a
new order while an opposite-side order in the symbol is working anywhere on the account (its
wash-trade protection, ADR 0188). On Dec 10 S00038-SD (sell 52 COIN) and S00112-SD (sell 5 COIN)
had Exits sent at the Dec 9 4:05 PM check and working overnight; S00039-SD's Entry (buy 4 COIN),
decided at the same check, was released at 9:30:21 and refused.

Before this ADR nothing batched orders across runs: each run's pass sent its own orders through
`submit()` one by one. Exits decided while closed went at once (Alpaca held them overnight);
opening market Entries waited for a session price (N459) and, with a collar, went at about
9:30:20 (N325).

## Decision

1. **Held for the batch.** On an Alpaca paper account, a strategy market order (day, regular
   session, stocks and ETFs, no options or combos) decided while the market is closed is recorded
   and held in the app with an `open_batch_held` note naming its session, instead of being sent.
   This covers Exits decided at the 4:05 PM check.
2. **Entries join before the open.** Between 9:20 and 9:27 AM ET, an opening market Entry waiting
   for a session price (N459) is recorded on the pre-open price when another run's opposite order
   in the same symbol is held for the account's batch. It is sized and risk-checked there, by its
   own run's rules, and held too (`joined`). An Entry with no opposite order held keeps today's
   path (N459, N325).
3. **The batch at 9:27 AM ET.** The first pass at or after 9:27 for any run on the account puts the
   account's batch together (one `open_batch` row per account and session; runs share a
   per-person lock, so only one pass does it). A joined Entry with a collar is checked against a
   fresh pre-open quote; past its collar it is canceled and left out. For each symbol where held
   orders go both ways, one `open_batch_order` is recorded with its members: the net
   (|buys − sells|) goes to Alpaca as one market-on-open order (`time_in_force: opg`, taken until
   9:28 AM ET; a day market order after that). When buys and sells cancel out, no order is sent.
   A symbol traded one way only is released: each run sends its own order, market-on-open too.
4. **One price, booked internally.** When the net order has ended, every member is booked at one
   price through the normal broker-update path (source `app`, fill id `tmb:…`, no broker order id):
   the net order's average fill price; or, when nothing was sent or the net order filled nothing,
   the opening price (the session's first 5-minute bar from the account's feed, which opens at the
   official opening auction where Alpaca has it, ADR 0182; after 15 minutes without it, the first
   in-session price). The smaller side is booked in full against the larger; the larger side gets
   what crossed plus what the net order filled, oldest order first. What a member did not get is
   canceled on its record with the reason; an Entry that got nothing is "Decided, not taken"
   (ADR 0188). The fills feed the cycle's entry price, cost basis, gain % and Exit checks like
   any broker fill.
5. **Tie-out.** Members' signed bookings always add up to the net order's signed fill; each batch
   order stores both (`tie_out`) and the worker logs an error if they differ. Reconciliation counts
   a working net order as in flight; an update for a net order's client id is routed to it, never
   an "unknown order". A netted order's cancel is not taken until it is booked (the net would be
   the wrong size).
6. **Risk.** Each run's own checks run unchanged when its order is recorded. The net is never
   larger than any side's gross, so no account-level check needs the net; buying power was
   already checked per order.
7. **On the record.** The order's timeline says it was held, then "Netted in the account's open
   batch against S00112-SD's and S00038-SD's orders: the net, sell 53 COIN, went to Alpaca as one
   market-on-open order", then "Filled internally against … at the open, at $X". Its Broker order
   row says "None: filled internally at the open (the account's net order is …)".

## Consequences

- Dec 10 under these rules: S00038 sell 52 and S00112 sell 5 are held; S00039's buy 4 joins at
  9:20 against them; at 9:27 one market-on-open sell of 53 COIN goes; all three book at its fill
  price; S00039 holds 4, S00038 and S00112 are flat; the account's COIN position falls by 53.
- Exits decided at the close now fill in the opening auction instead of as market orders at the
  open. Orders on other brokers and live accounts are unchanged.
- Staggered collisions in the session (an order decided while an opposite one works) are still
  met by ADR 0188's bounded wait and its "Decided, not taken" floor.
- v1 limits: market orders only (limits with different prices do not net); options and combos are
  never batched; two opposite opening Entries with no held order do not join each other.
