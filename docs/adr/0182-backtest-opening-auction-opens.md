# ADR 0182: Back tests open at the official opening auction

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** review "Alpaca Plus data not yet used" (Drive, 2026-12-09), item 4; Yong
  2026-12-09 ("all the changes you identified"; decision card "Yes, use them in back tests");
  N663. Builds on ADR 0160 (Algo Trader Plus, SIP bars) and C18 (back-test fills).

## Context

A back test's market order, and a stop or limit that gaps, fills at the next bar's open. Alpaca's
bar opens at the day's first valid trade, which is often a small print on another exchange: XOM on
2024-05-16 opened at 118.54 (124 shares on Nasdaq) while NYSE's opening auction crossed 181,275
shares at 118.89. A paper or live order sent at the open fills in or near the listing exchange's
auction. Algo Trader Plus opens Alpaca's SIP auctions endpoint (`/v2/stocks/auctions`), which
gives each day's opening and closing prints by exchange, unadjusted.

## Decision

1. **Back tests read the official open.** Bars read for a back test (and only for a back test:
   charts, paper runs and research jobs are unchanged) replace each day's first bar's open, the
   daily bar or the intraday bar starting at 9:30, with that day's official opening auction price.
   The high and low widen to include it if needed; closes and volumes are unchanged.
2. **Which print.** Among the day's opening prints with condition `O` (opening print) or `Q`
   (market center official open), the largest by size is taken, `Q` first on a tie. The listing
   exchange's auction is by far the largest, so this picks it without needing to know the listing
   exchange. A day without such a print keeps the first trade.
3. **Adjusted like the bars.** Auction prices are as traded. For split- or dividend-adjusted bars
   the price is multiplied by that day's adjustment factor, read as the adjusted bar's close over
   the unadjusted bar's close at the same time, which costs one extra bars request per batch.
4. **Labelled.** Each run so read carries the warning "Each day's open is the official opening
   auction price (SIP auctions), so at-the-open orders fill there; a day without an auction print
   keeps the first trade". If the auctions cannot be read (for example a key on the free plan is
   refused, 403) the first trade stays the open and the run says "Opening auction prices weren't
   available from this feed, so each day's open is its first trade". A rate limit is waited out as
   for bars. The data version changes when any open was replaced.

## Consequences

- At-the-open fills in back tests match what a paper or live order sent at the open gets more
  closely; on most days the two opens differ by a few cents, on a few by much more.
- Runs made before this change, which carry neither warning, opened at the first trade. They are
  left as they were; running one again reads the auction.
- Signals that read a bar's open (rare) now read the official open in back tests.
- One auctions request per 100 symbols per run (plus pages), and for adjusted bars one more bars
  request per batch, well inside the Plus budget (ADR 0178).
