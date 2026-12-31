# ADR 0243: TradeStation safeguards, part 1: the owner's own holdings, cash only, held sends

- **Status:** accepted (2026-12-31). Step 4 (part 1) of the agreed TradeStation design (v5, Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT), with the owner's addition of 17:57 NY Dec 30 (the live account may hold his own stocks, ETFs or options) and his choice that runs may trade a symbol he also holds.
- **Date:** 2026-12-31
- **Design refs:** N960. Builds on ADR 0242 (send records).

## Context

The TradeStation account is funded by a transfer and may hold the owner's own positions. It is a margin account, but the app must never borrow. ADR 0242 left a send whose answer was lost, and that no TradeStation order matched, held with no way out.

## Decision

1. **Held outside the app.** On a TradeStation account (`outsideHoldingsAllowed`), the broker holding more of a symbol than the app's book is the owner's own: not a mismatch, never sold by a run, not counted in pilot caps. Only the broker holding _less_ than the app's book is a mismatch; the runs on it pause and nothing is fixed by itself. Alpaca accounts keep the exact rule.
2. **Sells stay within the run's book.** Unchanged rule (a run sells only what it holds); when the owner holds the same symbol, TradeStation's tax-lot method decides which lots go. The Settings page says so.
3. **Cash only, never buying power.** Before a buy leaves for a TradeStation account (not a dry run), the runtime reads the account: spendable = CashBalance − uncleared deposits − the app's other working buys (unfilled quantity × limit or reference price). A buy that costs more is refused at send with the figures; at or below zero nothing is spent. If the balance cannot be read, the buy waits for the next pass.
4. **Held sends.** A send still `sending` two minutes after it was written is a `held_send` mismatch: an unknown order, so every running run on the account pauses with an incident. The owner checks TradeStation and settles it on the Settings page: _placed_ (with TradeStation's order number, which must not be linked to another send) or _not placed_ (it may go again on the next pass). Each settlement is audited (`broker_send.released`).
5. **The owner's manual orders** stay listed with no client order id and are not reported as the app's (ADR 0242); they raise no incident.

## Consequences

- The owner can keep his own shares on the account; reconciliation stays quiet about them.
- A lost answer can no longer leave an account stuck: the owner settles it in the app.
- Not yet (part 2): the runaway breaker, price check, Studio-stale guard, password re-type for live actions, start-up matching in the live service, and the hold after live-path deploys.
