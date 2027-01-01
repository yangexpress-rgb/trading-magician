# ADR 0223: One local market-data store on the Mac Studio, fed by Alpaca, for all back tests and ML

- **Status:** accepted (owner's decision 2026-12-24; additions A to C confirmed by the reviewer 2026-12-24)
- **Date:** 2026-12-24
- **Design refs:** N813; design doc §16.10. Spec `studio_local_data_and_compute_spec_v1.md` (owner,
  Drive). Builds on ADR 0205 (ML host), ADR 0220 (discovery priority) and N812 (ran on).
  Phase 0 report and P1 decision record are in the Trading Magician Drive folder.

## Context

Every back test runs on the Railway staging worker and fetches its bars from Alpaca at run time.
The Mac Studio already holds daily bars for 925 instruments (2016 onward), 1-minute bars for
2016–2019 and the ML tables, but its daily bars are back-adjusted as of the last fetch, keep only
the raw close, keep no history of re-adjustments, and 101 instruments have no symbol. Phase 0
measured room (1.7 TiB free; scope (b) 1-minute bars about 103 GB in Postgres) and read the
vendors' terms.

Alpaca's Market Data MSA (updated 2026-10-19) §9(i) bars using Market Data to train, fine-tune,
evaluate or distill any AI Tool unless the Product T&Cs or an Order Form allow it; no Product T&Cs
for Algo Trader Plus were found published. §20(d) requires deleting affected Market Data,
including stored and historical copies, within 5 business days of termination; Customer Output
may be kept.

## Decision

1. **Owner's decision, 2026-12-24.** Build the spec in full, phases 1 to 4, with Alpaca under the
   owner's Algo Trader Plus subscription as the store's only source. **Machine learning on the
   store is included (phase 4).** The owner was shown MSA §9(i) and §20(d) and decided to proceed.
   Claude accepted no terms and contacted no vendor; the owner enters his Alpaca key on the Studio
   himself.
2. **Scope (b):** every index and group member past and present plus the ETFs the app uses, about
   1,300 symbols, from 2016: daily bars, 1-minute bars, and options daily bars (Alpaca OPRA, from
   February 2024).
   _Amended 2026-12-24 (N834):_ every stock and ETF the app lists is in scope, in a group or not
   (about 2,220 symbols with the former members), since a strategy may name any of them. The
   indices' daily histories, which Alpaca does not serve, are copied from Railway.
   _Amended 2026-12-25 (N866):_ nine former or context tickers that only Pattern Lab reads are in
   scope too, so its readers can take every member's bars from here.
   _Amended 2026-12-24 (N837):_ a ticker that a second company took over is two instruments, cut at
   the gap between them, so no series an ML or research reader takes joins two companies. Alpaca's
   own records decide it, never the gap alone. Back tests ask by ticker and still get the ticker's
   whole series, as Railway does.
   _Amended 2026-12-24 (N838):_ an event the store has no price for (a spun-off company it holds no
   bar of, a dividend not below the close before) takes the factor Alpaca itself applied, read off
   the served adjusted bars. Its own arithmetic stays first; Alpaca's bars fill only what it cannot
   price, and the row says so (status `vendor_adjusted`: from the vendor's adjusted series, not from
   a price).
   _Amended 2026-12-25 (N852):_ Alpaca's bars now decide every factor, not only those without a
   price. The first check over all stocks reproduced 83% of the daily bars an event changes: splits
   and dividends under former tickers were missing, and Alpaca's list and its own bars disagree for
   some events. The arithmetic stands wherever it gives Alpaca's prices; elsewhere the factor is read
   from the served bars. Former tickers' actions are fetched and counted.
   _Amended 2026-12-25 (N859):_ that includes events dated after the last bar of a stock that stopped
   trading. The store applied them unchecked, which put 14 ended stocks off by their last dividend
   or by a later company's split.
   _Amended 2026-12-26 (N865):_ the arithmetic no longer stands where it misses a figure by a tie: a
   stretch takes the one constant that gives all of Alpaca's prices and volumes in it.
3. **Raw first.** Raw OHLCV plus a corporate-action and factor table at full precision; adjusted
   series are computed, never the stored source. Each re-adjustment is a dated row.
   _Amended 2026-12-24 (N823):_ back tests read Alpaca's adjusted daily bars as served, kept beside
   the raw bars, because Alpaca's own adjustment rules could not be matched from its corporate
   actions; raw bars and factors stay for the ML readers and the cross-check.
   _Amended 2026-12-24 (N825), what is stored and what is read:_ the store keeps (a) raw daily
   bars, (b) Alpaca's corporate actions with the store's own full-precision factor sets and dated
   re-adjustments, and (c) Alpaca's split-adjusted and split-and-dividend daily bars as served.
   Studio back tests read (c) only; the ML and research readers read (a) with (b); (a) with (b)
   is also the cross-check of (c). Each night the update reads the last week again on both
   adjustments; when Alpaca has re-adjusted a series (a split or dividend changes every earlier
   bar), a held day comes back different and the instrument's whole adjusted history is read
   again, so a new bar is never appended to a series adjusted on an older basis (tested against
   a fresh full fetch with an ex-date between two fetches). Every adjusted value carries the
   store version that first stored it; a value Alpaca replaces moves to `bar_1d_adj_prior` with
   the version that replaced it. A back test records the store version it read and reads the
   values current in that version, so an old run can be read again exactly.
4. **Source on every row** (vendor, feed, fetch time, request id) and a tested **deletion drill**
   that removes one vendor's rows and reports what is left, so §20(d) can be met within 5 business
   days.
5. **No vendor call at run time.** Back tests and ML read only the store; each run records store
   version and data-through date beside `ran_on` and `ran_commit`. (N820: `ran_commit` names the
   engine that ran the simulation, which parity compares; when the Studio's companion runs from
   another checkout than the engine, its own commit is kept beside it as `runner_commit`.)
   _Amended 2026-12-24 (N834):_ before a run starts, the store fetches once what the run needs and
   it lacks, by day as well, within decision 6's cap and outside the outlook windows. The run still
   reads only the store, and does not start when something can't be fetched.
   _Amended 2026-12-24 (N836):_ the days after the store's last update count as lacking. Without
   them a run would complete on fewer days than it asked for.
6. **Updater limits.** At night, capped at about 10% of the shared Alpaca request budget, off the
   outlook windows (09:05–09:20, 15:50 or 12:50 on half days, 16:25–16:50, 21:25–21:50 New York).
   _Amended 2026-12-24 (N835):_ the copies from Railway keep off the outlook windows too.
   _Amended 2026-12-25 (N858):_ the windows are kept on trading days only, because no outlook run is
   due on weekends and holidays.
7. **Railway keeps recording** what cannot be fetched again (the evening option chains, CBOE
   pages); the Studio mirrors it nightly. Non-bar inputs that live in Core (earnings, filings,
   option signals, rates, short interest, group membership) are mirrored and versioned in P1.
   _Amended 2027-01-01 (N991, ADR 0255):_ no pull takes away a chain Railway has deleted (it keeps raw
   chains for 90 days): the Studio's copy is then the only one. A weekly count per underlying and day
   takes the place of the weekly full pull.
8. **Seals** from 2025 onward apply in the ML and research readers, not in the store or back tests.
   _Amended 2026-12-25 (N866):_ these readers take daily prices from Alpaca's own adjusted bars, as
   back tests do (N823), not from raw prices times factors, and treat them as Pattern Lab treats its
   own download. They switch by a command that first compares every stock they read and refuses
   unless every open and close is equal. The owner accepted one exception the same day: the opens of
   2021-10-25 in 41 stocks, which Alpaca corrected after Pattern Lab's download. Which company of a
   shared ticker a stock is follows Pattern Lab's own index memberships, since the app files a
   renamed member's earlier years under its last ticker (Cabot's under CTRA).
   _Amended 2026-12-26 (N894):_ the index outlook's 09:10 run reads the store too, by a switch of its
   own. It must not depend on the night's update alone, so when the update for the prior session is
   not finished, or the store cannot be read, the whole run takes the companion's own bars. We chose
   that over giving no number, on the condition that the nine trials show the two within T3,
   and over a quiet fallback, because a record must say what it was made from: the source and the reason are kept with the numbers and the
   app raises an alert. The 16:31 run stays on the companion's own bars.
   _Amended 2026-12-26 (N880):_ a ticker is no longer taken for a company. The companies whose days
   Alpaca does not give under one ticker of today are listed once (`PRICE_SOURCES`), and the app's
   client and the store both put them together from it, so parity between the two holds and both are
   right. Parity alone cannot show such a fault, since both asked by ticker; `compare --index-days`
   asks Alpaca for each member as of its own days.
