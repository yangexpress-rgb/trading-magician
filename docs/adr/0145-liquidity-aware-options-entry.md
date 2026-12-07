# ADR 0145: Liquidity-aware options entry

- **Status:** accepted
- **Date:** 2026-12-02
- **Design refs:** N506 to N512; migration 0139. Muse's design note v0.2 "Options entry path:
  make it liquidity-aware" (2026-12-02, scope confirmed by Yong), which folds in Claude's review of
  v0.1. Amends ADR 0123 (options budget), ADR 0129 (sold sets) and ADR 0142 (quote retries).

## Context

On Dec 2 two of three options failures were the app's own options request budget (40 a minute,
refused at once when full): S00108's 10:00 "no contract list" and S00085's 10:30 retry, whose
wing list request was refused. Neither left an order row, so the N480 retry rule found nothing and
closed the day. S00085's EEM put spread was refused on its wing's own spread (146% of mid) although
the set was a $0.70 credit at the mids. S00101 (EFA) was wide across every strike on successive
reads, a structural fact that N480 would have retried, and counted, every morning. A process whose
one-order set close failed legged out through the wing, selling it alone into its own market.

## Decision

1. **P0, the budget (N506).** The mechanism chosen is _sharing plus a recorded deferral_:
   - Quotes asked by any run on an account carry, in the same request, the account's other
     contracts asked for in the last 10 minutes whose 15-second quote is due (up to 100 a request),
     so the runs deciding at 10:00 share requests instead of spending one each.
   - A contract list is fetched with a band of at least 50% around the price, so every leg of a
     set (and the next pass) reads one cached list.
   - A request the budget refuses is noted on the pass. A decision that met one and could not
     complete is written as a refused row `option_deferred` in the same list as refusals (never
     announced, never counted toward the pause) and goes again on the next pass a minute later
     (`BUDGET_RETRY_SEC` 60), at most 20 times a day, inside the session. Queueing inside the budget
     was not chosen: an options request never waits, so one run's pass can't hold back the others'.
2. **P1, combos on their net (N507).** A sold set's wing (a bought leg further out of the money than
   a sold leg of the same right) needs only a fresh two-sided quote: its spread % neither refuses
   the set nor swaps its strike (N478 no longer moves a wing). The sold legs keep the 30% test. A
   credit set must be at least its **floor, max($0.10, 20% of its width)** credit at the mids, or it
   is refused `option_net_floor` with the net, floor and width in words. The one re-price never
   goes under the floor; below it the order cancels unfilled, as before.
3. **P1, the exit rule (N508).** After a failed one-order set close, the close path buys back only
   the short legs. A long wing left alone is sold only once its quote passes the gate, or on its
   expiry day (from 15:00 ET) while it has a bid, so it is never exercised; otherwise it expires.
4. **P2, the expiry step (N509).** When the earlier read of the day was wide across the whole band
   (step 5), the pick may step to a later expiry: at most two tried, never under the rule's minimum
   DTE, at most target + 21 days, the monthly first, then the nearest to the target. The first one
   with a tradeable strike is placed and `expiryStep` (from, to, why) is recorded on the order. A
   transient failure never steps.
5. **P3, structural sit-outs (N510).** Transient failures (quote missing, no pick, a budget
   deferral, the net floor) retry at the 30-minute bars until 12:00 ET as in N480; a no-pick is now
   a refused row `option_no_pick` (listed, not announced, not counted). A read is structural when
   the pick and every strike of its band had a two-sided quote that was not tradeable: wider than
   the limit or older than the age limit. (Amended 2026-12-02 at Yong's word, after S00101's Dec 2
   11:30 and 12:00 refusals: Alpaca's indicative feed keeps an illiquid strike's quote time
   minutes old, so a stale two-sided quote is as structural as a wide one. A missing quote stays
   transient.) Two structural reads at least 25 minutes apart (the retry bars, 30 minutes) make the day
   a **sit-out**: an `option_sit_out` row is written, the day is decided with no more retries, and
   none of that day's quote refusals count toward the repeated-rejects pause. Each run keeps its
   sit-out days (`wheel.sitOuts`); from the third, an `option_sit_outs` notification tells the
   person (once a day at most).
6. **P4, the Start warning (N511).** The live chain view keeps each contract's spread as a % of its
   mid (no bid or ask is stored). Starting an options process asks for its underlying's chain and,
   when every strike near the rule's pick on its target expiry is wider than the limit, the Start
   dialog warns in plain language. A warning only; it never blocks Start.
7. **P5, evidence and wording (N512).** Every leg's bid, ask and quote age is kept on its row and on
   a combo's detail, and the order drawer shows them, with the spread %, a strike swap, an expiry
   step and a set's net rule. The decision's Sales line (calls, puts, buys) counts only contracts
   actually sent, and an outcome list says how each row ended (sent, refused with its reason,
   deferred, sat out). The sizing lines speak as plan facts ("sized 1 put", "no put sized").

