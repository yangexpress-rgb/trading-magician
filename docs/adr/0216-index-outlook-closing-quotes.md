# ADR 0216: Daily index outlook: the 16:30 snapshot reads closes from the app's index quotes

- **Status:** accepted
- **Date:** 2026-12-18
- **Design refs:** N795. Spec `docs/ml/ml_index_outlook_spec_v1.md` §4, §9 and readings 11, 28 and 29. Builds on ADR 0146 (the indices strip and Cboe's delayed quotes), ADR 0215 (snapshots stamped
  by the server), ADR 0118 (the companion's data requests) and ADR 0210 (raw data stays on the Mac).

## Context

The evening snapshot is due at 16:30 New York and needs the finished session's SPX, NDX and VIX
closes. The ML host reads the publishers' free daily files, and those carry a session's row hours
after its close: Cboe's SPX and VIX files a little after 21:00, FRED's Nasdaq-100 close near
midnight (measured on the Mac from the files' own change times, 2026-12-17). An index without its
close can stand on the member rebuild (reading 11), but the VIX has no stand-in, so with the files
alone the snapshot could not be frozen before about 21:20, long after the hours the Mac is held
awake for it (16:25 to 16:45).

The app already reads Cboe's delayed quotes for the same three indexes for the indices strip
(ADR 0146). They run 15 minutes late; half an hour after the close they show the closing values.

## Decision

1. **A data request `index_quotes`** (Core migration 0187 adds the kind). The worker answers it with
   a fresh read of the strip's three quotes through the strip's own reader
   (`apps/worker/src/indices/quote.ts`): the same request and headers, the same switch
   (`INDEX_QUOTES=off` refuses it and sends nothing), and at most one read a minute however often
   it is asked. Only a platform admin's companion is answered: the terms of ADR 0146 stand (staging
   and the owner's own research). The ML host itself sends nothing to Cboe's quote files.
2. **When a quote is a close** (`quoteClose` on the ML host). It was read between 31 minutes and
   four hours after that session's close, and its value was struck between five minutes before and
   75 minutes after the close. The 31 minutes are Cboe's 15-minute delay on top of the VIX's 16:15
   close; the upper limits keep out the VIX's evening session. Anything else is not taken, with the
   reason logged.
3. **Held as the day's value until the publisher's row arrives.** A quote's close is stored in the
   ML host's `lab.index_series` with source `quote`, and only for a day that has no value yet. The
   publisher's file row later replaces the value and the source; `first_value` keeps the quote, and
   a difference is logged.
4. **Snapshots may read a quote's close; outcomes may not.** The evening snapshot's features say
   where each close came from (`official`, `quote` or `rebuilt`) and where the VIX came from. A
   close from a quote is the exchange's own closing value, so the snapshot's "rebuilt close" mark
   stays for the member rebuild alone. Outcomes, scores and all research stages read the
   publishers' rows only: a session is scored first on the rebuilt close and again on the official
   one, as before (ADR 0215).
5. **Order at 16:30.** The publishers' files are read first, then the quotes for whatever is still
   missing, and the member rebuild stands in for an index that has neither. Without a VIX close the
   snapshot waits.

## Consequences

- The evening snapshot can be frozen from about 16:31, inside the hours the Mac is held awake.
- A closing quote can differ from the published close by a small amount (late corrections). The
  record keeps both, and the published value is what every later day and every score reads.
- With `INDEX_QUOTES=off`, or when Cboe refuses the worker, the snapshot falls back to the rebuilt
  closes and waits for the VIX file.
- One more use rests on Cboe's quote files, on the terms of ADR 0146; the launch check there covers
  it.

## Alternatives considered

- **Wait for the files.** Freezes after 21:20 at the earliest and needs the Mac awake all evening.
- **Have the ML host read Cboe's quote files itself.** A second place sending browser-like requests,
  outside the worker's switch. Refused.
- **Answer from the strip's stored row.** The strip's last read is 20 minutes after the close, when
  the delayed feed still shows the VIX five minutes before its own close.
- **Rebuild the VIX.** It is an option-implied index; the members cannot give it.

## Amendment 2026-12-22 (N803)

The strip's reader stays for the closing quotes until a test request that names the app has been
answered or refused. ADR 0218 lists every such reader and each permission's date.

## Amendment 2026-12-24 (N833)

The owner turned the reader off (ADR 0218). The worker refuses `index_quotes`, so no new close is held
from a quote. Closes stored from quotes stay, and the publishers' rows replace them as before.
The ML host no longer asks for them, and the evening snapshot they were for has stopped (N832, ADR 0222).
