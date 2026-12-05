# ADR 0160: Alpaca market data on Algo Trader Plus (SIP stocks, OPRA options)

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N609 (migration 0153 renames the options feed to "Alpaca OPRA options (daily)"). Yong subscribed the Alpaca account that owns the app's keys to Algo Trader
  Plus on 2026-12-05 and asked for the switch. Amends ADR 0017 (free IEX feed) and ADR 0134
  (Alpaca indicative option chain).

## Context

The app read stocks and ETFs from Alpaca's free IEX feed: one exchange's trades, a few percent of
the market's volume, history only from 2020-07-27. Option chains, quotes and deltas came from the
free `indicative` feed, which Alpaca derives from OPRA and modifies, so rows were tagged
`alpaca_indicative`. Plus serves the consolidated SIP tape and OPRA in real time.

## Decision

1. `ALPACA_DATA_FEED` is `sip`: every stock snapshot, screen and bar request uses it.
2. The option chain asks `feed=opra` and tags rows `opra` (already allowed by the feed checks);
   option quotes and deltas for paper/live orders ask `opra` too. Stored `alpaca_indicative`
   rows keep their tag.
3. The live chain's underlying price asks real-time `sip`, then `delayed_sip`, then `iex`, each
   labelled.
4. The "IEX exchange trades only" volume warning is dropped from bars and screens. The screener
   presets therefore use the consolidated "liquid" floor (100,000 shares/day average) that was
   already defined for non-IEX feeds, instead of the 5,000 IEX floor.
5. The provider id `alpaca-iex` stays: it is stored on quotes and data versions and names the
   provider, not the feed.

## Consequences

- Volumes are the whole market's, roughly 15–50× the IEX numbers. Ratio readings (relative
  volume, volume ratio, abnormal volume) stay comparable, but IEX-based stored factor history
  and new SIP-based values are a series break (P1 check 7: IEX abnormal volume ran ~1.15× SIP).
- A member's own Alpaca key on the free plan is refused recent SIP data (403); such a member
  should use the shared admin feed or upgrade.
- Back tests can load SIP history from 2016.
