# ADR 0139: Account monitoring

- **Status:** accepted
- **Date:** 2026-12-01
- **Design refs:** N467 to N472; O313; migration 0135. Built to Yong's "Trading Account Monitoring
  View — design brief v0.2" (2026-12-01), scope confirmed by Yong on 2026-12-01 with O1 to O4
  decided as recommended in the v0.1 review.

## Context

Strategies size their own orders against their own starting capital (ADR 0125) and the account's
max exposure (ADR 0107), but nothing looked at a broker account as a whole: what the broker reports,
what is staged against it, and whether it can all be filled. On the 2026-12-01 morning two
strategies and four state machines had about $209,600 of opening orders staged against an account
with about $99,700 of equity. The valuation's broker figures also froze from the close to the next
open (`valuationSession` maps pre-open to the previous final session), exactly when "will this
morning's orders fit?" comes up.

## Decision

1. **Broker figures (N467).** `BrokerAccountBalance` gains buying power, options buying power,
   Reg T buying power, long and short market value, initial and maintenance margin and last equity;
   Alpaca maps them from `/v2/account`. They are kept on `trading_account` (`broker_*`, with
   `broker_figures_at`) and on each `account_valuation`. A new worker poll
   (`apps/worker/src/broker-figures.ts`, `claim_broker_figures`) asks every active broker account
   (never the built-in paper account) every 5 minutes in the regular session and every 15 outside
   it. It writes only the broker figures, never a valuation row; in session it reuses the
   valuation's figures when under 5 minutes old, so its only extra call then is `/v2/orders`.
2. **Orders the app did not place (N467).** Each poll reads the broker's open orders and keeps those
   matching no order intent (by broker order id, idempotency key or order group) with about what
   they hold: a buy its limit × quantity (× 100 for options), a put sold to open its strike × 100,
   sells nothing. Market orders have no price and are counted as unpriced.
3. **Coverage (N468).** Alpaca's buying power already nets the orders working at the broker, so
   headroom = buying power − the **Ready** opening orders only (not yet sent). Staged orders are
   split into ready opening, working opening, closing and scheduled, each valued at quantity left ×
   reference price × multiplier through `stagedOrders()`, which `accountExposureBook()` now uses for
   its pending entries too. Verdict: covered, short (by how much, and which strategies' orders fall
   past the line in eligibility order) or unknown (no buying power reported).
4. **One option reserve rule (N470).** `optionReserve()` in `packages/domain/src/options/reserve.ts`
   is the single rule: full spread width plus any debit, credits ignored; a lone sold put reserves
   strike × 100; covered calls reserve nothing. `comboBuyingPower`, `soldOptionRisk`, sold leg sets,
   the Wheel's working cash, the back test engine (through those) and the Accounts card all use it.
5. **Accounts section (N468).** On Performance above the figures, following the account filter and
   paper/live mode and ignoring From/To; one card per broker account with a one-line status, broker
   figures with their age, and Coverage, Books, Reservations, Reconciliation and Broker detail a
   click away. A halted account's line says "Halted (kill switch) since …" first. The built-in
   paper account gets one line only (O4). `GET /api/v1/performance/accounts`.
6. **Alerts through incidents (N469).** Four account-wide incident kinds, each notifying as
   `account_alert` (drift as `reconciliation_mismatch`): `account_shortfall` (any shortfall, O1;
   resolves when covered or halted), `account_buying_power` (a broker refusal for buying power,
   resolved the next New York day), `account_oversubscribed` (active runs' books above 125% of
   equity, O3; at most one notification per account per day) and `account_drift` (the valuation's
   close difference). Exposure above 2× warns and above 1× shows a neutral margin badge (O1); there
   is no automatic stopping or resizing, only a "Set account limit" link to the account's max
   exposure (O2).
7. **Close drift explained by option books (§7.4).** When the whole difference at the close is
   option books the app holds at cost (no mark) and the broker values otherwise, no drift incident
   opens; the amount is kept as `explained_by_options`.
8. **Run's buying power (N471).** The pre-trade check formerly labelled "Buying power" reads "Run's
   buying power", since it checks the run's capital, not the broker's.
