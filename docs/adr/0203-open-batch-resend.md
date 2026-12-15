# ADR 0203: Resend once what the open leaves of a batch order

- **Status:** accepted
- **Date:** 2026-12-15
- **Design refs:** N733. Yong's retry brief v0.1 (Drive, 2026-12-15), the P0 mechanism report and
  Yong's P1 decisions of 2026-12-15 (1–6). Builds on ADR 0189 (open batch, N686) and ADR 0188
  (wash-trade wait, N685).

## Context

Alpaca paper ends a market-on-open (`opg`) order about 30 seconds after the open with whatever
it filled by then, and stamps the expiry late. On Dec 14 and 15 2026, nine opg orders from the
open batch filled nothing after +30 s (BX filled 2 of 4 at +20.6 s). The app sent no cancel and
had no timeout: when such an Exit expired, the cycle re-armed its Exit for the next daily close
(`exit_incomplete`) without any audit, notification or incident, because expiries are left out of
order notifications. A netted Entry booked short was only noted "Decided, not taken".

## Decision

1. **Trigger.** A run's order held for the account's open batch whose broker order ended
   **expired or canceled** short of its quantity. One-way orders count only when sent on their own
   as market-on-open (an `open_batch_at_open` line marks them). Nothing else starts a resend.
2. **Timing.** One-way orders resend as soon as the app has the end and the broker's own view of
   the order agrees; not known by **9:45 AM ET**, nothing is resent. Netted orders resend right
   after their batch is booked, each run its own remainder exactly as the booking allocated the net
   order's fill (decision 1); a batch not booked by **10:00 AM ET** is never resent.
3. **Sizing.** From the broker's own filled count, read with `BrokerAdapter.orderSnapshot` (Alpaca
   `GET /v2/orders/{id}`): the resend is the order's quantity less the broker-confirmed fill and
   never exceeds what the broker confirms unfilled (for a net order, its unfilled quantity). If the
   broker's count differs from what the app recorded or booked, nothing is resent.
4. **The order.** One market day order through the normal order path (sizing replaced by the
   resend quantity, risk checks unchanged), same run and cycle: an Exit as the next Exit round
   (the round the planner has just re-armed), an Entry as the next Entry batch (an Entry booked none
   no longer aborts its cycle). Other legs of that round or batch are left out.
5. **One try.** One resend per order. A refusal as a potential wash trade is not the try: the
   resend waits up to 15 minutes as any order does (N685). If the resend ends short, fails or is
   refused, nothing more is sent.
6. **Telling.** Every miss opens one `open_batch_miss` incident on the owning run (migration 0172,
   built-in rule, notification as `order_canceled`), whether or not the resend recovers it,
   including a fill and an end recorded in one step. It closes on its own when the resend fills;
   if the resend falls short, its history says so and the run is told again. The order timeline
   carries the chain (`open_batch_resend`, `open_batch_resend_of`, `open_batch_no_resend`,
   `open_batch_resend_done`).
7. **Late fill.** If a one-way order already resent reports more filled, the resend is canceled
   where still working and the incident says so. A netted order is checked against the broker
   at the resend (it must be ended with the booked fill).

Back tests are untouched; options paths are out of scope.

## Consequences

- A paper Exit the open leaves short closes in the same morning instead of waiting a day, and the
  run always hears of it. On live trading, where opg orders take part in the auction, misses are
  rare and the same path applies.
- A resent Entry counts as an Entry batch, so it uses one step of a pyramiding cap.
- The test fake can now end opg orders 30 s after the open with a set fill (`opgCutoff`).
