# ADR 0133: Position timeline on back test results

- **Status:** accepted. Phase 1 (options processes) built; Phase 2 (rules and state-machine back
  tests) to follow as its own PR.
- **Date:** 2026-11-30
- **Design refs:** N451 (Phase 1), N452 (Phase 2, reserved); O310 to O312; no migration for
  Phase 1. "Backtest position timeline, brief v0.1" (Muse for Yong, 2026-11-30), Claude's review
  (Drive, 2026-11-30, "agree with changes"), accepted by Yong the same day with v0.2 and a go for
  Phase 1.

## Context

A back test result shows the equity curve, the fills and, for a process, the sales, share trades
and moves, but never what the strategy held after a given transaction. Rebuilding that from the
sales table loses the marks of the day, partly filled sets and the cash held against sold
positions, which exist only during the run.

## Decision

- **Recorded in the engine (§4).** The process engine takes a snapshot right after each fill's
  whole book change: an open, `closeHolding` (after the contract leaves the book, not inside
  `recordFill`), `moveShares` (Asset orders, assignments and call-aways). Values are copied as
  strings, so a later event never rewrites a row. Stored as `result.process.timeline`; older runs
  have none and the section does not render.
- **One row per recorded fill (O310).** `timeline.length === fills.length`, in the same order. An
  assignment or call-away is one row: the engine records only the share fill, with the contract's
  removal in the same step. A worthless expiry is a fill at 0.
- **Snapshot.** `cash` is all the book's cash, premiums included; `reserved` is the part of it held
  against open sold positions, as the decision step earmarks it (short puts outside sold sets at
  strike × 100, `wheelCash`; each sold set at `soldSetReserve`); `free = cash − reserved`;
  `equity = cash + holdings at their marks`. Reserved is never added to cash (O311). Contracts are
  marked at their last close up to that day (their open price before they first trade), shares at
  the underlying's close: the equity curve's marks, so a date's last row equals that date's equity
  point. `exposure` is the equity curve's gross exposure.
- **Sold sets are one order (O292).** While a sold set's legs fill at one open, every row carries
  the whole set's reserve; the order closing a set releases it from its first leg. A lone short
  leg never shows a naked put's reserve for an instant that does not exist.
- **Row.** `seq`, `on`, `kind` (open, close with `reason` closedEarly or rolled, expired, assigned,
  called_away, asset_buy, asset_sell), `block`, `text` in the sales table's words, `change`
  (label, symbol, signed quantity change, price per share, signed cash effect with fees; slippage
  is in the price), `after`.
- **Display.** A Positions section after Process: Date, What happened, Cash after, Position after
  (plain words: "100 SPY shares · short 1 SPY 771 call", or "Flat"), Equity after. A row opens to
  every holding's quantity, cost, mark and value, the reserved and free cash and the exposure.
  50 rows at a time.
- **Phase 1 first (O312).** Phase 2 needs a `carry` amount on each row for daily borrow charges
  (the rules engine moves cash without a fill) and paged storage like back test trades, since a
  5-minute group run can have tens of thousands of fills; that likely needs a migration.

## Consequences

- Each process back test test checks the rules: one row per fill, cash continuous from the
  starting capital, each date's last row equal to its equity point. Trades, equity and metrics are
  unchanged: every earlier process test passes as it was.
- A rule like the brief's "the last row equals the final equity" holds only when nothing moves
  after the last transaction; the date-by-date rule is the one checked.

## Phase 2: rules and state-machine runs (N452)

- **Recorded in each engine.** The rules engine snapshots inside `applyFill`, its one fill path;
  the state-machine engine after each fill at the open. Rows have `kind: 'fill'`, the leg (or
  phase) and side in words ("Entry: bought 100 SPY at $500"), and the same `after` as Phase 1:
  `reserved` is 0 (these engines earmark nothing), so `free` equals `cash`. Holdings are marked
  where the equity curve marks them (the rules engine at the bar's close, the state machine at
  the close of a bar ending at that step, else its last close), so on daily runs a date's last
  row matches the equity point in holdings and gross exposure; only cash can move after it.
  Average cost: adding to a side averages, reducing keeps it, crossing through zero starts again
  at the fill price.
- **Carry.** The rules engine charges borrow on short shares at the session close with no fill.
  The next row carries that cash as `carry`, so `after.cash = previous after.cash + carry +
change.cashEffect` holds on every row. A row shows it as "after borrow fees since the previous
  transaction".
- **Paged storage.** The engine's `timeline` is not kept on the result. `completeRun` stores it in
  the Research Store's `backtest_position_page` (50 rows a page, `TIMELINE_PAGE_ROWS`), in the
  same step as the run's trades, and keeps `timelineRows` on the result. Core migration 0130 adds
  the table to Core (for stores that have not moved, RLS on), the purge and the research move;
  Research Store migration 0002 adds it there. The companion export leaves it out like trades.
- **Reading.** `GET /api/v1/backtests/{runId}/positions?page=N` returns `{page, pages, rows}`
  after Core confirms the run is the member's. The Positions section, after Cycles (rules) or
  States (state machine), reads page 0 and then a page per "Show more". Runs from before this
  have no `timelineRows`, and the section does not render.
- **Checks.** Every corpus fixture and every small state-machine run checks the rules: one row
  per fill with its symbol and quantity, cash continuous with carry, free = cash − reserved and,
  on daily runs, each date's last row equal to its equity point in holdings and exposure. The
  corpus hashes ignore the timeline, so trades, equity and metrics are unchanged.

## Amendment (N459, 2026-11-30): the end of the test

A cycle still open when the test ended is valued at each holding's last close, but neither the
cycle card nor the Positions table showed that close, so its P/L could only be backed out of the
final equity. Now:

- **Cycle detail.** The rules engine stores `end` (quantity, mark, the mark's bar end, value) on
  each instrument of an open cycle's `CycleDetail`. The card says "Open: 36 SPY valued at
  $728.86, the Nov 27, 1:00 PM close: $26,238.96 market value", the legs table's Exit column
  shows the close, and the cycles list shows "Valued" under "In". Runs from before this rebuild
  it from the instrument's stored net P/L less the cash its fills moved (a short's borrow is
  not in the fills, so its mark may be slightly off).
- **End-of-test row.** The rules and state-machine engines store `result.endBook` when the book
  still holds something: the final equity point's cash, equity and exposure and each holding at
  its last close, dated the last test day. It is not a timeline row (rows stay one per fill) and
  the corpus hashes ignore it. The Positions table shows it last, once every fill's row is
  loaded. Older runs rebuild it from the last row's holdings and the final equity point; a lone
  holding's mark is the final net exposure over its quantity, several holdings show no
  per-holding mark.
- **Rows at their date's close.** The engines marked each fill row at the latest close they had
  when the fill happened, which for a fill at the open is the previous session's close (S00041-ED:
  the Nov 23 open fill showed Nov 20's $718.75). A back test report reads on one date basis, so the
  Positions table now shows each row at its own date's close, the price the equity curve values
  that date at: value = quantity × mark and equity = cash + value on every row, and a date's last
  row equals its equity point. The engines store the date's close beside the original mark
  (`dayMark`, `dayValue`, `after.dayEquity`, `after.dayExposure`; `dayMarkOn` when the date had
  no close in the run's data, which the table shows as "<date> close"). Stored figures, the
  original `mark` and every P/L are unchanged; the corpus hashes ignore the timeline. Older runs
  are revalued in the browser (`markRows`) from the equity curve where the date's book held one
  stock; otherwise the row keeps its fill-time mark, labelled "close when filled". Process runs
  already mark at the date's close and are shown as before.
