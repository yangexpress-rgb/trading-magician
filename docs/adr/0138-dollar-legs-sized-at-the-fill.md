# ADR 0138: Dollar-amount legs are sized at the fill price

- **Status:** accepted
- **Date:** 2026-11-30
- **Design refs:** N458; no migration. Asked for by Yong on 2026-11-30 after S00041-ED (VIX
  fear-buy SPY, 5-minute bars, Oct 27 – Nov 27, 2026): its "Buy $25,000 of SPY" leg was sized at the
  Friday Nov 20 close of $690.68 (36 shares, $24,864.48) and filled on Monday's open after a +4.92%
  gap at $724.6571, $26,087.66: 4.35% over the amount and over both $25,000 limits, with no warning.

## Context

The back test turned a dollar amount into shares once, at the decision, from the last close
(`sizeOrder`), and ran the pre-trade risk checks on that quantity at that price. The order then
waited for the next bar it could fill on (Monday's open, for a signal at Friday's close) and filled
the whole quantity at whatever that bar's price was. Nothing re-sized or re-checked it at the fill.

## Decision

At each fill of an opening stock order (`fitAtFill` in `packages/backtest/src/engine.ts`, after the
price collar, before the volume cap):

1. **Dollar-amount legs** (`quantity.type = 'notional'`): quantity = what is left of the amount ÷ the
   fill price (after slippage), in the leg's rounding (down by default) and lot size. On a first fill
   that is amount ÷ fill price; a later partial fill (volume cap) only spends what is left. The order
   can grow when the price gapped down, and shrinks when it gapped up.
2. **Limits at the fill**, every opening order whatever its quantity type: Maximum order size
   (amount filled so far + this fill ≤ the limit) and Maximum strategy exposure (gross value held,
   less cycles selling out on this bar, + this fill ≤ the limit), both at the fill price. The order is
   cut to the most that fits (warning `capped_at_fill`); when nothing fits, it is canceled
   (`risk_at_fill`, or `zero_quantity_at_fill` when the amount buys less than one share).
3. **Decision checks stay** as they were: the order is still sized and checked at the decision close,
   so an order that doesn't fit then is refused as before.
4. **Shown**: the order carries `sizedAtFill` {amount, decisionPrice, decisionQuantity, fillPrice,
   quantity, cappedBy, capLimit}; the cycle card's Execution lines and the back test's order list say
   "Sized at the fill: $25,000.00 ÷ $724.66 fill price = 34 shares (36 shares at the signal's $690.68
   close)" or "Cut to 34 shares from 36 … to stay within Maximum order size of $25,000.00".

Units and % of equity legs keep the quantity decided at the signal; only a limit cuts them. Buying
power is not re-checked at the fill (a 100% of equity leg can still fill past cash on a gap, as
before). Options orders and combos are unchanged. Closing orders are unchanged.

## Consequences

- S00041-ED's entry fills 34 shares at $724.6571 = $24,638.34.
- When the price barely moves the count is the same as before; it changes only when the move is
  worth a share or more of the amount, or the old count would have spent more than the amount.
  Corpus run #20 (two $5,000 legs) changes on purpose for this reason.
- Paper execution: see the amendment below (N459).

## Amendment, 2026-11-30: paper decides again at the open (N459)

Paper sized at the decision quote too, and an order decided while the market was closed was
recorded with that quantity and held for the open (ADR 0113). Order intents are append-only, so a
held order can't be resized. Yong chose (decision card, 2026-11-30) to decide such orders again at
the open instead:

- An opening market order (buy or sell short, regular hours, `waitsForSessionPrice`) decided while
  the regular session is closed is sized and checked as before; if a check refuses it, the refusal
  is recorded as before. If it passes, nothing is recorded: the leg stays due.
- On the first pass with a price from the session (`sampledInSessionAt`), the leg is decided again
  from that price: a dollar amount buys its shares at it, Maximum order size and Maximum strategy
  exposure (with the other entries waiting or working) are checked at it, and the order is sent at
  once, like an order decided in the session. An order that no longer fits is refused with the
  figures, visible on Orders.
- The staleness check is skipped while it waits and runs when it is decided on the session price.
- Nothing shows on Orders overnight for such an order. The release-snapshot collar (ADR 0113) now
  applies only to held orders recorded before this change; new ones are checked like in-session
  orders. Limit, stop and extended-hours orders, closing orders, and the Wheel, options-process and
  state-machine runtimes are unchanged.

## Amendment, 2026-12-04: a missing price waits, then is a recorded refusal (N577)

Fill-mechanics note Item 4 (Yong, 2026-12-04). One failed quote ask (a throttled feed, a timeout,
a symbol left out of a reply) skipped the leg for good with no record: S00038's cycles 10–20 on
Dec 3 lost their Entry to the redeploy's request burst while waiting for the open.

- **N577.** A leg with no price is never a silent skip. It waits for a later pass, as a leg waiting
  for the open does. Outside the regular session it waits without limit. In the session it is
  refused once it has had no price for 10 minutes (`NO_PRICE_WAIT_MS`), recorded as risk code
  `no_price` ("No price for DEMO-A from its feed for 10 minutes since 09:31 ET, so the order wasn't
  sent"). A run that pauses or stops while a leg waits (a missing price usually trips the
  feed-loss pause after a minute) records the same refusal ("No price for DEMO-A from its feed
  since 09:31 ET, and the run paused before one came, so …") instead of dropping the leg. A
  `no_price` refusal never counts toward the rejections-in-a-row pause (`UNCOUNTED_RISK_CODES`);
  the feed watch already covers the feed itself.

## Amendment, 2026-12-17: a waiting leg holds its cash in the session (N763)

O-042 (Yong, 2026-12-17). At the 9:30 open S00112's rank-2 and rank-3 picks (ACN, LEN) had no
regular-session trade yet, so they waited without recording anything, and ranks 4 to 6 used the
cash first; ACN and LEN were refused for buying power 20 seconds later.

- **N763.** Once the regular session is open, an opening leg that passes its checks but still
  waits for its first session price adds its estimated notional (quantity at the latest quote) to
  the pass's pending opening total, as a recorded order does. Later legs of the same pass, in cycle
  (rank) order, are checked against what is left. Nothing is held outside the session, and nothing
  is recorded for the waiting leg; the hold lasts only for that pass.
