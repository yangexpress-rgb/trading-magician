# ADR 0149: The final close from the broker's official close, broker fees and starting-figure corrections

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N538 to N542; migration 0144; open point O-013. The note "App-vs-broker equity
  differences (O-013): diagnosis note v0.1", Claude's diagnosis report of 2026-12-03, and Yong's
  decision of 2026-12-03 to build F1 (as recommended), F2 and F3. Amends ADR 0139 (account
  monitoring) and the valuation rule of §13.

## Context

Account ••••4BD4 (Alpaca paper) showed the app's equity $136.02 above the broker's at the Dec 2
close. The diagnosis split it into $82.76 of marks and $53.26 of cash:

- **Marks.** The app valued the close at the first read after 4:00 pm New York (about 4:03 pm),
  at its feed's latest prices; Alpaca's official daily figure values positions at the official
  close price. The two disagree by however far prices moved, and both sides keep repricing after
  hours.
- **Cash.** Alpaca charges each account an SEC fee (REG) on each trade date's sells and a CAT fee
  per trade, posted the next morning. The app booked every Alpaca fill at a fee of $0, so its cash
  ran ahead by $51.43 over trade dates Nov 13 to Dec 1. The other $1.83 came from 2 NKE shares the
  account held before the app's first valuation (Nov 5), sold by hand on Nov 12, plus an
  outside-app NKE round trip on Nov 6 and its fees.
- Alpaca's official daily equity for a session includes that session's fees, and the account's
  `last_equity` (with `balance_asof`) and each position's `lastday_price` give the official close
  from the next trading day's start of day until its close.

## Decision

1. **Provisional, then final (N538).** The first valuation after the close is now _provisional_
   (`close_status = 'provisional'`, `final = false`) and is labelled so wherever it shows. Before
   the next session opens, once the broker's `balance_asof` equals that session, the worker
   records that day's fees (3), loads the ledger as of the close, and values the books at each
   position's official close price (`lastday_price`; the feed's mark where the broker has none).
   Equity, cash and books are rewritten from those figures and the row becomes final
   (`close_source = 'official'`); the 4:00 pm read is kept in `provisional` for the record. The
   comparison against the broker uses the official close equity (`last_equity`). A final row is
   never changed (the `keep_final_valuation` trigger stands).
   - **Weekends and holidays.** They have no close. A session's final figure belongs to the last
     trading session: Friday's close is made final on Monday morning, a close before a holiday on
     the next trading day, because that is when `balance_asof` names it.
   - **Waiting for fees.** If the app sold that day but no REG fee for it has posted, finalising
     waits, until 10 minutes before the next open at the latest.
   - **Missed.** If `balance_asof` has moved past the session (the worker was down all morning),
     or the broker never reports one by the next session's close, the provisional read becomes
     the final figure (`close_source = 'provisional_kept'`).
   - **Brokers without an official close** (the built-in simulator) keep the old rule: the 4:00 pm
     read is final (`close_source = 'at_close'`). Rows final before Dec 2 are marked `at_close`;
     the migration turns the Dec 2 rows (and any later) back to provisional so the next morning's
     run restates them.
   - Incidents and notifications for a difference are raised only when a close becomes final.
2. **The split (N539, N540).** Each close stores the app's account-level cash (equity less its
   books' value) and, at an official close, a line per instrument: the app's quantity and price
   against the broker's quantity and close price, and the value difference. The broker's cash is
   its equity less its positions at those prices. The cash difference plus the lines equal the
   equity difference. Performance › Results' Differences table shows the split under each flagged
   close; each account card shows the app's and the broker's cash at the latest close.
