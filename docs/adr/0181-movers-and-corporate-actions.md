# ADR 0181: Movers page and corporate actions on held stocks

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** review "Alpaca Plus data not yet used" (Drive, 2026-12-09), items 6 and 8; Yong
  2026-12-09 ("all the changes you identified"); N661, N662. Builds on ADR 0160 (Algo Trader Plus)
  and ADR 0178 (budget follows the reported limit).

## Context

Alpaca's screener endpoints give the most active stocks (by volume or by trades, top 100) and the
top market movers (gainers and losers, top 50), and its corporate actions endpoint lists splits,
spin-offs, mergers, redemptions, name changes and delistings. The app read only cash dividends
(options path) and showed no market-wide lists.

## Decision

1. **Movers (N661).** A worker job reads the most active by volume, by trades, and the movers with
   the app's Alpaca key once a minute from the open to 15 minutes after the close on NYSE trading
   days (3 requests a minute, none outside it), keeping the top 50 of each in `market_list` (one
   row per list, replaced in place; public data, written by `tm_secrets`, read by `tm_app`). A
   failure keeps the last lists and records the error in the `market_lists` scan state.
   Research › Movers shows the four lists with Alpaca's "as of" time, refreshed each minute.
   `MARKET_LISTS=off` is the kill switch.
2. **Corporate actions (N662).** Once a New York day the worker asks for the actions processed
   from 3 days ago to 30 days ahead on every stock members hold (the latest non-zero position
   snapshot of each account and instrument; an option counts as its underlying), through
   `held_symbol_owners()`, a SECURITY DEFINER function only `tm_secrets` may call. Actions are kept
   in `corporate_action` (Alpaca's id as key; public data) and each holder gets one
   `corporate_action` notification per action ("NVDA 10-for-1 split", "SML acquired for cash by BIG
   ($42.5 a share)"), mutable like other kinds. Cash dividends stay on the options path.
   `CORPORATE_ACTIONS=off` is the kill switch.

## Consequences

- Members see market-wide activity without a screener run, and are told before a split, merger
  or delisting changes what they hold.
- Nothing changes positions or strategies on its own: the notification informs; the broker
  (Alpaca paper) applies the action to its own positions. The built-in paper broker does not.
- One migration (Core 0163) adds both tables, the scan job name, the notification kind and the
  function.
