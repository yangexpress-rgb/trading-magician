# ADR 0155: The two-sided option chain, priced at the underlying's current delayed trade

- **Status:** accepted
- **Date:** 2026-12-04
- **Design refs:** N563, N564. Option chain brief v0.2 (Yong, 2026-12-03; Drive
  1Il7UOgFbeC2qXKgC-sDd9mxNHPkUNJbH), §1–§7 and decisions D1–D5; Claude's review of v0.1 (Drive
  1s9CUx825mmHuTXyte3rSy5miZ1F6w1RpsBtUpjC93OQ). Amends ADR 0048 (the Research chain shows no
  source quote) for bid and ask only; builds on ADR 0134 (Alpaca's indicative chains) and ADR 0145
  (the N511 spread check).

## Context

Research › Price charts › Options showed the chain as a table of the app's computed IV, delta,
gamma, open interest and volume, behind a second disclosure. Yong supplied a two-sided broker
format (calls left, puts right, strike in the centre, quotes and derived figures per side, a spot
divider with in-the-money shading) and asked for the chain to be rebuilt to it as a Research tool of
its own.

Two facts shaped the build. The live-chain worker held each contract's bid and ask while deriving
the chain, then blanked them before saving the view, so the page never had them (and the N511
Start warning, which reads the spread, never fired: fixed first, as brief step 0, ADR 0048
amendment). And Alpaca's option chain carries no underlying price, so every live chain was priced
at the last stored daily close all day.

## Decision

1. **Research › Option chain (N563)** at `/research/options`, between Price charts and Stock
   screener in the Research tabs, the sidebar's tab list and the phone's More sheet. The address
   carries `instrument`, `expiry`, `strikes` (6, 12, 24 or all) and `side` (calls, puts, both), so a
   view can be shared. It reads the same live chain, 15-minute cache and Refresh as Price charts
   (`useLiveChain`).
2. **Columns per side, centre-out:** Open int · Volume (Vol/OI beneath) · Distance · Bid × Ask ·
   Theo price · IV · Breakeven · Gamma (D5) · Delta, mirrored for puts. Figures come from
   `chainSideFigures` (domain `options/chain-table.ts`):
   - theo is the app's Black–Scholes–Merton price at its computed IV and the chain's stated rate
     and dividend yield, to the cent (D3). The IV is solved from the out-of-the-money side's mid
     and shared with the in-the-money side, so on the out-of-the-money side theo equals the mid by
     construction; the page says so;
   - breakeven is strike ± the rounded theo, so the screen adds up to the cent;
   - distance is |strike − the priced-at price|; Vol/OI is volume ÷ open interest to 2 dp, a dash
     when open interest is zero or missing;
   - the no-usable-quote rule (no bid, an ask not above it, or a spread wider than 40% of the mid)
     dashes the quote and every figure worked out from it (theo, breakeven, IV, gamma, delta) for
     that contract; volume, open interest and distance stay. A view saved before step 0 has no
     quotes: Bid × Ask dashes, the model figures show;
   - on expiry day the app does not price 0-DTE contracts (time is whole days), so the model figures
     dash and the page says so.
3. **The spot divider** sits directly below the greatest strike at or under the priced-at price
   (`chainStrikeWindow`); a strike equal to the price is the at-the-money row above it, shaded as
   such. Call cells below the price and put cells above it are shaded as in the money. A strike
   window keeps that many strikes each side of the divider; All keeps every strike in the view
   (within 30% of the price).
4. **Pricing basis (N564, D4).** The worker asks for the underlying's latest trade on Alpaca's
   delayed consolidated feed (`delayed_sip`, the same delayed footing as the chain), falling back
   to IEX on a plan that refuses it, and prices the chain at it when the trade falls inside the
   regular session of the chain's own day. An after-hours trade, a failed request or no trade
   falls back to the chain's own price or the last close, as before. The view records
   `priceSource: 'quote'` with the trade's time and feed, and the page says "priced at $672.16
   (delayed consolidated trade, 3:42 pm ET)", "(IEX trade, …)" or "(last close)". The daily
   recording behind the signals is a separate path and still prices at the close.
5. **Price charts › Options** keeps its figures row, charts, IV history and cone; its chain
   disclosure is replaced by a link to the tool for the same instrument and expiry.
6. **Phones (§5).** Without a side in the address a phone opens on Calls. One side plus the strike
   is still wider than a 390 px screen (about 485 px), so the table pans inside its own box with the
   strike column pinned (at the right edge for calls, the left otherwise); nothing else on the page
   scrolls sideways. Bid and ask stack on a phone.
7. **Display terms (D1).** Showing the feed's quotes is allowed on staging and for personal use. A
   blocking launch check (docs/launch-checks.md) requires Alpaca's display terms for options
   quotes to be read before any member-facing display, as for CNN's and Cboe's data; the quotes
   arrive through the admin's key (ADR 0050). Nothing is ever labelled OPRA.

## Consequences

- The live chain makes one more Alpaca request per chain (the stock's latest trade).
- Intraday, IVs in Price charts › Options are now solved against the current delayed price
  instead of the last close, so they no longer lean one way on a trending day.
- The free feed's volume completeness and exact quote delay are unconfirmed; the page keeps the
  existing "about 15 minutes" wording and says open interest lags a session or two.
- No migration: the stored view is JSON, and old views read as having no quotes and a close basis.