## Consequences

- No decision ends on the app's own budget: it ends as an order, a refusal with evidence, a
  recorded deferral that fires a minute later, or a sit-out.
- A structural day ends at its second wide read (11:00 for a 10:00 decision whose 10:00 and 10:30
  reads were wide). The note's check 5 replay (missing 10:00, wide 10:30) therefore ends at the
  11:00 read: 10:30 is the first wide read and 11:00 the second. No 11:30 or 12:00 retry follows.
- A plain (non-process) combo keeps its own close path (short legs first, Phase O2); the exit rule is for process sold sets,
  where the note found the problem. A broken set's own path (SS2) is unchanged.
- New notification kind `option_sit_outs` (migration 0139). No new column.

## Amendment, 2026-12-02: refused sets with an unpriced leg

A set whose leg fails the quote gate is refused before a net is worked out. Its order detail now
leaves out the net, net at the mids, max loss and buying power, and names the unpriced leg
(`combo.unpriced`); the order drawer says "not priced: … failed the quote check". Before this, the
missing leg counted as $0 in the net and max loss and buying power showed $0.00 (S00085's Dec 2
"net credit of 1.71" was the sold leg's mid alone). No order was ever sent at such a figure.

## Amendment, 2026-12-03: the pause waits for the morning's retries (N550)

The first live morning (Dec 3) paused S00101-SD and S00085-ED at their first 10:00 refusal. The
§8.6 counter (N480) counts refused decisions, a quote-refused day as one; Dec 1 and Dec 2 were
each one such day, so Dec 3's 10:00 refusal made three in a row and paused the run in the same
pass. The 10:30 retry, and with it the second read of the structural test, never ran: a paused run
plans nothing.

Now the pause check leaves out a day whose quote retries are still to run (`wheel.retry` for
today): its options quote-quality refusals and every leg of the decisions they belong to. The day
counts only once it is decided: an entry (nothing refused), a structural sit-out (never counted),
or the last retry refused (one rejection). Refusals of other kinds (capacity is still never
counted, N300; risk, broker and equity refusals) count as before, the same pass. The worker suite
replays Dec 3 for both runs (`process-amendment.test.ts`, `process-sold-sets.test.ts`); both
paused at 10:00 before this change.

Days refused before #368 were never classified, so they still count; a resume (by a person or the
N301 retry at the open) starts the count again, as before.

N551: a paused strategy's page now says what happens next: the N301 retry at the next open
(retry n of 2), the N283 resume once an outage clears, or that only a person can resume it.

## Amendment, 2026-12-04: the net floor by set structure (N569, N570)

Net floor note v0.1 (Dec 4). S00102-SD's SPY iron condor was refused three times on Dec 4 by the
net floor alone: credits of $2.39 to $2.43 against a $4.00 floor (20% of the $20 put spread's
width), with every leg fresh and 1 to 7% wide. A far out-of-the-money condor earns 7 to 14% of its
width, so under the 20% rule a correctly priced condor could never enter.

