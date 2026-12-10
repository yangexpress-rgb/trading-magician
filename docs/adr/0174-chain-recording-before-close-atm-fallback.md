# ADR 0174: Chain recording before the close; ATM IV fallback

- **Status:** accepted
- **Date:** 2026-12-07
- **Design refs:** N651; §16.2, §14.2a. Amends ADR 0047's recording time (16:45) and O33's
  "before the close" note. Yong's decision of 2026-12-07 on the root-cause note
  "Why recorded days miss IV30 readings".

## Context

Since recording moved to Alpaca (Nov 30), 15–24% of symbols a day had a signal row with no
IV30. The recording ran at 16:45 New York and stored each contract's latest quote; by then
most quotes had been pulled or widened (XLF's Dec 4 chain: 0 to 18 usable quotes out of 54 to
94 contracts per expiry). The derive step prices only usable quotes (bid > 0, ask > bid,
spread ≤ 40% of the mid) and took ATM IV from the single strike nearest the forward, so one
unusable strike per expiry emptied IV30 and everything built on it. Rebuilt days, priced from
bar closes, were never empty. Nothing logged an empty IV30.

Alpaca returns only each contract's latest quote; it has no per-contract "last quote at or
before 16:00" for options, so a 16:45 run cannot select it. Taking the snapshot while quotes
are live is the fix.

## Decision

1. **Recording at 15:55.** The day's snapshot is taken from 5 minutes before the close (15:55
   New York, 12:55 on early-close days), eight underlyings at a time, with two retries 3
   minutes apart. The snapshot is priced only once the day's close is 30 minutes old, so IVs
   use the final close. A fetch that misses 15:55 is still taken later that evening (with
   after-close quotes) rather than not at all. The "stamped before the close" note now fires
   only for quotes over half an hour before the close.
2. **ATM fallback.** The ATM strike's own call and put stay the primary source. Only when
   neither has an IV is the ATM IV read at the forward from the nearest strikes either side
   that have one, linear in strike, both within 5% of the forward (`ATM_FALLBACK_BAND`);
   otherwise no ATM IV. Each expiry row records `atm_iv_basis` (`primary` / `fallback`), and
   the signal row records `iv_basis`: `fallback` when any ATM IV behind IV30 or the term
   structure came from the fallback (Core migration 0160). The IV/RV screen marks such readings
   "(fallback)" and counts them.
3. **Daily count in the log.** Once a day's chains are all stored and derived, the worker logs
   "options IV30 readings" with the day's recorded rows, how many have no IV30 (and the first
   40 symbols), how many rest on the fallback, and for eight majors (SPY, QQQ, IWM, XLF, AAPL,
   MSFT, NVDA, TSLA) which expiries out to 90 days have an ATM IV, primary or fallback.

## Consequences

- Monday 2026-12-07 is recorded at 16:45 as the control (this change merges after it); the
  first 15:55 day is compared with it.
- A 15:55 chain misses the last minutes of the day's option volume (index and ETF options trade
  to 16:15), so `option_volume_daily` (N555) and the put/call volume ratio read slightly short
  from the change on. Open interest is unaffected.
- Quotes are about 5 minutes older than the close they are priced against.
- Rows before the change have no basis (null).

## Amendment (N656, 2026-12-09)

After the first 15:55 day (2026-12-08: 133 empty IV30 against Monday's 126 at 16:45) Yong chose a
read-only log: for each symbol whose IV30 is empty the worker logs "options IV30 empty" with the
chain's fetch time, the close, and for up to four expiries nearest 30 days the ATM call and put
quotes, why each gave no IV (no quote, no bid, no ask, crossed, wide, no solve) and how many
strikes in the 5% fallback band had one. "options recording pass done" now gives its seconds, to
show how far the request budget spreads the 15:55 read. No reading changes.

## Amendment (N673, 2026-12-09)

The Dec 9 reason log showed 123 of 164 empty IV30s had an ATM IV beyond 30 days but none under
it (the 9-day front monthly was too wide at 15:55; median spread 79%). Yong chose a one-sided
reading: when only one side of 30 days has an ATM IV, IV30 is the ATM IV of the expiry with one
nearest 30 days, and `iv_basis` is `fallback`. No migration; rows already stored keep their value.
