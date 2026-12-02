# ADR 0144: The Sentiment tab's mood chart

- **Status:** accepted
- **Date:** 2026-12-02
- **Design refs:** N505; Yong's Sentiment mood chart brief v0.2 (2026-12-02) and its review of
  v0.1. Builds on ADR 0007 (finished bars only), ADR 0029 (price charts as a queue) and ADR 0140
  (Fear & Greed as a stored platform series).

## Context

The Sentiment tab showed CNN's Fear & Greed with its own history chart. Brief v0.2 asks for one
chart that puts the market's mood next to what the market did: SPY and QQQ as % change, F&G as a
stepped line and background zones, and the VIX in a bottom band, one point per NYSE trading day.

Price charts already queue daily bars through the worker, but every request was split-adjusted only.
A % line over five years without dividends understates SPY by about 1.3 points a year, so the brief
asks for dividend-adjusted closes, with the readout still showing each day's quoted level.

## Decision

- **A chart request names its adjustment.** `price_chart.adjustment` (migration 0138, default
  `split_only`) is part of the request and of the reuse check, and the worker passes it to the feed
  (Alpaca `all` for `split_and_dividend`). Price charts keep asking for split-only; nothing else
  changes. Yong chose this on 2026-12-02 when the build stopped to ask.
- **One trip, sliced in the browser.** The chart asks once for five years of daily bars: SPY and QQQ
  dividend-adjusted (the % lines) and split-only (the readout's level), and the VIX through the
  existing index route (Cboe, FRED as fallback). F&G comes from the stored days the page already
  reads. Range buttons (3M to 5Y, 1Y default) slice locally, so switching is instant. No VIX storage.
- **The x-axis is the union of trading days.** Nothing is forward-filled: a series missing a day
  breaks there, and a day without F&G is unshaded with the stepped line broken. Windows never start
  before the first stored F&G day (2021-12-02).
- **Both % lines start at 0% on the first day in view both have a close.**
- **Fixed scales where they mean something.** F&G 0 to 100 on the right; the VIX band spans at least
  10 to 40 and widens to the window's closes; fixed dashed lines at 20 and 30 (not linked to any
  strategy's settings).
- **Finished sessions only.** Today joins after the close; today's F&G after the 18:00 New York
  poll stores it, on the next page load (the page does not refresh itself).
- **Freshness has two names.** `fngFreshness` (domain, with a 15-minute grace after the poll):
  _Behind_ after one missed expected day, a note in full colour; _Too old_ past 3 trading days,
  where the line is greyed because strategies read it as unknown.
- **Custom SVG.** `apps/web/components/research/mood-chart.tsx` with the pure parts in
  `apps/web/lib/mood-chart.ts`; legend toggles are remembered per browser in localStorage.

## Consequences

- Dividend-adjusted history shifts slightly each time a dividend goes ex, so a hand check of the %
  uses the closes the chart received, not published raw closes.
- The chart inherits ADR 0140's launch check: staging and Yong's research only until CNN's terms
  are read.