9. **No silent fallback.** A back test set to run on the Studio waits and says the Studio is
   offline; moving back to Railway is the owner's switch. A parity gate (summary, every trade and
   data versions identical) comes before any switch.
   _Amended 2026-12-24 (N836):_ a run the Studio's store can't serve yet (option legs, hourly or
   5-minute bars) goes to Railway when it is queued, whatever the setting, and says so. That is
   decided by what the run reads, never by the Studio being offline: any other run still waits.
   _Amended 2026-12-26 (N862):_ 5-minute runs are served by the Studio, after four pairs with no
   difference; one that reads 5-minute bars before 2020-01-02 still goes to Railway.
   _Amended 2026-12-26 (N864):_ hourly runs too, on the same terms.
   _Amended 2026-12-26 (N893):_ the 1-minute bars are filled from 2016-01-04, Alpaca's first day, so
   5-minute and hourly runs over any day run on the Studio. The owner had this switched before the
   pairs over 2016 to 2019 ran, with the way back being one constant.
   _Amended 2026-12-26 (N867):_ runs with option legs too, once the options download had ended and the
   four running options strategies' pairs matched.
   _Amended 2026-12-26 (N868):_ the Studio runs several back tests side by side, each in its own
   process; the store keeps one writer at a time.
   _Amended 2026-12-25 (N851):_ a run that lacks data while another writer holds the store (a
   download or the nightly update) goes to Railway too, with a note on the run, instead of failing.