9. **Orders status line (N472).** The Orders page shows one line per account only when it is
   halted, short or above 2×.

## Decided point

- **O313 — exposure max loss stays its own measure.** The brief's §6 asked for one shared coverage
  function. `accountExposureBook()`'s per-run options figure was not pointed at `optionReserve()`:
  it measures what each run's combo can still lose (its max loss, O244, as the strategy limit counts
  it) for the ADR 0107 max-exposure limit, not the cash a broker sets aside, and switching it would
  change which orders that limit refuses. Decided by Yong on 2026-12-01: keep it as max loss.

## Consequences

- One more Alpaca call per broker account every 5 minutes in session (`/v2/orders`), and two
  (`/v2/account` and `/v2/orders`) every 15 minutes outside it.
- Option books are still not marked in the valuation (non-goal); the card shows them at cost with
  the broker's market value beside them.
- Acceptance: the seeded totals test (`packages/db/test/account-monitor.test.ts`) plus the live
  first-morning check of brief §9.4 on the first trading morning after release.

## Amendment (2026-12-01, N483)

The Accounts section moved off the Results page to its own Performance tab, `/performance/accounts`,
at Yong's request: Results stays about strategy outcomes, and the account cards get a page of their
own with the same account buttons and a Paper/Live choice. Account incident links and the Execution
account status line now open the account's card there. Incidents opened before this keep their old
`/performance?account=…` link, which still opens Results filtered to that account.

## Amendment (2026-12-02, N513, N514)

At Yong's request the account cards say what each account holds, and the Positions list says what
each position is worth.

- **Holdings (N514).** The broker's positions report (`/v2/positions`) is kept on the account
  (`trading_account.broker_positions` and `broker_positions_at`, migration 0140): the valuation
  writes it in session, the broker-figures poll outside it, in the same pass and on the same
  freshness rule as the figures. Each entry keeps the broker's quantity, average cost, current price
  and market value. The card lists those positions, largest value first, with each one's share of
  the broker's equity and cash, long and short as shares of equity. The app's own net holdings on
  the account (its fills across every run) are set beside each row; a difference is flagged on the
  card, never corrected, since the broker is the authority. Before the first report the list is the
  app's holdings at the valuation's marks. Outside the session this adds one `/v2/positions` call
  per broker account every 15 minutes; in session the valuation already makes that call.
- **Positions at their last price (N513).** The Positions list reads the latest stored valuation mark
  per instrument (`book_valuation.mark`, `latestMarks`) and values each position at it × quantity ×
  multiplier. With no fresh mark it uses the broker's price from the stored report above, which
  prices options the valuation does not mark. No new feed requests are made for either.
- **Amended 2026-12-07 (N650): one price read, and old prices go stale.** S00083-SD showed its
  call at $12.80 and put at $22.03 on Execution › Positions but $9.26 and $30.67 (the broker's
  2:14 PM report) on its strategy page. Positions took the newest _priced_ valuation row ever
  stored, which was from an earlier session and never flagged stale, so the broker fallback never
  ran. Both pages now read `latestMarks` + `positionPrice`: (1) the newest valuation price while
  current: not flagged stale, no newer valuation of the held instrument went unpriced, and not
  more than two valuation passes (10 minutes) older than the broker's latest position report;
  (2) else the broker's price from that report; (3) else the old price, flagged stale and shown
  with its date. The marking basis (last trade vs quote mid) is unchanged and stays parked; no
  quote reads are added at page load.

- **Amendment (N738, 2026-12-16).** A run's book equity (`runBookEquities`: account cards' books,
  Execution › Strategies Current equity and Gain %, Performance › Results strategy money) reads
  that same one price per holding, not the stored valuation's cost fallback. Open options, which
  the feed does not mark, so count at the broker's report price; a sold option under water now
  shows a negative Gain % instead of a permanent 0.00% (S00108-ED, S00101-SD). A holding with no
  price from any of the three sources still counts at cost in equity, and the run's Gain % is
  null ("—"), never 0%.
