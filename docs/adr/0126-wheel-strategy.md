# ADR 0126: The Wheel strategy, run positions and strategy types

- **Status:** accepted (W1, W2 and W3 built; A3 waits for Yong's "switch on"); amended by ADR 0127 (the Wheel is the preset of an options process); O276 wording superseded by ADR 0169 (state machines count; "the only run trading its stock")
- **Date:** 2026-11-29
- **Design refs:** N409 to N413 (W1), N402 to N406 (W2), N407 and N408 (W3);
  O270 to O281;
  migration 0124 (W1), migration 0125 (W3). Yong's brief "The Wheel as One
  Automated Strategy" v0.5, reviewed 2026-11-29; review accepted by Yong the same day
  ("Adopt the proposed defaults O270–O279 … Proceed with W1 (positions + strategy types) as
  its own PR; I will review it before W2 starts").

## Context

The brief asks for a Wheel strategy (sell puts, take assignment, sell covered calls against
the shares, repeat) planned from the run's own book. Two parts of it apply to every
strategy and are built first, as W1: what each run holds (§11) and a strategy type that
Lab, Performance and Orders can group and filter by (§12).

Performance already values each run's holdings in `book_valuation`, but nothing showed a
run's positions as a whole, with cash and equity, and the Lab list said nothing about what a
running strategy holds.

## Decision (W1, built)

- **Positions on the strategy page (N409).** Every active or paused run gets a Positions
  card: one row per holding with quantity, average cost from the run's own fills, the
  latest mark, market value, unrealized P/L and its share of equity; then cash and total
  equity. Cash is the run's starting capital (ADR 0125) plus the cash its fills moved.
  Marks are the latest `book_valuation` per instrument, the same ones Performance uses, so
  total equity less starting capital equals the run's net P/L on Performance (O278). A
  holding with no mark is flagged "No current price" and left out of the total, never
  counted as zero; a stale mark shows its time. Code: `packages/db/src/run-positions.ts`
  (`runPositions`), `apps/web/components/strategy/positions-section.tsx`.
- **Holdings line on the Lab list (N410).** Each active or paused run shows chips of what it
  holds ("SPY ×100", "SPY 743 put ×−1") and its cash, from `runHoldings` in the same file.
  No marks are needed there.
- **Covering N calls (N411).** A share holding with short calls on the same underlying in
  the same run shows "Covering N calls", N = min(shares ÷ 100 rounded down, short calls).
- **Strategy category (N412, O279).** `strategy.category` and `strategy_version.category`
  (`options` or `stock_etf`, default `stock_etf`) are derived from the definition by
  `strategyCategory` in `@tm/domain`: any option leg or option exit rule makes it
  `options`; a state machine is `stock_etf`. Written on create, on every version and on
  every draft save. Migration 0124 backfills existing rows with a SQL copy of the same rule
  (the immutability trigger on versions is lifted only for the backfill); a test checks the
  SQL copy and the TypeScript rule agree on every stored row. Orders and Performance filter
  by the category of the version that placed the order, so a strategy that changes type
  keeps its history where it was.
- **Type tag and filters (N413).** The Lab list has a pinned Type filter and a sortable Type
  column after Name (N414, which replaced the tag beside each name); the strategy header shows the tag; Performance has a Type filter, a Type column in
  Contribution by strategy and a Contribution by type table, and its Open positions follow the Type and Version filters like every other section (each position carries its run's version and type; fixed after Yong's W1 review, T4); Orders has a Type filter that
  also narrows Strategies on paper. Back test lists are not filtered yet (they live on the
  strategy page, which already has one type).

## Decision (W2, built)

- **The Wheel definition (N402).** `definition.wheel` = {units, costFloor}; the Entry holds
  two sold option legs on one underlying and account, the put (Block 1) and the call
  (Block 2); no conditions, no exit legs, no entry groups. `checkWheel` in
  `packages/domain/src/strategy/wheel.ts` checks that shape and skips the combo and
  covered-size rules a single sold leg would otherwise fail (`WHEEL_SKIPPED_CODES`). New
  Wheels get the G7 limits from the latest recorded close.
- **The planner (N403, N404).** `planWheel` reads the run's book: calls for uncovered
  lots, puts only with no shares, as many as cash available (O272) covers, up to U. The
  cost floor raises the call's strike in the resolver (`strikeFloor`). F1 to F5 and F9
  are domain fixtures, F6 to F8 worker ones; A4 is a property over random books.
- **The worker (N405, N406).** `apps/worker/src/wheel-runtime.ts` runs from `planPass`
  after the equity limits: once a trading day, it rolls only when set, then sells calls,
  then puts, and records `runtime.wheel_decision`. It waits while an assignment is
  unconfirmed (W3 adds the next-session pause, O275). Expired Wheel shorts settle at 0;
  assignment and called-away settle into the run's own cycle. A covered call that adds no
  exposure passes an exposure limit the shares already exceed (options orders only, so
  stock orders keep A1's byte-identical check). Start refuses a second share-holding run
  on the same underlying and account (O276).
- **The Lab.** "A Wheel (options)" in New strategy (only while the server trades options);
  the Wheel form (`apps/web/components/strategy/wheel-editor.tsx`) replaces Entry and Exit;
  the Start dialog shows the capital warning.
- **U is per version (O280, proposed).**

## Decision (W3, built)

- **Wheel sales (N407).** `wheel_sale` (migration 0125, tenant rows under RLS) holds one
  row per sell-to-open order of a Wheel run: contract, contracts, premium net of fees,
  status (open, expired, assigned, called away, bought back, superseded), the broker's
  confirmation (none, awaiting, confirmed, superseded), the buy-back cost, and for a
  call-away the shares' average cost and the share leg. `wheelSalesFromFills` in
  `packages/domain/src/strategy/wheel-sales.ts` rebuilds them from the run's fills (closing
  buys take the oldest open sale of the contract first; the fill kind says what became of
  it), and `syncWheelSales` in `packages/db/src/wheel-sales.ts` writes them every pass, so
  they always agree with the book. Confirmation only moves forward.
- **Unconfirmed assignment (O275).** A Wheel keeps looking for the broker's record every
  half hour from the morning after. Still missing once the next full session has closed,
  it opens a reconciliation incident, pauses the run and marks the sale superseded
  (`options.assignment_superseded` audit). That pause never lifts itself (N301 skips it);
  a person resumes. Until then the run sells nothing.
- **Notifications (G9).** `option_assigned` and `option_called_away`, once per sale, keyed
  to it (`wheel_sale:<id>`, plus `notified_at`), naming the strike and, for a call-away, the
  share leg. Both can be muted.
- **Attribution (N408).** `wheelAttribution`: put premium, call premium, buy-backs and the
  share leg, and their sum, the run's realised result. The strategy page's "Wheel sales"
  section shows it with the latest decision (facts and Why lines) and every sale
  (`apps/web/components/strategy/wheel-sales-section.tsx`).
- **Limits with headroom (O281, Yong 2026-11-29).** The suggested order and exposure
  limits are U × latest close × 100 × 1.1, rounded up to $1,000, so normal price drift
  doesn't refuse a sale.
- **U per run (O280, confirmed by Yong 2026-11-29).** The Wheel form and the Stop dialog say
  that a restarted Wheel is a new run with an empty book, that the stopped run keeps its
  holdings, and that units are best changed while the Wheel is flat.

## Decision (adopted earlier, for reference)

- **One long-lived cycle per Wheel run;** each put or call sold is a wheel sale record
  (`wheel_sale`, migration 0125) with status and confirmation state.
- **Decides once per trading day** at the Entry check time.
- **Roll default is "no roll" (O270);** short legs are held through expiry, so the
  expiry-day close and the day-early near-money close skip Wheel legs (O271). Alpaca's own
  expiry-day handling is checked in A12 and A3.
- **Cash available (O272)** = starting capital + book cash − strike × 100 × contracts for
  each open short put − the cash working orders hold.
- **Risk defaults (O273):** no daily loss limit; maximum strategy exposure and maximum
  order size = U × put strike estimate × 100, shown and editable; strategy trailing stop
  off.
- **Fixtures (O274):** F3 floor-off strike 714, share leg −$1,600; F4 on different strikes
  or expiries; F5 gains a second-cycle step; F8 and F9 added.
- **Unconfirmed assignment (O275):** still missing after the next full session raises a
  reconciliation incident, pauses the run and marks the sale "superseded".
- **One share-holding run per underlying per account (O276).**
- **No dividend watch for Wheels (O277).**
- **Cost-floor strike** is the lowest listed strike at or above max(rule strike, basis);
  none listed means no call that day, with a Why line.
- **Notifications** `option_assigned` and `option_called_away`, once per sale.

## Consequences

- W1 changes no trading behaviour. Migration 0124 adds two columns with a default and a
  check, and backfills them. Migration 0125 adds `wheel_sale` and two notification kinds.
- The paper check A3 waits for Yong's "switch on" after A12 is cleaned up.
