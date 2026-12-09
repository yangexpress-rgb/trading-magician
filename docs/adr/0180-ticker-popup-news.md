# ADR 0180: Ticker pop-up with chart, news and profile; Alpaca news through the worker

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** Yong 2026-12-09 ("for any instrument used in our trading, can we enable the link
  to its company profile, price chart and news when clicking the ticker … a pop up window user can
  view and close, and then back to the window originally displayed"), example: Execution › Orders'
  Instrument column; design doc v1.4 §14.1b, §16.8; N659. Builds on ADR 0029 (price charts),
  ADR 0031 (company pages), ADR 0084 (shared feeds) and ADR 0160 (Algo Trader Plus).

## Context

Tickers show in many lists (Orders, Positions, cycle records, Performance, back tests, the Watch
list), but the only way to see a ticker's chart or company was to leave the page for Quantitative
Research and find the symbol again. The app read no news. Alpaca's news API comes with the market
data plan the app key is on since 2026-12-05.

## Decision

1. **One shared `<Ticker>`.** Every place that lists a ticker renders `<Ticker symbol=…>`
   (`apps/web/components/ticker/ticker.tsx`): a dotted-underlined button that opens the pop-up and
   stops its press from reaching the row under it (rows open drawers on click or double-click).
   `tickerOf` maps an option contract to its underlying and leaves demo symbols as plain text.
2. **One pop-up per page, outside the lists.** `TickerPopupProvider` in the app shell holds a
   single modal `Dialog` (a bottom sheet on phones). The page underneath is not navigated or
   re-rendered, so closing it returns to the page as it was; a route change closes it.
3. **Reuse, not copies.** The Chart tab is Price charts' `PriceChart` with `useChartHistory`; the
   Profile tab is the company section's body, split out as `CompanyDetails`. A ticker nobody has
   looked up yet goes through the instrument lookup (ADR 0017) first. Amends ADR 0029: any
   registered real stock, ETF or index may be charted by every member, not only those the member
   looked up or trades (Yong 2026-12-09: "all valid symbol should be treated the same way"); the
   chart rows stay per member, demo instruments stay per tenant.
4. **News through the worker, like company pages.** Only the worker opens feed keys (ADR 0015), so
   the web app queues a `news_report` row (migration 0162: RLS, a `claim_news_reports` queue,
   cleared after a day and by the account purge) and polls it. The worker answers from the price
   feed's `news` capability, the US stock route's feed first, the sharing admin's without one of
   the person's own (ADR 0084). Alpaca's is `GET /v1beta1/news?symbols=X&limit=20&sort=desc
&include_content=false&exclude_contentless=true`, through the key's normal request budget. An
   answer is reused for 10 minutes.
5. **Headlines only.** Stored and shown: headline, summary (tags stripped), source, author, time,
   tickers, and the publisher's link (http/https only). No article bodies; no pictures (the page's
   CSP allows images from the app only, and pictures would tell publishers who reads what).

## Consequences

- New lists that show a ticker should use `<Ticker>` (or `<TickerList>`).
- A member's own free-plan Alpaca key may be refused news (403); the tab then says the plan does
  not include news.
- Tickers inside links stay plain text, since a button inside a link is not valid: the phone home
  cockpit's rejected-order lines, and the Watch list, whose symbols already open Price charts.