3. **Broker fees (N541).** The worker reads Alpaca's FEE activities from a few days before the
   latest recorded one (at first, from the account's first valued session) and records each once,
   keyed on its activity id (`broker_fee`). A fee is shared over the app's fills on its trade date
   (`broker_fee_share`): REG and TAF over the sells by what each brought in, CAT and anything else
   evenly over every fill; whole cents, largest remainder first, adding up to the fee. A fill's fee
   in every P/L and ledger figure is its own fee plus its shares, so the runs that traded carry
   them. A fee for a day the app did not trade is kept, marked outside the app, and charged to no
   run. A fee booked later than the morning after its trade date is marked as a catch-up; the
   first run after this build records the missed Nov 13 to Dec 1 fees that way. Each account card
   lists the fees with their totals.
4. **Starting-figure corrections (N542).** The account owner can record a dated, labelled
   correction (`account_adjustment`, signed, at most $100,000 either way). From its date on it is
   added to the starting figure of every valuation. Each is listed on the account card; none is
   ever made by the app on its own. The −$1.83 of outside-app NKE activity is recorded this way,
   effective Nov 13.

## Follow-ups (2026-12-03, Yong's check on staging)

- The account card lists every recorded fee (not the newest 20), with rows for the charged, outside
  and total figures, so the rows add up to the totals. Each charged fee shows what each run paid,
  and a by-run table gives each run's total and its catch-up part.
- Differences also lists a close the official close restated, even when it now agrees ($0.00),
  with every symbol's line (app quantity and price against the broker's close) and a total row.
- The account card shows the app's own cash beside the broker's cash, from the latest valuation.

## Consequences

- Each day's figures change once, the next morning, from provisional to final, and the change is
  visible (label, the kept 4:00 pm read, the split).
- Per-strategy P/L now carries the broker's regulatory fees.
- The fees and corrections are visible as what they are, so the equity reconciles to the cent with
  nothing adjusted silently.
- Account numbers and personal details stay out of the repository: the NKE correction is data
  entered in the app, not code.

## Amendment (2026-12-06, N624): a missed close is caught up, never silent

Under D6 of the live-readiness brief (v0.5 §3.6.4) the paper fleet runs on a computer that can
sleep. If the worker does not run at all between a session's 4:00 pm close and the next open, the
day's row used to keep its last intraday valuation forever: never provisional, never final, and
nothing said so. Now, on every valuation pass, an earlier session still on an intraday valuation
(not final, no close status) is a **missed close**:

- **Caught up (`close_source = caught_up`).** The app's ledger up to that close is valued at each
  open holding's daily close for the day, read through the tenant's bars routes (the official close
  the feed reports). The broker's equity at that close is used where the broker still reports it
  (Alpaca's last equity while `balance_asof` is that day); otherwise the broker side stays empty.
  The broker's holdings at that close are no longer known, so holdings are not compared and no
  drift verdict is judged on the day; the next close judges as usual.
- **Missed (`close_source = missed`).** If a holding's daily close cannot be read, the catch-up is
  tried again on later passes; once the following session has closed too, the intraday valuation
  stands as the day's close.
- Either way the row is final, the intraday read is kept in `provisional`, an `account_alert`
  notification names the account and day, Performance › Differences lists the day with its label,
  and the account card's reconciliation line says the close was missed.
- Only sessions from 2026-12-07 on are caught up (`MISSED_CLOSES_FROM`); older rows left on an
  intraday valuation predate this and stay as they were. No migration: `close_source` is free text.

## Amendment (2026-12-06, N627): the read after the close uses the session's close

The quote behind a mark is the feed's latest trade. Under SIP (ADR 0160) that includes
after-hours prints, so a read after 4:00 pm could value a holding at, say, QQQ's 7:59 pm trade
(647.61 on 2026-12-04) instead of its close (654.41).

- When the session has closed and a holding's latest trade is timed after the close, its mark is
  the session's regular close: the day's daily bar through the tenant's routes (the same read as
  the N624 catch-up). This covers the 4:00 pm provisional read, a simulator account's read (final
  as read, `at_close`) and any read before the next open.
- If the daily close cannot be read, the latest trade stands as before and the worker logs
  `session close could not be read; valued at the latest trade`.
- During the session nothing changes. The next morning's official close still replaces the
  provisional read with Alpaca's last equity and last-day prices.
