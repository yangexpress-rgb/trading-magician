# ADR 0219: An options block's minimum net credit, judged on the mids live and on the fill in back tests

- **Status:** accepted
- **Date:** 2026-12-22
- **Design refs:** N805; design doc §8.15. Builds on ADR 0145 (the net floor N507/N569, the walk
  N574, the single sold walk N648).

## Context

A multi-leg options block entered whenever its entry conditions passed, whatever its net price. A
paper run already refuses a credit set whose net at the mids is under the automatic floor (the
larger of $0.10 and 20% of its width, 10% of the widest width for two or more spreads), but a back
test had no net check at all. In the December put-credit-spread campaign, S00235's cycle of May 29,
2026 (SPY −740P / +739P, one dollar wide) opened as a $30.15 debit: each leg filled at the next
morning's price and together they paid to enter. The put condors (S00476, S00481–S00483) carry the
same risk: their rule is that the debit spread must cost less than the credit received.

## Decision

Yong's decisions on the P0 report (2026-12-22, D1–D6):

1. **The setting.** The block's `minCredit` (N648), now open to any options block that sells a
   leg: "only enter if the package nets at least $X credit", dollars a set (one contract of each
   leg; for a single sold option, dollars a contract as before). $0.00 is allowed and refuses any
   debit. Unset is today's behaviour. A block that sells nothing refuses it (`process_min_credit`).
2. **Live (paper).** At the decision, the set's net at the mids (the quotes already read for its
   reserve) is judged against the minimum, and the reading is one of the decision's Why lines, as
   the IV gate's is. Under it, nothing is sent: a row is recorded with code `option_min_credit` and
   the reading, retried within the morning like the net floor, and **never counted** toward the
   rejections-in-a-row pause or announced (D4). Sent, the set's floor is the higher of the automatic
   floor and the minimum (per share, the minimum ÷ 100 rounded up to the cent), so its walk never
   goes under either; the order's `net` record carries `minCredit` when the minimum set it. A single
   sold option's refusal under its minimum credit moves from `option_net_floor` to
   `option_min_credit`, so it is no longer counted either.
3. **Back tests (D1).** There are no quotes. A sold set is judged on its own fill prices (the first
   30 minutes' trade VWAP, or the open, after slippage) when it would fill, as a limit at that credit
   would be. Under it, nothing of the set fills; the morning is recorded as a skipped day with the
   reason and the net, and the block decides again at that day's close. A single sold option is
   judged on its own fill price the same way (D3: strategies that already set it get it in back
   tests too; on staging at the time, no strategy had one set). The run records each skip in
   `process.minCredit.skips` (day, block, net, minimum) and an Assumptions line says how it is
   judged and how many entries it refused.
4. **Not changed.** Exits, leg selection and fill models. The automatic floor itself, and its
   absence from back tests. Runs of blocks without the setting give the same figures as before.

## Consequences

- The two paths judge one rule on different prices: the mids before sending live, the fill after
  slippage in a back test. Fill prices are known only after the first 30 minutes, about when a run
  with a 10:00 check decides, so the back test does not look further ahead than paper does.
- Skipping a morning frees the unit, which re-enters on a later day: cycles after a skip can shift.
- A sold set without a wing (a strangle) gets a floor once it sets a minimum, so its entry walks to
  it as a credit set with a wing does.