- **N569.** The floor keeps its form, max($0.10, percentage × width) of credit at the mids, with the
  percentage set by the set's structure: **20%** of the width for a single spread (one wing), and
  **10% of the widest constituent spread's width** for a set of two or more spreads (two or more
  wings, e.g. an iron condor). The refusal text names its basis ("10% of its widest spread $20.00
  width" or "20% of its $5.00 width"), and the order record keeps it (`net.pct`). Records from
  before N569 have no `pct` and read as 20%. The re-price ladder, the spread gate, the budget and
  pause accounting are unchanged.
- **N570.** A set refused with every leg priced (the net floor, a risk check) now keeps its true max
  loss and buying power, worked out at the mids. Before, they were only worked out for a set that
  passed, and a refused set showed "most it can lose $0.00 · buying power set aside $0.00". The
  order drawer reads them for a refused set as "most it could have lost" and "buying power it would
  have needed". A set with an unpriced leg still shows none of them (Q2).

## Amendment, 2026-12-04: a sold set walks to its floor (N574)

Fill-mechanics note (Dec 4) and its diagnosis: S00102-SD's condor was placed at 12:00 at a $2.36
credit (floor $2.00), re-priced once to $2.25 and canceled at 12:04 with no fill. Alpaca paper fills a
limit only once it reaches the market (sold legs at the bid, bought at the ask): $2.14 to $2.24 that
day, so the single third-of-the-way re-price never reached it. Yong chose policy B.

- **N574.** A credit set with a floor, at entry (a sold set: a credit spread, an iron condor), no
  longer gets the one re-price. It walks from the net it was sent at to its floor in **4 equal steps,
  90 seconds apart** (`OPTIONS_DEFAULTS.setWalk`), the last step being the floor itself; no step goes
  through it. A fill at any step ends the walk. The set is canceled only after the floor has worked
  **120 seconds** unfilled: 8 minutes in all, "Canceled: not filled at its floor, a $2.00 credit,
  after 4 steps over 8 minutes". On Dec 4's prices: $2.36 → $2.27 → $2.18, marketable at $2.18.
- **Request cost per placement:** each step is one Alpaca replace (`PATCH /v2/orders/:id`, a trading
  request outside the options budget), and the cancel one more: at most 5 trading requests. Each
  step's leg quotes are read in one request, and only when the pass's marks have not asked in the
  last 15 seconds, so at most 4 options requests (the marks already ask every 15 s). Each step is a
  new Alpaca order replacing the last (client order id `<key>_r<step>`, mapped back to the same
  intents), recorded on every leg as `option_reprice` with the set's net and the step.
- A placement that cancels unfilled still ends the entry day (no second try). Single-leg orders,
  debit sets and closes keep the one re-price at 120 s and the cancel 120 s after it.

## Amendment, 2026-12-04: the page says when a placement has ended the day (N575)

Fill-mechanics note Item 2. A process or Wheel decision that places orders ends the day's entries by
design (Yong accepted this for the Wheel and for sets). Until now, when those orders then ended
unfilled (canceled after the re-price or the walk), the strategy page showed only the decision, and
the end of the day had to be inferred.

- **N575.** The Sales section's latest decision now reads the decision's own entry orders as they
  stand when the page loads. Once every order it placed has ended (canceled or expired) with nothing
  filled, and the day is decided, it adds: "The order (or set) ended unfilled at 10:36 ET. A
  placement ends the day's entries, so there are no more tries today; the next decision is on the
  strategy's next scheduled day." Nothing is shown while an order works, once one fills, or when the
  decision placed nothing (refusals keep their own retry lines).

## Amendment, 2026-12-04: the Sales line says how each order ended (N576)

Fill-mechanics note Item 3 (O-035). The latest decision's sentence counted the orders it sent and
called them "Sold", so S00102's Dec 4 set that never filled read "Sold 1 call and 1 put; bought 2
contracts" beside $0.00 premium.

- **N576.** The sentence is now worded from the decision's own orders as they stand when the page
  loads: "Sent a set (sell 1 call and 1 put, buy 2 contracts) at a $2.36 credit; canceled unfilled
  at 12:04 ET", "…; working", "…; partly filled", "Sent an order to sell 1 put at $1.10; canceled
  unfilled at 10:36 ET". "Sold" appears only once every placed order filled, with what it got ("Sold 1
  call and 1 put; bought 2 contracts, for a $2.24 credit"; "Sold 1 put at $1.12"). A decision that
  placed nothing says "Nothing was placed"; its refusals and retries keep their own lines. A decision
  stored before N512 (no decision time) says "Sent …" from its counts.

## Amendment, 2026-12-07: single sold options walk to their floor (N648)

Yong, Dec 7. S00101's XLF 56P (0.87 / 1.08, sent at $0.98) and S00108's XLE 63.5P (1.86 / 2.26,
sent at $2.06) were each re-priced once, a third of the way to the bid, and canceled 120 s later,
while the morning's two sold sets filled under the walk (N574). Non-fill after one re-price was the
binding constraint on single sold entries.

- **N648.** A process block that sells one option on its own (a single Sell Put or Sell Call) walks
  its entry exactly as a sold set does: sent at the mid, 4 equal steps 90 s apart to its floor, the
  last step the floor and never under it, a fill (whole or part) stops the steps, canceled once the
  floor has worked 120 s unfilled, the day then over (N575). The floor is the block's new
  `minCredit` (dollars a contract, rounded up to the cent a share) when set, never stepped through
  even with the bid lower, and a mid under it is refused `option_net_floor` like a set under its
  floor; without it, the bid at placement. Each step is one replace, recorded with its price, step
  and the contract's quote. The walk is kept on the order's detail (`walk`), so a restart
  continues it from the runtime's `options.orders` record (`walked`).
- **Unchanged.** Sets, bought blocks, rolls, assignment, closes and exits keep their paths;
  ordinary (non-process) strategies' options legs keep the one re-price. Back tests keep the single
  fill at the mid less slippage.
- **Bought legs later.** The walk lives in `manageOptionOrders` beside the one re-price, keyed by
  the order's `walk` detail, so a bought single leg could use it by giving `walkCredit` a mirror
  (mid up to a ceiling: a maximum debit, else the ask). Not built.