10. **Order and stops:** this ADR, then P1 (store and daily updater), P3a (daily back tests from the
    store), P2 (1-minute and options daily, chain mirror), P3b (5-minute and options back tests),
    P4 (ML). The owner and the reviewer stop the work at the end of each phase. Work on the Studio
    starts after the December 24–28 hold. Every PR has auto-merge off and the reviewer's review
    before merge and before any install on the Studio.

### Additions (reviewer, 2026-12-24)

- **A. Backups.** The vendor store lives in its own database or schema, with its own export to its
  own folder on the owner's encrypted external drive, never to a cloud-synced folder. That folder is
  excluded from the general Time Machine set, so a deletion wipes the vendor copies alone and leaves
  the backups of results and the outlook record. The vendor copies in that folder are "stored
  copies" under §20(d): the deletion drill names them and they are wiped with the store.
- **B. Derived tables.** Features, labels, factor snapshots and other tables computed from vendor
  bars carry the same source tag and are deleted with the store, unless they cannot reproduce or
  stand in for Market Data. Stored back-test trades hold fill prices taken from vendor bars; whether
  those are Market Data under §20(d) is not settled, so the results tables are not treated as free
  of vendor prices. The P1 schema PR carries a table list marking each table as holding vendor
  prices, derived from them, or neither.
- **C. Vendors not read.** Databento's surviving sections, Sharadar and CBOE's terms were not read;
  Massive and ThetaData were read (both bar ML for individuals and require deletion within 30
  days). Any later change of source needs that vendor's terms read first.

## Consequences

- The store exists only while the subscription does. Results survive it, except where they hold
  vendor prices and §20(d) is read to cover them (open, see B).
- The pre-close phase 2 study is not part of this decision and still needs its own go.
- The index outlook, discovery runs and the 41fcca70 install continue unchanged.
