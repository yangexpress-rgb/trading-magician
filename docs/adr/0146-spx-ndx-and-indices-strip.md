# ADR 0146: SPX and NDX as index listings, and the indices strip with Cboe's delayed quotes

- **Status:** accepted
- **Date:** 2026-12-02
- **Design refs:** N524 to N526; migration 0142. Built to "Index data for SPX and NDX (a CNBC-style
  indices strip), brief v0.1" (2026-12-02) with the corrections of its review and step-0 spike
  (`/mnt/project-files/review/index-data-brief-v0.1-review.md`). Yong's go: 2026-12-02.

## Context

The app had one market index, the VIX (ADR 0042), as daily bars strategies can read. Yong asked for
SPX and NDX the way CNBC lists them: last, change, day range, 52-week range. The spike found:

- Cboe's free history file for SPX is **close-only** (`DATE,SPX`, from 1975). The parser needed a
  `CLOSE` column and would have thrown, sending SPX silently to FRED. Cboe has **no history file
  for NDX** (403). FRED has `SP500` for a rolling 10 years only, and `NASDAQ100` from 1986.
- Cboe's **delayed quote files** (`delayed_quotes/quotes/_SPX.json`, `_NDX`, `_VIX`) carry last,
  change, open, high, low, previous close and the quote time, 15 minutes behind. Volume reads 0.
- From Railway, the quote files and the SPX OHLC chart JSON answer **403 (Cloudflare challenge)** to
  plain requests and 200 to browser-like headers. The history CSVs answer plain requests.

## Decision

1. **Browser-like headers for Cboe's delayed quotes (Yong, 2026-12-02).** These are the same terms
   as CNN (ADR 0140): staging and Yong's own research only. `SPX_DISPLAY_TERMS` and
   `NDX_DISPLAY_TERMS` stay `reviewed: false`, and the launch checks hold a blocking item until a
   person has read Cboe's, S&P DJI's and Nasdaq's terms. `INDEX_QUOTES=off` on the worker stops
   every quote request. The SPX OHLC chart JSON is **not** used: Yong's decision named the quotes,
   so SPX daily bars stay close-only until he says otherwise.
2. **Listings.** SPX and NDX join `INDEX_LISTINGS` as indicator-only indices. Their aliases are
   `SPX`, `^SPX`, `.SPX`, `$SPX`, `^GSPC` and "S&P 500 Index", and `NDX`, `^NDX`, `.NDX`, `$NDX`
   and "Nasdaq-100 Index". There is **no** bare "S&P 500" or "Nasdaq 100" alias, because those
   names belong to the stock groups and SPY/QQQ searches. Both list under the `cboe` provider and
   venue, so a member's existing index route serves them; the data owner is in `terms`.
3. **Daily history, on demand as for the VIX.** Nothing new is stored for bars.
   - **SPX** reads Cboe's close-only file (back to 1975), with FRED `SP500` as the fallback.
   - **NDX** reads FRED `NASDAQ100` as its own source (`history: 'fred'`), so it carries no "CBOE
     could not be reached" warning.
   - Close-only bars are flat, and every series says "closes only".
   - The feed check now loads every listing, so a broken SPX file fails it.
4. **Quotes are display-only.** Conditions, rankings and back tests read finished daily bars only
   (ADR 0007), as they do for the VIX. The known daily-index timing gap applies to SPX and NDX too: a
   back test reads day T's close at T's close, while live paper reads T−1 until the bar is published.
5. **The poll (N525).** One platform loop serves everyone:
   - once a minute from the open to 15 minutes after the close on NYSE trading days, plus one read
     20 minutes after the close; about 1,200 requests a trading day, none outside;
   - daily figures (last close, previous close, 52-week range) every 30 minutes, from the same
     history the bars use, finished sessions only.
     Each index has one row in `index_snapshot` (migration 0142), replaced in place, and the job's
     health is the `index_quotes` scan state. A failed read keeps the last stored figures and records
     the error.
6. **The strip (N524).** It sits at the top of Research › Sentiment, with no volume column. Every
   figure carries its time or date:
   - "15-min delayed · 3:00 PM" for a fresh quote;
   - "Close · Tue, Dec 1" for a daily figure. After the close, today's final quote counts as
     today's close only if it was struck at the close.
   - "Quotes unavailable — last close shown" in the session when no quote is under 30 minutes
     old. It also shows when quotes are switched off.

   The words differ from the mood chart's Behind and Too old on purpose. The 52-week range uses
   daily highs and lows where the source has them (the VIX) and closes otherwise (SPX, NDX, marked
   with *). It takes in today's delayed high and low once quotes are in. NDX and close-only SPX
   have no daily day range: "— (range needs Cboe quotes)".

## Consequences

- An SPX trend condition can be written in Strategy Lab and back tested (back test
  `index-spx.test.ts`: SPX close above its 200-day average, bars read through Cboe's close-only
  file).
- High, low and ATR of SPX or NDX are flat. The bars' warnings say "closes only". A true SPX range
  needs the OHLC chart JSON, which is a separate decision.
- NDX closes from FRED and from Cboe can differ by a few cents (27,523.77 against 27,523.80 on
  2026-12-01). The strip's delayed quote and its daily close can disagree by that much.
- FRED's SP500 fallback covers only 10 years, so a long back test that falls back starts later.
- DJX and RUT quotes are also on Cboe. They would be additions to the listings and the strip
  (O3, out of scope).

## Amendment 2026-12-22 (N803)

The browser-like headers for the delayed quotes stay until a test request that names the app has been
answered or refused. ADR 0218 lists every such reader and each permission's date.

## Amendment 2026-12-24 (N833)

Cboe's delayed quotes are no longer read, by the owner's choice (ADR 0218). The strip shows the daily
figures, and in the session the estimates of ADR 0190.
