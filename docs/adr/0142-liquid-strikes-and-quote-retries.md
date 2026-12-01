# ADR 0142: Liquid strikes nearby, one rejection per decision, quote retries

- **Status:** accepted
- **Date:** 2026-12-01
- **Design refs:** N478 to N480. Yong's Package B of the Dec 1 diagnosis
  ("Option spread rejects and leg timeouts: diagnosis (2026-12-01)", B1 to B3). Fixes 3 (combo net
  gating) and 4 (cheap-option floor) were deliberately not picked.

## Context

On Dec 1 at 10:00 ET three options processes were refused `option_spread_wide`. The quotes were
really wide, but the picker had chosen illiquid strikes: EEM's half-dollar 59.5/57.5 puts (open
interest 23 and 4) while the whole strikes beside them were 4 to 8% wide. S00102's four-leg XLK
set counted four rejections at once and paused immediately. Processes decide once a day, so the
next try was the next day at 10:00. Refusals stored no bid or ask, and a combo stopped quoting at
its first failing leg.

## Decision

1. **Liquid strikes nearby (N478).** When the contract a picker rule resolves to fails the §8.2
   quote gate during the session, the listed strikes beside it on the same expiry and right are
   quoted too: up to **2 strikes on each side** (`STRIKE_BAND`), never under a Wheel's cost floor
   and never a contract another leg of the same set already uses. Among those that pass, the
   order is: whole-dollar strikes first, then the nearest to the rule's pick, then the higher
   open interest (now read from Alpaca's contract list, `openInterest`), then the lower strike.
   The order detail records `swap` (target strike, chosen strike, the target contract and why).
   It applies to single legs, to each combo leg and to Wheel and process picks. When nothing
   nearby passes (EFA on Dec 1), the order is refused exactly as before: the expiry is sat out.
   A band in strikes, not delta, keeps it rule-agnostic and bounded; with two strikes the delta
   moves little on liquid ETFs.
2. **One rejection per decision (N480).** The rejections-in-a-row pause counts decisions:
   options legs sharing an `orderGroupId` (a combo) or decided in the same pass are one, and every
   options decision a day refused for quote quality (spread wide, quote missing or stale) is one
   for that day however many retries it took. Equity orders count one by one, as before; capacity
   refusals are still left out (N300).
3. **Quote retries (N480).** A process or Wheel decision with any order refused for quote quality
   is not marked decided. It is tried again, the whole gate re-run, at the next 30-minute bar
   boundary (10:30, 11:00, 11:30, 12:00 ET); after the 12:00 try, or once nothing is refused on
   the quote, the day is decided (`decidedOn`). Capacity and risk refusals don't retry.
4. **Refusals keep their quote (N479).** Every options refusal stores the bid, ask, quote time and
   its age in seconds (`optionDetail.quote.ageSec`); a combo quotes every leg before it refuses,
   so each leg's row carries its own quote.

## Consequences

- An entry can land one or two strikes off the rule's target; the detail says so in words.
- A combo's legs can swap independently, so a spread's width can change by a strike; the max-loss
  and buying-power checks run on the legs as placed.
- Up to four extra decisions a morning per process on a wide day, each a single quote request for
  the candidates (options budget).
