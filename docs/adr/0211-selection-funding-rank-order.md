# ADR 0211: Selection picks funded in rank order; the rest are met, not funded

- **Status:** accepted
- **Date:** 2026-12-18
- **Design refs:** N764 (O-042, Yong 2026-12-18). Builds on N763 (ADR 0138 amended: a waiting
  leg holds its cash), N728 / ADR 0202 (opening orders not yet filled count against buying power)
  and N750 (Entry checks on the strategy execution page).

## Context

On Dec 17 S00112 filled 4 of 25 triggered Selection entries and S00163 filled 7 of 12. The rest
were refused "Risk check failed: buying_power" at the open. The arithmetic was expected:
fixed-dollar $500 picks against about $2,000 of cash. But the refusals read as failures, the
close opened a cycle and an "Entry triggered" notice for every pick, and a late-printing
higher-ranked pick let lower ranks take its cash (fixed by N763). Yong asked that the close fund
picks in rank order and record the rest as "Met, not funded", in paper and in the back test.

## Decision

1. **At the close (paper).** A Selection pass decides its rotations, gives the held cycles their
   pass (so this close's exits free their cash), and only then funds its new picks. The room is
   `min(equity, Maximum strategy exposure) − (gross − closing + pending)`. Each pick is sized at
   the price its order would be checked at and funded greedily in rank order
   (`fundInRankOrder`, `@tm/domain`): a pick that doesn't fit is met, not funded, and a later,
   cheaper pick may still fit. A pick whose cost can't be known at the close (ATR sizing, no
   quote) is passed on to the order's own check.
2. **Met, not funded.** Such a pick gets no cycle, no order and no "Entry triggered" notice. The
   Entry check (trigger event) stores `detail.funding = { funded, notFunded }` with each pick's
   rank, what it needed and what was left. The pass counts as having acted when a pick was funded
   or a holding rotated out.
3. **At the open (paper).** A Selection buy that the open's re-decide (N459) finds over buying
   power or the exposure room is labelled the same way, not rejected: nothing is recorded or
   sent, its cycle ends aborted with `state.notFunded = { when: 'open', needed, left }`, and Entry
   checks moves it from funded to met, not funded.
4. **No cash buffer** (Yong). Picks are fixed-dollar; a buffer would strand cash in a $5,000 book.
   The occasional miss on the last pick at the open is accepted and labelled as in 3.
5. **Not in the notice** (Yong). Not-funded picks are not counted in "Entry triggered"; Entry
   checks is where they belong.
6. **Back test.** New cycles are placed in rank order after the held cycles on the same bar, so
   the order's own risk check is the same greedy cut. A Selection entry refused for buying power
   or exposure there is met, not funded: its cycle is dropped after the bar, later cycles are
   numbered on without a gap, the round lists it under `notFunded`, and its member Entry check
   gets outcome `not_funded` (not counted as fired). An entry that nothing fits for at the fill
   ends with reason `not_funded`, its cycle aborted, as paper does at the open.

## Consequences

- No more buying-power rejections for Selection buys in paper; the strategy's Entry checks shows
  "Funded N of M new picks in rank order; K met, not funded" with each pick's needed and left.
- Live and back test fund the same subset at the same rank order.
- The Entry trigger event is written after the held cycles' pass on Selection closes, because
  `trigger_event` is insert-only for the app role.
